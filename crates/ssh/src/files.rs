//! Bounded, authenticated SFTP directory metadata shared by interactive clients.
use super::Connection;
use russh_sftp::{
    client::{RawSftpSession, error::Error},
    protocol::StatusCode,
};
use std::collections::BTreeMap;
use zterminal_protocol::owner::{DirectoryCursor, DirectoryEntry, EntryKind, OwnerReply};

#[derive(Debug)]
pub struct Unavailable;
const PAGE: usize = 96;

pub fn component(name: &str) -> bool {
    name.len() <= 255
        && !matches!(name, "" | "." | "..")
        && !name.contains('/')
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}
pub fn valid(path: &str) -> bool {
    path == "/"
        || (path.starts_with('/') && path.len() <= 512 && path[1..].split('/').all(component))
}

pub async fn directory(
    connection: &Connection,
    path: Option<String>,
    after: Option<DirectoryCursor>,
) -> Result<OwnerReply, Unavailable> {
    validate(path.as_deref(), after.as_ref())?;
    let channel = connection
        .session
        .channel_open_session()
        .await
        .map_err(|_| Unavailable)?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|_| Unavailable)?;
    // The high-level read_dir loads every entry before returning. Stop reading
    // at our frame budget instead, even if the server never reports EOF.
    let sftp = RawSftpSession::new(channel.into_stream());
    sftp.init().await.map_err(|_| Unavailable)?;
    let mut names = sftp
        .realpath(path.as_deref().unwrap_or("."))
        .await
        .map_err(|_| Unavailable)?
        .files;
    let file = names.pop().ok_or(Unavailable)?;
    let canonical = std::str::from_utf8(file.filename.as_bytes())
        .map_err(|_| Unavailable)?
        .to_owned();
    if !names.is_empty() || !valid(&canonical) || path.as_ref().is_some_and(|p| *p != canonical) {
        return Err(Unavailable);
    }
    let handle = sftp
        .opendir(canonical.as_str())
        .await
        .map_err(|_| Unavailable)?
        .handle;
    // SFTP readdir order is unspecified. Keep only the smallest PAGE keys
    // above the lower bound, including one lookahead to detect a next page.
    let mut entries = BTreeMap::new();
    let mut more = false;
    let mut truncated = false;
    let mut exhausted = false;
    // Even worst-case JSON quoting of each 255-byte filename fits in 64 KiB.
    for _ in 0..128 {
        let batch = match sftp.readdir(handle.clone()).await {
            Ok(page) if !page.files.is_empty() => page.files,
            Err(Error::Status(s)) if s.status_code == StatusCode::Eof => {
                exhausted = true;
                break;
            }
            _ => return Err(Unavailable),
        };
        for item in batch {
            if item.filename == "." || item.filename == ".." {
                continue;
            }
            let Ok(name) = std::str::from_utf8(item.filename.as_bytes()) else {
                truncated = true;
                continue;
            };
            if !component(name) {
                truncated = true;
                continue;
            }
            let attrs = item.attrs;
            let kind = if attrs.is_dir() {
                EntryKind::Directory
            } else if attrs.is_regular() {
                EntryKind::File
            } else if attrs.is_symlink() {
                EntryKind::Link
            } else {
                EntryKind::Other
            };
            let key = DirectoryCursor {
                file: !matches!(kind, EntryKind::Directory),
                name: name.to_owned(),
            };
            if after.as_ref().is_some_and(|c| key <= *c) {
                continue;
            }
            entries.insert(
                key,
                DirectoryEntry {
                    name: name.to_owned(),
                    kind,
                    bytes: attrs.size,
                    modified: attrs.mtime,
                },
            );
            if entries.len() > PAGE {
                entries.pop_last();
                more = true;
            }
        }
    }
    sftp.close(handle).await.map_err(|_| Unavailable)?;
    let next = entries
        .last_key_value()
        .filter(|_| more)
        .map(|(k, _)| k.clone());
    Ok(OwnerReply::Directory {
        path: canonical,
        entries: entries.into_values().collect(),
        next,
        truncated: truncated || !exhausted,
    })
}

pub fn validate(path: Option<&str>, after: Option<&DirectoryCursor>) -> Result<(), Unavailable> {
    if path.is_some_and(|p| !valid(p)) || after.is_some_and(|c| !component(&c.name)) {
        return Err(Unavailable);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn allow_canonical_utf8_names_only() {
        assert!(valid("/") && valid("/srv/配置 备份"));
        for path in [
            "relative",
            "/a/",
            "//home",
            "/a/./b",
            "/a/../b",
            "/spoof\u{202e}",
            "/bad\nname",
        ] {
            assert!(!valid(path));
        }
    }
}
