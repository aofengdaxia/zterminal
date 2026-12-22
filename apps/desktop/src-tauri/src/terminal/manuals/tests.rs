use super::*;
use history::{Entry, Source};

fn source(command: &str, source: Source, code: i32, time: u64) -> Entry {
    Entry {
        source,
        code,
        session: "a".repeat(32),
        time,
        command: command.into(),
        cwd: "/work".into(),
    }
}

fn steps() -> Vec<Record> {
    projected(
        &"b".repeat(64),
        vec![
            source("uptime", Source::Manual, 0, 23),
            source("df -h /", Source::Assistant, 0, 10),
        ],
        vec![Receipt {
            id: "fixture".into(),
            action: "upload",
            bytes: Some(4),
            sha256: Some("f".repeat(64)),
            time: 1,
        }],
    )
}

fn draft(rows: &[Record]) -> Draft {
    serde_json::from_value(json!({
    "title":"检查磁盘","description":"","requirements":"",
    "steps": rows.iter().map(|r|json!({"key":r.key,"purpose":"","verify":""})).collect::<Vec<_>>()
    }))
    .unwrap()
}

#[test]
fn only_verified_candidates_are_reusable() {
    let twins = (0..2)
        .map(|_| source("uptime", Source::Manual, 0, 5))
        .collect();
    assert_eq!(projected("a", twins, vec![]).len(), 1);
    let mut entries = vec![];
    for cmd in [
        "…",
        "sudo …",
        "cat /etc/shadow",
        "ls ~/.ssh",
        "df -h /;date",
        "docker compose up -d && echo bad",
        "curl …",
        "cat /tmp/api_token",
    ] {
        entries.push(source(cmd, Source::Assistant, 0, 10));
    }
    entries.push(source("pwd", Source::Assistant, 1, 11));
    entries.push(source("uname -a", Source::Book, 0, 12));
    let rows = projected("a", entries, vec![]);
    for row in &rows {
        assert_eq!(row.kind, "gap");
        assert!(row.command.is_none() && row.cwd.is_none());
        assert_ne!(row.session, "a".repeat(32));
    }
    let mut books = vec![];
    assert!(
        save(
            &mut books,
            draft(&rows),
            None,
            "a".repeat(64),
            &rows,
            "a".repeat(32),
            1
        )
        .is_err()
    );
    assert!(books.is_empty());
    for cmd in [
        "df -h /",
        "docker compose up -d",
        "git pull --ff-only",
        "ls /srv",
        "docker compose config -q",
    ] {
        assert!(reusable(cmd), "{cmd}");
    }
    let rows = steps();
    assert_eq!(
        rows.iter().map(|r| r.kind.as_str()).collect::<Vec<_>>(),
        ["assistant", "manual", "upload"]
    );
    assert_eq!(rows[2].sha256.as_deref(), Some("f".repeat(64).as_str()));
    assert!(rows[2].command.is_none());
}

#[test]
fn private_catalog_survives_reopen_and_fails_closed_on_tamper_and_key_loss() {
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    let d = tempfile::tempdir().unwrap();
    let dir = d.path().join("manuals-v1");
    let file = dir.join(CATALOG);
    let rows = steps();
    let add = || {
        catalog(d.path(), true, |books| {
            save(
                books,
                draft(&rows),
                None,
                "f".repeat(64),
                &rows,
                "a".repeat(32),
                1,
            )
        })
    };
    add().unwrap();
    #[cfg(unix)]
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let mut bytes = fs::read(&file).unwrap();
    let text = String::from_utf8_lossy(&bytes);
    assert!(!text.contains("检查磁盘") && !text.contains("uptime"));
    assert_eq!(
        catalog(d.path(), false, |b| Ok(json!(&b[0])["title"].clone())).unwrap(),
        "检查磁盘"
    );
    bytes[20] ^= 1;
    fs::write(&file, &bytes).unwrap();
    assert!(add().is_err());
    assert_eq!(fs::read(&file).unwrap(), bytes);
    let key = dir.join("master.key");
    fs::remove_file(&key).unwrap();
    assert!(add().is_err());
    assert!(!key.exists());
    assert_eq!(fs::read(file).unwrap(), bytes);
}
