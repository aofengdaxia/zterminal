//! A best-effort MRU list for interactive connections. Keep this independent
//! of credentials, revisions, MCP grants and wall-clock changes.
use crate::vault::Vault;
use ring::digest::{SHA256, digest};
use std::{io::Read, path::Path};
use tauri::{Manager, WebviewWindow};

const LIMIT: usize = 256;
const FILE: &str = "order.v1";

fn load(base: &Path) -> Option<(Vault, Vec<[u8; 32]>)> {
    let vault = Vault::open_directory(base, "recent-hosts").ok()?;
    let mut bytes = Vec::new();
    if let Some(f) = vault.read(FILE).ok()? {
        f.take((32 * LIMIT + 1) as u64)
            .read_to_end(&mut bytes)
            .ok()?;
    }
    let (ids, remainder) = bytes.as_chunks::<32>();
    let order = if remainder.is_empty() {
        ids.to_vec()
    } else {
        vec![]
    };
    Some((vault, order))
}

fn record(base: &Path, id: &str) {
    let Some((vault, mut ids)) = load(base) else {
        return;
    };
    let key = digest(&SHA256, id.as_bytes());
    if ids.first().is_some_and(|v| v == key.as_ref()) {
        return;
    }
    ids.retain(|v| v != key.as_ref());
    ids.insert(0, key.as_ref().try_into().expect("SHA-256 digest"));
    ids.truncate(LIMIT);
    let _ = vault.replace(FILE, ids.as_flattened());
}

pub fn connected(window: &WebviewWindow, id: &str) {
    if let Ok(base) = window.path().app_local_data_dir() {
        record(&base, id);
    }
}

fn sort<T>(base: &Path, hosts: &mut [T], id: impl Fn(&T) -> &str) {
    if let Some((_, order)) = load(base) {
        hosts.sort_by_cached_key(|host| {
            let key = digest(&SHA256, id(host).as_bytes());
            order
                .iter()
                .position(|v| v == key.as_ref())
                .unwrap_or(LIMIT)
        });
    }
}

pub fn first<T>(window: &WebviewWindow, hosts: &mut [T], id: impl Fn(&T) -> &str) {
    if hosts.len() > 1
        && let Ok(base) = window.path().app_local_data_dir()
    {
        sort(&base, hosts, id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_success_wins_across_reopens_without_changing_unused_hosts() {
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let temp = builder.tempdir().unwrap();
        let dir = temp.path();
        let mut hosts = ["z", "a", "dev", "prod"];
        for id in ["prod", "unused", "dev", "prod", "prod"] {
            record(dir, id);
        }
        sort(dir, &mut hosts, |id| *id);
        assert_eq!(hosts, ["prod", "dev", "z", "a"]);
        assert_eq!(load(dir).unwrap().1.len(), 3);
        record(dir, "dev");
        sort(dir, &mut hosts, |id| *id);
        assert_eq!(hosts, ["dev", "prod", "z", "a"]);
    }
}
