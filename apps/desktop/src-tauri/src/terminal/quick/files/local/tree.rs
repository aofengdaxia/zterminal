//! A bounded manifest for one directory on one SFTP tab. No paths supplied
//! by the renderer are accepted when applying a manifest. Child handles only
//! become usable after their parent was created successfully by this batch.
use super::{
    Browser, Item, Result, STALE, Stamp, check_directory, checked_path, component, fs, local_fs,
    protected, store,
    uploads::{Prepared, Source},
};
use crate::terminal::quick::files::{EXISTS, MAX, absent, operations, validate};
use russh_sftp::client::SftpSession;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use zterminal_protocol::owner::{EntryKind, OwnerReply};
use zterminal_ssh::{Connection, files::directory};

const LIMIT: &str = "tree_limit";
const UNSAFE: &str = "tree_unsafe";
const CONFLICT: &str = "tree_exists";
const MAX_ITEMS: usize = crate::file_drop::MAX_UPLOADS;
const MAX_DEPTH: usize = 12;

struct Step {
    remote: String,
    local: PathBuf,
    directory: bool,
    bytes: u64,
    original: Option<Stamp>,
}

pub(super) struct Batch {
    id: String,
    used: Instant,
    steps: HashMap<String, Step>,
    // Remote paths index both ends. Download parents must also retain
    // the original local identity, even if their contents have changed.
    ready: HashMap<String, Option<Stamp>>,
}

pub enum Piece {
    RemoteDir { parent: String, name: String },
    LocalDir,
    Upload(String, PathBuf),
    Download(String, u64, PathBuf),
}

pub struct Manifest {
    batch: Batch,
    review: Prepared,
    names: HashSet<String>,
}

fn check_name(name: &str) -> Result<()> {
    if !component(name)
        || protected(Path::new(name))
        || matches!(
            name.to_ascii_lowercase().as_str(),
            ".git" | ".env" | ".npmrc" | ".docker"
        )
        || name.to_ascii_lowercase().starts_with(".env.")
    {
        return Err(UNSAFE);
    }
    operations::check_name(name).map_err(|_| UNSAFE)
}

impl Manifest {
    fn new(parent: String, local: Option<Stamp>) -> Result<Self> {
        validate(&parent, None)?;
        let id = store::id()?;
        Ok(Self {
            review: Prepared {
                id: id.clone(),
                files: vec![],
            },
            batch: Batch {
                id,
                used: Instant::now(),
                steps: HashMap::new(),
                ready: HashMap::from([(parent, local)]),
            },
            names: HashSet::new(),
        })
    }
    fn push(&mut self, name: String, step: Step) -> Result<()> {
        if self.review.files.len() >= MAX_ITEMS
            || name.split('/').count() > MAX_DEPTH
            || step.bytes > MAX
        {
            return Err(LIMIT);
        }
        // Two spellings of a name may point at one destination. Never
        // merge those subtrees. Exclusive creates also catch FS aliases.
        let key = if step.original.is_none() && cfg!(any(windows, target_os = "macos")) {
            name.to_lowercase()
        } else {
            name.clone()
        };
        if !self.names.insert(key) {
            return Err(CONFLICT);
        }
        let token = store::id()?;
        self.review.files.push(Source {
            name,
            token: token.clone(),
            bytes: step.bytes,
            directory: step.directory,
        });
        self.batch.steps.insert(token, step);
        Ok(())
    }

    pub async fn check_remote_destination(&self, sftp: &SftpSession) -> Result<()> {
        let root = &self.batch.steps[&self.review.files[0].token].remote;
        let (parent, _) = root.rsplit_once('/').ok_or(UNSAFE)?;
        if sftp.canonicalize(parent).await.map_err(|_| UNSAFE)? != parent
            || !sftp
                .symlink_metadata(parent)
                .await
                .is_ok_and(|m| m.is_dir())
        {
            return Err(UNSAFE);
        }
        absent(sftp, root).await.map_err(conflict)
    }
}

fn conflict(code: &'static str) -> &'static str {
    if code == EXISTS { CONFLICT } else { code }
}

impl Browser {
    pub fn scan_upload(&self, token: &str, directory: String) -> Result<Manifest> {
        let root = self.item(token)?;
        if !root.stamp.directory {
            return Err(UNSAFE);
        }
        let base = root.path.parent().ok_or(UNSAFE)?;
        let mut manifest = Manifest::new(directory.clone(), None)?;
        self.scan_local(&mut manifest, base, &root.path, &directory)?;
        root.check()?;
        Ok(manifest)
    }

    fn scan_local(
        &self,
        manifest: &mut Manifest,
        base: &Path,
        path: &Path,
        parent: &str,
    ) -> Result<()> {
        self.allowed(path).map_err(|_| UNSAFE)?;
        let name = path.file_name().and_then(|s| s.to_str()).ok_or(UNSAFE)?;
        check_name(name)?;
        let remote = operations::child(parent, name).map_err(|_| UNSAFE)?;
        let m = path.symlink_metadata().map_err(|_| STALE)?;
        if !(m.is_file() || m.is_dir()) || checked_path(path).map_err(|_| UNSAFE)? != path {
            return Err(UNSAFE);
        }
        #[cfg(unix)]
        if m.is_file() && std::os::unix::fs::MetadataExt::nlink(&m) != 1 {
            return Err(UNSAFE);
        }
        let stamp = Stamp::read(path, &m)?;
        let relative = path
            .strip_prefix(base)
            .map_err(|_| UNSAFE)?
            .iter()
            .map(|n| n.to_str().ok_or(UNSAFE))
            .collect::<Result<Vec<_>>>()?
            .join("/");
        manifest.push(
            relative,
            Step {
                remote: remote.clone(),
                local: path.to_owned(),
                original: Some(stamp),
                directory: m.is_dir(),
                bytes: if m.is_dir() { 0 } else { m.len() },
            },
        )?;
        if m.is_dir() {
            let mut children = Vec::new();
            for child in fs::read_dir(path).map_err(|_| UNSAFE)? {
                if children.len() + manifest.review.files.len() >= MAX_ITEMS {
                    return Err(LIMIT);
                }
                children.push(child.map_err(|_| STALE)?.path());
            }
            children.sort();
            for child in children {
                self.scan_local(manifest, base, &child, &remote)?;
            }
            Item {
                path: path.to_owned(),
                stamp,
            }
            .check()?;
        }
        Ok(())
    }

    pub fn prepare_download(&self, folder: &str, source: &str) -> Result<Manifest> {
        let (parent, name) = source.rsplit_once('/').ok_or(UNSAFE)?;
        check_name(name)?;
        let target = self.folder(folder)?;
        let stamp = self.current.as_ref().ok_or(STALE)?.1.stamp;
        if !local_fs::directory(&target.symlink_metadata().map_err(|_| STALE)?) {
            return Err("unsafe_folder");
        }
        let path = target.join(name);
        self.allowed(&path)?;
        match path.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(UNSAFE),
            Ok(_) => return Err(CONFLICT),
        }
        let mut manifest = Manifest::new(parent.into(), Some(stamp))?;
        manifest.push(
            name.into(),
            Step {
                remote: operations::child(parent, name)?,
                local: path,
                original: None,
                directory: true,
                bytes: 0,
            },
        )?;
        Ok(manifest)
    }

    pub fn keep_tree(&mut self, manifest: Manifest) -> Prepared {
        self.tree = Some(manifest.batch);
        manifest.review
    }

    pub(super) fn discard_tree(&mut self, id: &str) {
        if self.tree.as_ref().is_some_and(|tree| tree.id == id) {
            self.tree = None;
        }
    }

    fn tree_mut(&mut self, id: &str) -> Result<&mut Batch> {
        let batch = self
            .tree
            .as_mut()
            .filter(|b| b.id == id && b.used.elapsed() < Duration::from_secs(3600))
            .ok_or(STALE)?;
        batch.used = Instant::now();
        Ok(batch)
    }

    pub fn created_remote(&mut self, id: &str, path: String) -> Result<()> {
        self.tree_mut(id)?.ready.insert(path, None);
        Ok(())
    }

    pub fn take_tree(&mut self, id: &str, token: &str) -> Result<Piece> {
        let batch = self.tree_mut(id)?;
        let step = batch.steps.remove(token).ok_or(STALE)?;
        let (parent, name) = step.remote.rsplit_once('/').ok_or(UNSAFE)?;
        let ready = *batch.ready.get(parent).ok_or(STALE)?;
        self.allowed(&step.local)?;
        if let Some(stamp) = step.original {
            let item = Item {
                path: step.local,
                stamp,
            };
            item.check()?;
            if step.directory {
                return Ok(Piece::RemoteDir {
                    parent: parent.into(),
                    name: name.into(),
                });
            }
            return Ok(Piece::Upload(parent.into(), item.path));
        }
        let dir = step.local.parent().ok_or(STALE)?;
        let stamp = ready.ok_or(STALE)?;
        check_directory(dir, stamp)?;
        if !step.directory {
            return Ok(Piece::Download(step.remote, step.bytes, dir.to_owned()));
        }
        self.mkdir(dir, stamp, name).map_err(conflict)?;
        let m = step.local.symlink_metadata().map_err(|_| STALE)?;
        if !local_fs::directory(&m) || checked_path(&step.local)? != step.local {
            return Err(STALE);
        }
        let made = Stamp::read(&step.local, &m)?;
        self.tree_mut(id)?.ready.insert(step.remote, Some(made));
        Ok(Piece::LocalDir)
    }
}

impl Manifest {
    pub async fn scan_download(&mut self, connection: &Connection) -> Result<()> {
        let mut at = 0;
        while at < self.review.files.len() {
            let entry = &self.review.files[at];
            at += 1;
            if !entry.directory {
                continue;
            }
            let path = &self.batch.steps[&entry.token];
            let (remote, local, prefix) =
                (path.remote.clone(), path.local.clone(), entry.name.clone());
            let OwnerReply::Directory {
                entries,
                next: None,
                truncated: false,
                ..
            } = directory(connection, Some(remote.clone()), None)
                .await
                .map_err(|_| UNSAFE)?
            else {
                return Err(LIMIT);
            };
            for child in entries {
                check_name(&child.name)?;
                let bytes = match child.kind {
                    EntryKind::Directory => 0,
                    EntryKind::File => child.bytes.ok_or(UNSAFE)?,
                    _ => return Err(UNSAFE),
                };
                self.push(
                    format!("{prefix}/{}", child.name),
                    Step {
                        remote: operations::child(&remote, &child.name)?,
                        local: local.join(child.name),
                        original: None,
                        directory: matches!(child.kind, EntryKind::Directory),
                        bytes,
                    },
                )?;
            }
        }
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::fixture;
    use super::*;
    use std::os::unix::fs::symlink;

    fn upload(browser: &mut Browser) -> Result<Manifest> {
        let root = &browser.list("~/", None, None)?.entries[0].token;
        browser.scan_upload(root, "/srv/project".into())
    }

    #[test]
    fn preflight_is_bounded_rejects_links_secrets_and_hidden_partial_scans() {
        let (_base, mut browser) = fixture();
        let dir = browser.home.join("test");
        fs::create_dir(&dir).unwrap();
        for name in [".env", "id_rsa", ".env.local", "secret.key"] {
            fs::write(dir.join(name), []).unwrap();
            assert!(matches!(upload(&mut browser), Err(UNSAFE)));
            fs::remove_file(dir.join(name)).unwrap();
        }
        symlink(&dir, dir.join("alias")).unwrap();
        assert!(matches!(upload(&mut browser), Err(UNSAFE)));
        fs::remove_file(dir.join("alias")).unwrap();
        for i in 1..MAX_ITEMS {
            fs::write(dir.join(format!("file{i}")), []).unwrap();
        }
        assert_eq!(upload(&mut browser).unwrap().review.files.len(), MAX_ITEMS);
        fs::create_dir(dir.join("too-many")).unwrap();
        assert!(matches!(upload(&mut browser), Err(LIMIT)));
    }

    #[test]
    fn tree_handles_reject_replay_changed_sources_and_replaced_destinations() {
        let (base, mut browser) = fixture();
        let dir = browser.home.join("test");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("script.sh"), b"echo ok").unwrap();
        let scan = upload(&mut browser).unwrap();
        let plan = browser.keep_tree(scan);
        assert!(
            !serde_json::to_string(&plan)
                .unwrap()
                .contains(base.path().to_str().unwrap())
        );
        assert_eq!(plan.files[1].name, "test/script.sh");
        assert!(browser.take_tree("wrong", &plan.files[0].token).is_err());
        assert!(matches!(
            browser.take_tree(&plan.id, &plan.files[0].token),
            Ok(Piece::RemoteDir { .. })
        ));
        assert!(browser.take_tree(&plan.id, &plan.files[0].token).is_err());
        browser
            .created_remote(&plan.id, "/srv/project/test".into())
            .unwrap();
        fs::write(dir.join("script.sh"), b"changed file").unwrap();
        assert!(browser.take_tree(&plan.id, &plan.files[1].token).is_err());
        let folder = browser.list("~/", None, None).unwrap().folder;
        assert!(matches!(
            browser.prepare_download(&folder, "/srv/test"),
            Err(CONFLICT)
        ));
        let mut incoming = browser.prepare_download(&folder, "/srv/results").unwrap();
        let dest = browser.home.join("results");
        incoming
            .push(
                "results/data".into(),
                Step {
                    remote: "/srv/results/data".into(),
                    local: dest.join("data"),
                    directory: false,
                    bytes: 3,
                    original: None,
                },
            )
            .unwrap();
        let plan = browser.keep_tree(incoming);
        assert!(matches!(
            browser.take_tree(&plan.id, &plan.files[0].token),
            Ok(Piece::LocalDir)
        ));
        fs::rename(&dest, browser.home.join("elsewhere")).unwrap();
        fs::create_dir(&dest).unwrap();
        assert!(browser.take_tree(&plan.id, &plan.files[1].token).is_err());
        let incoming = browser.prepare_download(&folder, "/srv/more").unwrap();
        let plan = browser.keep_tree(incoming);
        fs::create_dir(browser.home.join("more")).unwrap();
        assert!(matches!(
            browser.take_tree(&plan.id, &plan.files[0].token),
            Err(CONFLICT)
        ));
    }
}

#[cfg(all(test, any(target_os = "linux", windows)))]
pub async fn roundtrip(connection: &Connection, host: &crate::terminal::quick::Host) {
    use crate::terminal::quick::{
        bridge,
        files::jobs::{Job, Jobs},
    };
    let (_root, mut browser) = super::fixture();
    let name = format!("测试 文件-{}", store::id().unwrap());
    let remote = "/home/sshtrial";
    let dir = browser.home.join(&name);
    fs::create_dir_all(dir.join("sub/空目录")).unwrap();
    fs::write(dir.join("sub/launch file.sh"), b"echo test\n").unwrap();
    let sftp = bridge::sftp(connection).await.unwrap();
    let listing = browser.list("~/", None, None).unwrap();
    let root = &listing.entries[0].token;
    let jobs = Jobs::default();
    let dest = browser.home.join("incoming");
    for up in [true, false] {
        let tree = if up {
            let tree = browser.scan_upload(root, remote.into()).unwrap();
            tree.check_remote_destination(&sftp).await.unwrap();
            tree
        } else {
            let check = browser.scan_upload(root, remote.into()).unwrap();
            assert_eq!(check.check_remote_destination(&sftp).await, Err(CONFLICT));
            #[cfg(unix)]
            use std::os::unix::fs::DirBuilderExt;
            #[cfg(unix)]
            fs::DirBuilder::new().mode(0o700).create(&dest).unwrap();
            #[cfg(windows)]
            fs::create_dir(&dest).unwrap();
            let folder = browser.list("~/incoming", None, None).unwrap().folder;
            let mut tree = browser
                .prepare_download(&folder, &format!("{remote}/{name}"))
                .unwrap();
            tree.scan_download(connection).await.unwrap();
            tree
        };
        let plan = browser.keep_tree(tree);
        assert_eq!(plan.files.len(), 4);
        for entry in plan.files {
            let mut job = match browser.take_tree(&plan.id, &entry.token).unwrap() {
                Piece::LocalDir => continue,
                Piece::RemoteDir { parent, name } => {
                    operations::create_folder(&sftp, &parent, &name)
                        .await
                        .unwrap();
                    browser
                        .created_remote(&plan.id, operations::child(&parent, &name).unwrap())
                        .unwrap();
                    continue;
                }
                Piece::Upload(dir, local) => Job::new(host, true, &dir, local, None).unwrap(),
                Piece::Download(path, bytes, dir) => {
                    Job::new(host, false, &path, dir, Some(bytes)).unwrap()
                }
            };
            jobs.start(&browser.private, &job).unwrap();
            jobs.run(&browser.private, &sftp, &mut job, &|_| Ok(()))
                .await
                .unwrap();
            jobs.finish(&browser.private, &job.info.id, Ok(())).unwrap();
        }
    }
    assert!(dest.join(&name).join("sub/空目录").is_dir());
    assert_eq!(
        fs::read(dest.join(name).join("sub/launch file.sh")).unwrap(),
        b"echo test\n"
    );
}
