//! Only a native catalog entry can choose a destination. Keep both the
//! directory and input handles pinned while checking and publishing edits.
use super::{Action, Client, Entry, State};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::Path,
};
use winsafe::co;
use zeroize::Zeroizing;
use zterminal_platform::{security, windows as disk, windows_component};

type Result<T> = std::result::Result<T, State>;
const MAX: u64 = 2 * 1024 * 1024;

struct Snapshot {
    data: Zeroizing<String>,
    handle: Option<File>,
    identity: Option<(u64, u64)>,
}

fn read(path: &Path) -> Result<Snapshot> {
    let mut data = Zeroizing::new(String::new());
    match disk::checked(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Ok(Snapshot {
                data,
                handle: None,
                identity: None,
            });
        }
        Err(_) => return Err(State::Unsafe),
        Ok(_) => (),
    }
    let mut file = OpenOptions::new()
        .read(true)
        // Deny parallel in-place writers, allow atomic publication. Re-check
        // the source file ID immediately before the replacement.
        .share_mode((co::FILE_SHARE::READ | co::FILE_SHARE::DELETE).raw())
        .custom_flags(co::FILE_FLAG::OPEN_REPARSE_POINT.raw())
        .open(path)
        .map_err(|_| State::Changed)?;
    let identity = Some(disk::file_id(&file).map_err(|_| State::Unsafe)?);
    security::verify_private(&file).map_err(|_| State::Unsafe)?;
    if file.metadata().map_err(|_| State::Unsafe)?.len() > MAX {
        return Err(State::Large);
    }
    (&mut file)
        .take(MAX + 1)
        .read_to_string(&mut data)
        .map_err(|_| State::Invalid)?;
    if data.len() > MAX as usize {
        return Err(State::Large);
    }
    Ok(Snapshot {
        data,
        handle: Some(file),
        identity,
    })
}

pub(super) fn process(
    home: &Path,
    client: &Client,
    entry: &Entry,
    action: Action,
) -> Result<State> {
    let mut dir = disk::checked(home).map_err(|_| State::Unsafe)?;
    let mut guards = vec![security::private_dir(&dir).map_err(|_| State::Unsafe)?];
    let mut parts = client.path.split('/');
    let name = parts
        .next_back()
        .filter(|n| windows_component(n))
        .ok_or(State::Unsafe)?;
    for part in parts {
        if !windows_component(part) {
            return Err(State::Unsafe);
        }
        dir.push(part);
        let guard = if action == Action::Install {
            security::create_private(&dir, false)
        } else {
            security::private_dir(&dir)
        };
        match guard {
            Ok(f) => guards.push(f),
            Err(e) if e.kind() == io::ErrorKind::NotFound && action != Action::Install => {
                return Ok(State::Available);
            }
            _ => return Err(State::Unsafe),
        }
    }
    let path = dir.join(name);
    let before = read(&path)?;
    let (state, text) = entry.edit(client.format, &before.data, action)?;
    if let Some(text) = text {
        let expected = if action == Action::Install {
            State::Registered
        } else {
            State::Available
        };
        let text = Zeroizing::new(text);
        if text.len() > MAX as usize
            || entry.edit(client.format, &text, Action::Scan)?.0 != expected
        {
            return Err(State::Invalid);
        }
        let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|_| State::Failed)?;
        security::verify_private(temp.as_file()).map_err(|_| State::Unsafe)?;
        temp.write_all(text.as_bytes())
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| State::Failed)?;
        let current = read(&path)?;
        if before.identity != current.identity || before.data != current.data {
            return Err(State::Changed);
        }
        // MoveFileEx also opens the old destination for attributes. Release
        // both read-only writer exclusions after the final identity check.
        let replace = before.handle.is_some();
        drop(current);
        drop(before);
        if replace {
            temp.persist(&path).map_err(|_| State::Changed)?;
        } else {
            temp.persist_noclobber(&path).map_err(|_| State::Changed)?;
        }
        if read(&path)?.data != text {
            return Err(State::Failed);
        }
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::executor::registration::{Request, catalog};
    use std::fs;
    const COMMAND: &str = r"C:\Program Files\zterminal\zterminal-mcp.exe";

    #[test]
    fn paired_sid_isolated_and_ide_profiles_round_trip() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("profile");
        security::create_private(&home, true).unwrap();
        let assistant = "S-1-5-21-10-20-30-456";
        let broker = "S-1-5-21-10-20-30-123";
        let request = Request {
            action: Action::Install,
            clients: vec!["codex".into()],
            code: format!("{broker}:{assistant}:deploy"),
            files: "both".into(),
        };
        assert!(request.entry(COMMAND, broker.to_owned()).is_err());
        let entry = request.entry(COMMAND, assistant.to_owned()).unwrap();
        assert_eq!(entry.env["ZTERMINAL_BRIDGE_SID"], broker);
        assert!(!entry.env.contains_key("ZTERMINAL_BRIDGE_UID"));
        assert_eq!(catalog(&home).len(), 11);
        for client in catalog(&home) {
            assert_eq!(
                process(&home, &client, &entry, Action::Install),
                Ok(State::Added),
                "{}",
                client.name
            );
            assert_eq!(
                process(&home, &client, &entry, Action::Scan),
                Ok(State::Registered),
                "{}",
                client.name
            );
            assert_eq!(
                process(&home, &client, &entry, Action::Remove),
                Ok(State::Removed),
                "{}",
                client.name
            );
        }
        let cursor = catalog(&home)
            .into_iter()
            .find(|c| c.id == "cursor")
            .unwrap();
        let path = home.join(&cursor.path);
        fs::write(
            &path,
            r#"{"mcpServers":{"another":{"command":"helper"}},"keep":42}"#,
        )
        .unwrap();
        assert_eq!(
            process(&home, &cursor, &entry, Action::Install),
            Ok(State::Added)
        );
        assert!(fs::read_to_string(&path).unwrap().contains("helper"));
        fs::hard_link(&path, home.join("link")).unwrap();
        assert_eq!(
            process(&home, &cursor, &entry, Action::Remove),
            Err(State::Unsafe)
        );
    }
}
