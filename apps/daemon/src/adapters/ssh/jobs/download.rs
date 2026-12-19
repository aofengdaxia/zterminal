//! Download to a private, encrypted spool. No bytes leave the service before
//! verification against the owner's exact file size and digest.
use super::{Connection, Control, Failed, Outcome, Spool};
use ring::digest::{Context, SHA256};
use russh_sftp::client::SftpSession;
use tokio::io::AsyncReadExt;
use zeroize::Zeroizing;
use zterminal_protocol::tasks::{CHUNK, Output, Phase};

pub(super) async fn run(
    connection: &Connection,
    source: &str,
    bytes: usize,
    sha256: &str,
    control: &mut Control,
) -> Outcome {
    control.check_stop()?;
    let mut spool = Spool::download(bytes).map_err(Failed)?;
    let (_sftp, mut remote, size) = open_source(connection, source).await?;
    if size != bytes as u64 {
        return Err(Failed("size_mismatch"));
    }
    let mut ctx = Context::new(&SHA256);
    let mut buf = Zeroizing::new(Vec::with_capacity(CHUNK + 16));
    for offset in (0..bytes).step_by(CHUNK) {
        control.check_stop()?;
        let count = (bytes - offset).min(CHUNK);
        buf.resize(count, 0);
        remote
            .read_exact(&mut buf)
            .await
            .map_err(|_| Failed("download_interrupted"))?;
        ctx.update(&buf);
        spool.seal(&mut buf).await.map_err(Failed)?;
        control.report(Phase::Reading, |p| p.transferred_bytes = offset + count);
    }
    if remote
        .read(&mut [0])
        .await
        .map_err(|_| Failed("download_interrupted"))?
        != 0
    {
        return Err(Failed("size_mismatch"));
    }
    remote
        .close()
        .await
        .map_err(|_| Failed("download_interrupted"))?;
    control.check_stop()?;
    let spool = spool.finish(ctx).await.map_err(Failed)?;
    if sha256 != spool.sha256 {
        return Err(Failed("digest_mismatch"));
    }
    control.report(Phase::Verifying, |p| p.verified_bytes = bytes);
    control.body = Some(spool);
    Ok(Output::Download {
        bytes,
        sha256: sha256.into(),
    })
}

/// Both reads require a canonical regular path and check the actual open handle.
/// SFTP v3 has no O_NOFOLLOW. Only approve directories controlled by the publisher.
pub(super) async fn open_source(
    connection: &Connection,
    source: &str,
) -> Result<(SftpSession, russh_sftp::client::fs::File, u64), super::TaskFailure> {
    let channel = connection
        .session
        .channel_open_session()
        .await
        .map_err(|_| Failed("channel_rejected"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|_| Failed("sftp_unavailable"))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|_| Failed("sftp_unavailable"))?;
    let attrs = sftp
        .symlink_metadata(source)
        .await
        .map_err(|_| Failed("source_unavailable"))?;
    if !attrs.is_regular()
        || sftp
            .canonicalize(source)
            .await
            .map_err(|_| Failed("source_unavailable"))?
            != source
    {
        return Err(Failed("unsafe_source"));
    }
    let remote = sftp
        .open(source)
        .await
        .map_err(|_| Failed("source_unavailable"))?;
    let opened = remote
        .metadata()
        .await
        .map_err(|_| Failed("source_unavailable"))?;
    if !opened.is_regular()
        || sftp
            .canonicalize(source)
            .await
            .map_err(|_| Failed("source_unavailable"))?
            != source
    {
        return Err(Failed("unsafe_source"));
    }
    Ok((
        sftp,
        remote,
        opened.size.ok_or(Failed("source_unavailable"))?,
    ))
}
