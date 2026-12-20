//! Recoverable SFTP operations. The renderer knows the opaque task id and
//! display names only. Neither paths nor resumable handles come from it.
use super::{
    IO, MAX, Progress, Report, Result, SIZE, UNSAFE, absent, copy, operations, source, store,
    verify,
};
use crate::vault::Vault;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, OpenFlags},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

const JOURNAL: &str = "tasks.v1";
const STORAGE: &str = "transfer_storage";
const STALE: &str = "entry_changed";
const LIMIT: usize = 100;

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Running,
    Pausing,
    Cancelling,
    Publishing,
    Paused,
    Conflict,
    Unknown,
    Cancelled,
    Completed,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Summary {
    pub id: String,
    #[serde(default)]
    pub host_id: String,
    host: String,
    pub upload: bool,
    pub remote: String,
    // A file name, never the picker's absolute path.
    pub name: String,
    local_folder: Option<String>,
    pub status: Status,
    pub bytes: u64,
    pub total: u64,
    pub phase: String,
    pub error: Option<String>,
    created: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Job {
    pub info: Summary,
    pub host_id: String,
    pub revision: String,
    pub local: PathBuf,
    identity: (u64, u64),
    digest: Option<[u8; 32]>,
    staged: bool,
    inode: Option<(u64, u64)>,
}

fn identity(meta: &fs::Metadata) -> (u64, u64) {
    (meta.dev(), meta.ino())
}
fn name(path: &Path) -> Result<&str> {
    let n = path.file_name().and_then(|n| n.to_str()).ok_or(UNSAFE)?;
    operations::check_name(n)?;
    Ok(n)
}

impl Job {
    pub fn new(
        host: &super::super::Host,
        upload: bool,
        remote: &str,
        local: PathBuf,
        bytes: Option<u64>,
    ) -> Result<Self> {
        let meta = local.symlink_metadata().map_err(|_| UNSAFE)?;
        if local.canonicalize().map_err(|_| UNSAFE)? != local || local.to_str().is_none() {
            return Err(UNSAFE);
        }
        let (remote, name, total) = if upload {
            if !meta.is_file() {
                return Err(UNSAFE);
            }
            let filename = name(&local)?;
            (operations::child(remote, filename)?, filename, meta.len())
        } else {
            if !meta.is_dir() || meta.mode() & 0o022 != 0 {
                return Err("unsafe_folder");
            }
            (
                remote.to_owned(),
                name(Path::new(remote))?,
                bytes.ok_or(SIZE)?,
            )
        };
        super::validate(&remote, Some(total))?;
        if total > MAX {
            return Err(SIZE);
        }
        Ok(Self {
            host_id: host.id.clone(),
            revision: host.revision.clone(),
            identity: identity(&meta),
            digest: None,
            staged: false,
            inode: None,
            info: Summary {
                host_id: host.id.clone(),
                id: store::id()?,
                host: host.profile.description(),
                upload,
                remote,
                name: name.to_owned(),
                local_folder: (!upload)
                    .then(|| {
                        local
                            .file_name()?
                            .to_str()
                            .filter(|s| super::component(s))
                            .map(str::to_owned)
                    })
                    .flatten(),
                status: Status::Running,
                bytes: 0,
                total,
                phase: "preparing".into(),
                error: None,
                created: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| IO)?
                    .as_secs(),
            },
            local,
        })
    }
    fn directory(&self) -> Result<&str> {
        self.info.remote.rsplit_once('/').map(|a| a.0).ok_or(UNSAFE)
    }
    fn part(&self) -> String {
        format!(".zterminal-{}.part", self.info.id)
    }
    fn version(&mut self) -> Result<()> {
        let n = &self.info.name;
        let (stem, ext) = n
            .rfind('.')
            .filter(|i| *i > 0)
            .map_or((n.as_str(), ""), |i| n.split_at(i));
        let next = format!("{stem}-{}{ext}", &store::id()?[..8]);
        operations::check_name(&next)?;
        if self.info.upload {
            self.info.remote = operations::child(self.directory()?, &next)?;
        }
        self.info.name = next;
        Ok(())
    }
    fn check_local(&self) -> Result<()> {
        let meta = self.local.symlink_metadata().map_err(|_| STALE)?;
        if identity(&meta) != self.identity
            || self.local.canonicalize().map_err(|_| STALE)? != self.local
            || if self.info.upload {
                !meta.is_file() || meta.len() != self.info.total
            } else {
                !meta.is_dir() || meta.mode() & 0o022 != 0
            }
        {
            return Err(STALE);
        }
        Ok(())
    }
}

/// One instance owns the lock for the journal. On restart an unfinished
/// publish has unknown outcome and must never be replayed automatically.
struct Book {
    vault: Vault,
    key: aead::LessSafeKey,
    rows: Vec<Job>,
}
impl Book {
    fn open(base: &Path) -> Result<Self> {
        let vault = Vault::open(&base.join("transfers"))?;
        let file = vault.read(JOURNAL)?;
        let key = vault.master(file.is_none())?;
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, key.as_ref()).map_err(|_| STORAGE)?,
        );
        let mut rows: Vec<Job> = if let Some(input) = file {
            let mut buf = Zeroizing::new(Vec::new());
            input
                .take(4 * 1024 * 1024)
                .read_to_end(&mut buf)
                .map_err(|_| STORAGE)?;
            let (nonce, data) = buf.split_at_mut_checked(12).ok_or(STORAGE)?;
            let plain = key
                .open_in_place(
                    aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| STORAGE)?,
                    aead::Aad::from(JOURNAL),
                    data,
                )
                .map_err(|_| STORAGE)?;
            serde_json::from_slice(plain).map_err(|_| STORAGE)?
        } else {
            vec![]
        };
        for job in &mut rows {
            job.info.status = match job.info.status {
                Status::Running | Status::Pausing | Status::Cancelling => Status::Paused,
                Status::Publishing => Status::Unknown,
                s => s,
            };
        }
        Ok(Self { vault, key, rows })
    }
    fn save(&self) -> Result<()> {
        let mut bytes = Zeroizing::new(serde_json::to_vec(&self.rows).map_err(|_| STORAGE)?);
        if bytes.len() > 3 * 1024 * 1024 {
            return Err(STORAGE);
        }
        let mut nonce = [0; 12];
        SystemRandom::new().fill(&mut nonce).map_err(|_| STORAGE)?;
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(JOURNAL),
                &mut *bytes,
            )
            .map_err(|_| STORAGE)?;
        self.vault
            .replace(JOURNAL, &[nonce.as_slice(), bytes.as_slice()].concat())
    }
    fn get(&mut self, id: &str) -> Result<&mut Job> {
        self.rows.iter_mut().find(|j| j.info.id == id).ok_or(STALE)
    }
    fn update(&mut self, job: &Job) -> Result<()> {
        let old = std::mem::replace(self.get(&job.info.id)?, job.clone());
        if let Err(e) = self.save() {
            *self.get(&job.info.id)? = old;
            return Err(e);
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Jobs(Mutex<Option<Book>>);
impl Jobs {
    fn with<T>(&self, base: &Path, op: impl FnOnce(&mut Book) -> Result<T>) -> Result<T> {
        let mut state = self.0.lock().map_err(|_| STORAGE)?;
        if state.is_none() {
            *state = Some(Book::open(base)?);
        }
        op(state.as_mut().ok_or(STORAGE)?)
    }
    #[cfg(target_os = "macos")]
    pub fn suspend(&self, revision: &str) {
        if let Ok(mut state) = self.0.lock()
            && let Some(book) = state.as_mut()
        {
            for job in &mut book.rows {
                if job.revision == revision && job.info.status == Status::Running {
                    job.info.status = Status::Pausing;
                }
            }
        }
    }
    pub fn list(&self, base: &Path) -> Result<Vec<Summary>> {
        self.with(base, |s| {
            Ok(s.rows
                .iter()
                .map(|j| Summary {
                    host_id: j.host_id.clone(),
                    ..j.info.clone()
                })
                .collect())
        })
    }
    pub fn receipts(
        &self,
        base: &Path,
        target: &zterminal_protocol::terminal::Target,
    ) -> Result<Vec<crate::terminal::manuals::Receipt>> {
        self.with(base, |s| {
            Ok(s.rows
                .iter()
                .filter(|job| {
                    job.host_id == target.host_id
                        && job.revision == target.revision
                        && job.info.status == Status::Completed
                })
                .map(|job| crate::terminal::manuals::Receipt {
                    id: job.info.id.clone(),
                    time: job.info.created,
                    action: if job.info.upload {
                        "upload"
                    } else {
                        "download"
                    },
                    bytes: Some(job.info.total),
                    sha256: job
                        .digest
                        .map(|h| h.iter().map(|b| format!("{b:02x}")).collect()),
                })
                .collect())
        })
    }
    pub fn start(&self, base: &Path, job: &Job) -> Result<()> {
        self.with(base, |s| {
            let evicted = if s.rows.len() >= LIMIT {
                let index = s
                    .rows
                    .iter()
                    .rposition(|j| matches!(j.info.status, Status::Completed | Status::Cancelled))
                    .ok_or("capacity_reached")?;
                Some((index, s.rows.remove(index)))
            } else {
                None
            };
            s.rows.insert(0, job.clone());
            if let Err(e) = s.save() {
                s.rows.remove(0);
                if let Some((i, old)) = evicted {
                    s.rows.insert(i, old);
                }
                return Err(e);
            }
            Ok(())
        })
    }
    pub fn forget(&self, base: &Path, id: &str) -> Result<()> {
        self.with(base, |s| {
            let i = s.rows.iter().position(|j| j.info.id == id).ok_or(STALE)?;
            if matches!(
                s.rows[i].info.status,
                Status::Running | Status::Pausing | Status::Cancelling | Status::Publishing
            ) {
                return Err("transfer_busy");
            }
            let old = s.rows.remove(i);
            if let Err(e) = s.save() {
                s.rows.insert(i, old);
                return Err(e);
            }
            Ok(())
        })
    }
    pub fn stop(&self, base: &Path, id: &str, cancel: bool) -> Result<()> {
        self.with(base, |s| {
            let info = &mut s.get(id)?.info;
            if info.status != Status::Running {
                return Err("transfer_busy");
            }
            info.status = if cancel {
                Status::Cancelling
            } else {
                Status::Pausing
            };
            Ok(())
        })
    }
    pub fn claim(&self, base: &Path, id: &str, version: bool, discard: bool) -> Result<Job> {
        self.with(base, |s| {
            let mut job = s.get(id)?.clone();
            match job.info.status {
                Status::Paused if !version => {}
                Status::Conflict if version || discard => {}
                _ => return Err("transfer_busy"),
            }
            if version {
                job.version()?;
            }
            job.info.status = if discard {
                Status::Cancelling
            } else {
                Status::Running
            };
            job.info.error = None;
            job.info.phase = "preparing".into();
            s.update(&job)?;
            Ok(job)
        })
    }
    fn checkpoint(&self, base: &Path, job: &Job) -> Result<()> {
        self.with(base, |s| {
            let mut next = job.clone();
            next.info = s.get(&job.info.id)?.info.clone();
            s.update(&next)
        })
    }
    fn progress(&self, base: &Path, id: &str, p: &Progress) -> Result<()> {
        self.with(base, |s| {
            let info = &mut s.get(id)?.info;
            match info.status {
                Status::Pausing => return Err("transfer_paused"),
                Status::Cancelling => return Err("transfer_cancel"),
                Status::Running => (),
                _ => return Err("transfer_busy"),
            }
            info.phase = p.phase.to_string();
            if matches!(p.phase, "writing" | "reading" | "publishing") {
                info.bytes = p.bytes;
            }
            if p.phase == "publishing" {
                info.status = Status::Publishing;
                s.save()?;
            }
            Ok(())
        })
    }
    pub fn finish(&self, base: &Path, id: &str, result: Result<()>) -> Result<()> {
        self.with(base, |s| {
            let job = s.get(id)?;
            job.info.status = match result {
                Ok(()) => Status::Completed,
                Err("publication_unknown") => Status::Unknown,
                Err("destination_exists") => Status::Conflict,
                Err("task_cancelled") => Status::Cancelled,
                Err(_) => Status::Paused,
            };
            job.info.error = result.err().map(str::to_owned);
            if job.info.status == Status::Completed {
                job.info.phase = "complete".into();
            }
            if matches!(job.info.status, Status::Completed | Status::Cancelled) {
                job.local.clear();
                // Keep only the verified content identity for a completed
                // receipt. Local picker paths and partial transfers stay private.
                if job.info.status == Status::Cancelled {
                    job.digest = None;
                }
                job.staged = false;
            }
            s.save()
        })?;
        result
    }
}

fn local_file(path: &Path, create: bool) -> Result<fs::File> {
    let file = fs::OpenOptions::new()
        .read(true)
        .write(create)
        .create_new(create)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| STALE)?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(UNSAFE);
    }
    Ok(file)
}

async fn compare_prefix(
    src: &mut (impl AsyncRead + Unpin),
    part: &mut (impl AsyncRead + Unpin),
    size: u64,
    total: u64,
    report: &Report<'_>,
) -> Result<()> {
    if size > total {
        return Err(SIZE);
    }
    let mut a = Zeroizing::new(vec![0; 64 * 1024]);
    let mut b = Zeroizing::new(vec![0; 64 * 1024]);
    let mut bytes = 0;
    while bytes < size {
        let n = (size - bytes).min(a.len() as u64) as usize;
        src.read_exact(&mut a[..n]).await.map_err(|_| IO)?;
        part.read_exact(&mut b[..n]).await.map_err(|_| IO)?;
        if a[..n] != b[..n] {
            return Err("prefix_mismatch");
        }
        bytes += n as u64;
        if bytes.is_multiple_of(512 * 1024) || bytes == size {
            report(Progress {
                phase: "checking_prefix",
                bytes,
                total,
            })?;
        }
    }
    Ok(())
}

async fn append(
    source: &mut (impl AsyncRead + Unpin),
    part: &mut (impl AsyncWrite + Unpin),
    offset: u64,
    total: u64,
    phase: &'static str,
    report: &Report<'_>,
) -> Result<()> {
    copy(source, part, total - offset, phase, &|p| {
        report(Progress {
            phase,
            bytes: p.bytes + offset,
            total,
        })
    })
    .await?;
    part.flush().await.map_err(|_| IO)
}

impl Job {
    fn check_stage(&self, file: &fs::File) -> Result<u64> {
        let meta = file.metadata().map_err(|_| STALE)?;
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.mode() & 0o077 != 0
            || Some(identity(&meta)) != self.inode
        {
            return Err(STALE);
        }
        Ok(meta.len())
    }
    pub fn needs_remote_cleanup(&self) -> bool {
        self.staged && self.info.upload
    }
    pub fn discard_local(&self) -> Result<()> {
        if !self.staged {
            return Ok(());
        }
        if self.info.upload {
            return Err(STALE);
        }
        self.check_local()?;
        let path = self.local.join(self.part());
        match path.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Ok(_) => (),
            Err(_) => return Err(IO),
        }
        self.check_stage(&local_file(&path, false)?)?;
        fs::remove_file(path).map_err(|_| IO)
    }
    async fn cleanup(&self, sftp: &SftpSession) -> Result<()> {
        if self.needs_remote_cleanup() {
            let path = operations::child(self.directory()?, &self.part())?;
            match sftp.symlink_metadata(&path).await {
                Err(super::Error::Status(s)) if s.status_code == super::StatusCode::NoSuchFile => {
                    return Ok(());
                }
                Ok(a)
                    if a.is_regular()
                        && sftp.canonicalize(&path).await.map_err(|_| IO)? == path => {}
                _ => return Err(STALE),
            }
            sftp.remove_file(path).await.map_err(|_| IO)
        } else {
            self.discard_local()
        }
    }
    async fn bind(
        &mut self,
        src: &mut (impl AsyncRead + Unpin),
        report: &Report<'_>,
    ) -> Result<ring::digest::Digest> {
        let hash = copy(
            src,
            &mut tokio::io::sink(),
            self.info.total,
            "hashing",
            report,
        )
        .await?;
        if self.digest.is_some_and(|d| d != hash.as_ref()) {
            return Err("source_changed");
        }
        self.digest = Some(hash.as_ref().try_into().map_err(|_| IO)?);
        Ok(hash)
    }
    async fn upload(
        &mut self,
        sftp: &SftpSession,
        save: &impl Fn(&Self) -> Result<()>,
        report: &Report<'_>,
    ) -> Result<()> {
        let directory = self.directory()?.to_string();
        let stage = operations::child(&directory, &self.part())?;
        if sftp.canonicalize(&directory).await.map_err(|_| IO)? != directory
            || !sftp
                .symlink_metadata(&directory)
                .await
                .map_err(|_| IO)?
                .is_dir()
        {
            return Err(UNSAFE);
        }
        let file = local_file(&self.local, false)?;
        if identity(&file.metadata().map_err(|_| IO)?) != self.identity {
            return Err(STALE);
        }
        let mut file = tokio::fs::File::from_std(file);
        let hash = self.bind(&mut file, report).await?;
        save(self)?;
        absent(sftp, &self.info.remote).await?;
        file.rewind().await.map_err(|_| IO)?;
        let total = self.info.total;
        let (mut remote, size) = if self.staged {
            let len = sftp
                .symlink_metadata(&stage)
                .await
                .map_err(|_| STALE)?
                .size
                .ok_or(SIZE)?;
            let mut prefix = source(sftp, &stage, len).await?;
            compare_prefix(&mut file, &mut prefix, len, total, report).await?;
            prefix.close().await.map_err(|_| IO)?;
            let mut f = sftp
                .open_with_flags(&stage, OpenFlags::WRITE)
                .await
                .map_err(|_| IO)?;
            f.seek(std::io::SeekFrom::Start(len))
                .await
                .map_err(|_| IO)?;
            (f, len)
        } else {
            let f = sftp
                .open_with_flags_and_attributes(
                    &stage,
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                    FileAttributes {
                        permissions: Some(0o600),
                        ..Default::default()
                    },
                )
                .await
                .map_err(|_| IO)?;
            self.staged = true;
            save(self)?;
            (f, 0)
        };
        let result = append(&mut file, &mut remote, size, total, "writing", report).await;
        let closed = remote.close().await;
        result?;
        closed.map_err(|_| IO)?;
        verify(sftp, &stage, total, hash, report).await?;
        absent(sftp, &self.info.remote).await?;
        report(Progress {
            phase: "publishing",
            bytes: total,
            total,
        })?;
        // SFTP v3 rename rejects existing names. Never opt into POSIX replace.
        sftp.rename(stage, self.info.remote.clone())
            .await
            .map_err(|_| "publication_unknown")
    }
    async fn download(
        &mut self,
        sftp: &SftpSession,
        save: &impl Fn(&Self) -> Result<()>,
        report: &Report<'_>,
    ) -> Result<()> {
        let stage = self.local.join(self.part());
        let dest = self.local.join(&self.info.name);
        let total = self.info.total;
        let mut remote = source(sftp, &self.info.remote, total).await?;
        let hash = self.bind(&mut remote, report).await?;
        remote.close().await.map_err(|_| IO)?;
        save(self)?;
        if dest.symlink_metadata().is_ok() {
            return Err("destination_exists");
        }
        let mut remote = source(sftp, &self.info.remote, total).await?;
        let (mut local, size) = if self.staged {
            let f = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&stage)
                .map_err(|_| STALE)?;
            let len = self.check_stage(&f)?;
            let mut f = tokio::fs::File::from_std(f);
            compare_prefix(&mut remote, &mut f, len, total, report).await?;
            (f, len)
        } else {
            let f = local_file(&stage, true)?;
            self.inode = Some(identity(&f.metadata().map_err(|_| IO)?));
            self.staged = true;
            save(self)?;
            (tokio::fs::File::from_std(f), 0)
        };
        append(&mut remote, &mut local, size, total, "reading", report).await?;
        remote.close().await.map_err(|_| IO)?;
        local.sync_all().await.map_err(|_| IO)?;
        local.rewind().await.map_err(|_| IO)?;
        let check = copy(
            &mut local,
            &mut tokio::io::sink(),
            total,
            "verifying",
            report,
        )
        .await?;
        if hash.as_ref() != check.as_ref() {
            return Err("digest_mismatch");
        }
        self.check_local()?;
        self.check_stage(&local_file(&stage, false)?)?;
        report(Progress {
            phase: "publishing",
            bytes: total,
            total,
        })?;
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        renameat_with(CWD, stage, CWD, dest, RenameFlags::NOREPLACE).map_err(|e| {
            if e == rustix::io::Errno::EXIST {
                "destination_exists"
            } else {
                IO
            }
        })
    }
}

impl Jobs {
    pub async fn run(
        &self,
        base: &Path,
        sftp: &SftpSession,
        job: &mut Job,
        notify: &Report<'_>,
    ) -> Result<()> {
        let id = job.info.id.clone();
        let save = |job: &Job| self.checkpoint(base, job);
        let report = |p: Progress| {
            self.progress(base, &id, &p)?;
            notify(p)
        };
        let result = async {
            report(Progress {
                phase: "preparing",
                bytes: 0,
                total: job.info.total,
            })?;
            job.check_local()?;
            if job.info.upload {
                job.upload(sftp, &save, &report).await
            } else {
                job.download(sftp, &save, &report).await
            }
        }
        .await;
        if result == Err("transfer_cancel") {
            job.cleanup(sftp).await.map_err(|_| "cleanup_unknown")?;
            return Err("task_cancelled");
        }
        result
    }
}
