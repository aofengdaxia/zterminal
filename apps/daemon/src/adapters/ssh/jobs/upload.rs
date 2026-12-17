//! SFTP v3. A trusted, private directory on the target is required: v3
//! cannot prevent another writer from swapping paths between requests.
use super::{Connection, Control, Outcome};
use crate::adapters::spool::{Spool, hex};
use ring::digest::{Context, SHA256};
use russh_sftp::{
    client::{SftpSession, error::Error},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;
use zterminal_core::tasks::TaskFailure::{self, Cancelled, Failed, Interrupted, Unknown};
use zterminal_protocol::tasks::{CHUNK, Output, Phase, Progress};

async fn metadata(sftp: &SftpSession, path: &str) -> Result<Option<FileAttributes>, TaskFailure> {
    match sftp.symlink_metadata(path).await {
        Ok(attrs) => Ok(Some(attrs)),
        Err(Error::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(None),
        Err(_) => Err(Interrupted("metadata_unavailable")),
    }
}

impl Control {
    pub(super) fn report(&self, phase: Phase, update: impl FnOnce(&mut Progress)) {
        let mut p = self.progress.borrow().expect("upload has progress");
        p.phase = phase;
        update(&mut p);
        self.progress.send_replace(Some(p));
    }

    pub(super) fn check_stop(&self) -> Result<(), TaskFailure> {
        if *self.stop.borrow() {
            Err(Cancelled)
        } else {
            Ok(())
        }
    }
}

// The same handle reads the prefix and writes the suffix. Its file cursor
// advances by exactly the verified bytes, even for a short last block.
async fn transfer(
    sftp: &SftpSession,
    stage: &str,
    existing: Option<usize>,
    mut body: Spool,
    control: &Control,
) -> Result<(), TaskFailure> {
    let mut flags = OpenFlags::READ | OpenFlags::WRITE;
    if existing.is_none() {
        flags |= OpenFlags::CREATE | OpenFlags::EXCLUDE;
    }
    let attrs = FileAttributes {
        permissions: Some(0o600),
        ..Default::default()
    };
    let mut remote = sftp
        .open_with_flags_and_attributes(stage, flags, attrs)
        .await
        .map_err(|_| Interrupted("file_unavailable"))?;
    let mut buffer = Zeroizing::new(vec![0; CHUNK]);
    let mut offset = 0;
    let prefix = existing.unwrap_or(0);
    while let Some(block) = body
        .next()
        .await
        .map_err(|_| Interrupted("spool_unavailable"))?
    {
        control.check_stop()?;
        let compare = prefix.saturating_sub(offset).min(block.len());
        if compare > 0 {
            control.report(Phase::Comparing, |_| {});
            remote
                .read_exact(&mut buffer[..compare])
                .await
                .map_err(|_| Interrupted("prefix_unavailable"))?;
            if block[..compare] != buffer[..compare] {
                return Err(Interrupted("partial_mismatch"));
            }
            offset += compare;
            control.report(Phase::Comparing, |p| {
                p.resumed_from = offset;
                p.transferred_bytes = offset;
            });
        }
        if compare < block.len() {
            control.check_stop()?;
            remote
                .write_all(&block[compare..])
                .await
                .map_err(|_| Interrupted("write_failed"))?;
            offset += block.len() - compare;
            // Bound unacknowledged data. Progress counts acknowledged bytes.
            if offset.is_multiple_of(8 * CHUNK) || offset == body.len {
                remote
                    .flush()
                    .await
                    .map_err(|_| Interrupted("write_failed"))?;
                control.report(Phase::Writing, |p| p.transferred_bytes = offset);
            }
        }
    }
    remote
        .close()
        .await
        .map_err(|_| Interrupted("write_failed"))?;
    Ok(())
}

async fn verify(
    sftp: &SftpSession,
    stage: &str,
    len: usize,
    expected: &str,
    control: &Control,
) -> Result<(), TaskFailure> {
    let mut file = sftp
        .open(stage)
        .await
        .map_err(|_| Interrupted("readback_failed"))?;
    let mut buffer = Zeroizing::new(vec![0; CHUNK]);
    let mut digest = Context::new(&SHA256);
    let mut offset = 0;
    while offset < len {
        control.check_stop()?;
        let count = (len - offset).min(CHUNK);
        file.read_exact(&mut buffer[..count])
            .await
            .map_err(|_| Interrupted("readback_failed"))?;
        digest.update(&buffer[..count]);
        offset += count;
        control.report(Phase::Verifying, |p| p.verified_bytes = offset);
    }
    let extra = file
        .read(&mut buffer[..1])
        .await
        .map_err(|_| Interrupted("readback_failed"))?;
    file.close()
        .await
        .map_err(|_| Interrupted("readback_failed"))?;
    if extra != 0 || hex(digest.finish()) != expected {
        return Err(Interrupted("digest_mismatch"));
    }
    Ok(())
}

async fn clean(sftp: &SftpSession, stage: &str, control: &Control) -> Outcome {
    control.report(Phase::Cleaning, |_| {});
    if let Some(attrs) = metadata(sftp, stage).await? {
        if !attrs.is_regular() {
            return Err(Interrupted("unsafe_partial"));
        }
        sftp.remove_file(stage)
            .await
            .map_err(|_| Interrupted("cleanup_pending"))?;
    }
    Err(Cancelled)
}

pub(super) async fn run(
    connection: &Connection,
    task_id: &str,
    destination: &str,
    expected: &str,
    control: &mut Control,
    publish: impl AsyncFnOnce(Progress) -> bool,
) -> Outcome {
    let (parent, _) = destination
        .rsplit_once('/')
        .ok_or(Failed("invalid_destination"))?;
    let stage = format!("{parent}/.zterminal-{task_id}.part");
    let channel = connection
        .session
        .channel_open_session()
        .await
        .map_err(|_| Interrupted("channel_rejected"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|_| Interrupted("sftp_unavailable"))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|_| Interrupted("sftp_unavailable"))?;
    if sftp
        .canonicalize(parent)
        .await
        .map_err(|_| Interrupted("invalid_destination"))?
        != parent
    {
        return Err(Failed("invalid_destination"));
    }
    let Some(body) = control.body.take() else {
        return clean(&sftp, &stage, control).await;
    };
    if metadata(&sftp, destination).await?.is_some() {
        return Err(if control.resume {
            Interrupted("destination_exists")
        } else {
            Failed("destination_exists")
        });
    }
    let bytes = body.len;
    let existing = match metadata(&sftp, &stage).await? {
        None => None,
        Some(_) if !control.resume => return Err(Failed("partial_exists")),
        Some(attrs) if attrs.is_regular() && attrs.size.is_some_and(|n| n <= bytes as u64) => {
            Some(attrs.len() as usize)
        }
        Some(_) => return Err(Interrupted("unsafe_partial")),
    };

    let staged = async {
        control.check_stop()?;
        transfer(&sftp, &stage, existing, body, control).await?;
        control.check_stop()?;
        verify(&sftp, &stage, bytes, expected, control).await
    }
    .await;
    if *control.stop.borrow() {
        return clean(&sftp, &stage, control).await;
    }
    staged?;
    if metadata(&sftp, destination).await?.is_some() {
        return Err(Interrupted("destination_exists"));
    }
    let mut progress = control.progress.borrow().expect("upload has progress");
    progress.phase = Phase::Publishing;
    // The owner persists this transition before the one irreversible operation.
    // A cancellation accepted first wins the same writer lock.
    if !publish(progress).await {
        if *control.stop.borrow() {
            return clean(&sftp, &stage, control).await;
        }
        return Err(Interrupted("publish_blocked"));
    }
    control.progress.send_replace(Some(progress));
    // Standard SFTP rename, never the overwrite-capable POSIX extension.
    sftp.rename(stage.as_str(), destination)
        .await
        .map_err(|_| Unknown("publish_unconfirmed"))?;
    Ok(Output::Upload {
        bytes,
        sha256: expected.into(),
    })
}
