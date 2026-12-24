use super::super::{Method, Profile, Secret};
use super::*;
fn test_profile() -> Profile {
    Profile {
        alias: "测试机".into(),
        address: "127.0.0.1".into(),
        login: "test-user".into(),
        port: 22222,
        method: Method::Password,
        environment: "隔离".into(),
    }
}

fn target(h: &Host) -> Target {
    Target {
        host_id: h.id.clone(),
        revision: h.revision.clone(),
    }
}

fn add(book: &mut Book, alias: &str, port: u16) -> Host {
    let mut profile = test_profile();
    profile.alias = alias.to_owned();
    profile.port = port;
    book.save(
        None,
        profile,
        Some(Secret::password("discarded-fixture".into()).unwrap()),
    )
    .unwrap()
}

fn operations(h: &Host) -> [Operation; 5] {
    let id = || h.revision.clone();
    [
        Operation::Connect { host_id: id() },
        Operation::Check {
            host_id: id(),
            check: "disk".into(),
        },
        Operation::Exec {
            host_id: id(),
            command: "true".into(),
        },
        Operation::Upload {
            host_id: id(),
            file: "file".into(),
            directory: "/tmp".into(),
        },
        Operation::Download {
            host_id: id(),
            path: "/tmp/file".into(),
        },
    ]
}

#[test]
fn one_client_registration_covers_existing_and_future_pinned_hosts() {
    let tmp = tempfile::tempdir().unwrap();
    let book = Book::load(tmp.path()).unwrap();
    let mut policy = Policy::read(&book).unwrap();
    assert_eq!(summary(&book, &policy, "codex", false)["exec"], false);
    assert!(policy.register(vec![]).is_err());
    policy
        .register(vec!["codex".into(), "claude".into()])
        .unwrap();
    policy.persist(&book).unwrap();
    let rev = policy.revision.clone();
    // The MCP may already be running when the first host is saved.
    let empty = summary(&book, &policy, "codex", false);
    assert_eq!(empty["hosts"], 0);
    assert_eq!(empty["ready"], true);
    assert_eq!(empty["hosts_ready"], false);
    assert_eq!(empty["state"], "no_hosts");
    for action in ["exec", "upload", "download"] {
        assert_eq!(empty[action], true);
    }
    drop(book);
    let mut book = Book::load(tmp.path()).unwrap();
    let mut policy = Policy::read(&book).unwrap();
    let first = add(&mut book, "测试机", 22222);
    let pin = format!("SHA256:{}", "A".repeat(43));
    assert_eq!(summary(&book, &policy, "codex", true), json!({"hosts":[]}));
    for op in operations(&first) {
        assert!(authorize(&book, &policy, "codex", &op).is_err());
    }
    book.trust(&target(&first), &pin).unwrap();
    let second = add(&mut book, "新主机", 22223);
    assert_eq!(summary(&book, &policy, "codex", false)["hosts"], 1);
    let state = summary(&book, &policy, "codex", false);
    assert_eq!(state["state"], "available");
    assert_eq!(state["hosts_ready"], true);
    assert_eq!(state["target_checked"], false);
    let other = summary(&book, &policy, "unknown", false);
    assert_eq!(other["state"], "client_disabled");
    assert_eq!(other["ready"], false);
    assert_eq!(other["hosts"], 0);
    book.trust(&target(&second), &pin).unwrap();
    assert_eq!(summary(&book, &policy, "codex", false)["hosts"], 2);
    for host in [&first, &second] {
        for op in operations(host) {
            assert!(authorize(&book, &policy, "other", &op).is_err());
            assert!(authorize(&book, &policy, "codex", &op).is_ok());
            assert!(authorize(&book, &policy, "claude", &op).is_ok());
        }
    }
    let data = summary(&book, &policy, "codex", true).to_string();
    for hidden in [
        "127.0.0.1",
        "test-user",
        "discarded-fixture",
        "SHA256",
        first.id.as_str(),
    ] {
        assert!(!data.contains(hidden));
    }
    assert!(data.contains("测试机"));
    let stored = serde_json::to_value(&policy).unwrap();
    assert!(stored.get("grants").is_none());
    assert_eq!(stored["all_trusted"], true);
    assert!(!stored.to_string().contains(&second.revision));
    // Editing an alias invalidates the stale handle, not the registration.
    let mut renamed = test_profile();
    renamed.alias = "已重命名".into();
    let next = book.save(Some(&target(&first)), renamed, None).unwrap();
    for op in operations(&first) {
        assert!(authorize(&book, &policy, "codex", &op).is_err());
    }
    for op in operations(&next) {
        assert!(authorize(&book, &policy, "codex", &op).is_ok());
    }
    book.delete(&target(&second)).unwrap();
    for op in operations(&second) {
        assert!(authorize(&book, &policy, "codex", &op).is_err());
    }
    // A new endpoint still requires the ordinary SSH first-trust step.
    let mut moved = test_profile();
    moved.port = 22224;
    let now = book
        .save(
            Some(&target(&next)),
            moved,
            Some(Secret::password("other-fixture".into()).unwrap()),
        )
        .unwrap();
    assert_eq!(
        summary(&book, &policy, "codex", false)["state"],
        "verify_host"
    );
    assert!(authorize(&book, &policy, "codex", &operations(&now)[2]).is_err());
    book.trust(&target(&now), &pin).unwrap();
    Policy::read(&book).unwrap().check_revision(&rev).unwrap();
    policy.revoke(Some("codex"));
    policy.persist(&book).unwrap();
    assert!(policy.check_revision(&rev).is_err());
    assert_eq!(summary(&book, &policy, "codex", true), json!({"hosts":[]}));
    for op in operations(&now) {
        assert!(authorize(&book, &policy, "codex", &op).is_err());
        assert!(authorize(&book, &policy, "claude", &op).is_ok());
    }
    policy.revoke(None);
    assert_eq!(summary(&book, &policy, "claude", false)["exec"], false);
    assert!(authorize(&book, &policy, "claude", &operations(&now)[2]).is_err());
}

#[test]
fn legacy_scopes_survive_until_one_explicit_upgrade() {
    let tmp = tempfile::tempdir().unwrap();
    let mut book = Book::load(tmp.path()).unwrap();
    let h = add(&mut book, "已有", 22222);
    book.trust(&target(&h), &format!("SHA256:{}", "A".repeat(43)))
        .unwrap();
    let new = add(&mut book, "新增", 22222);
    let old = json!({
        "owner":principal().unwrap(),"revision":"previous","clients":["codex"],"events":[],
        "grants":[{"target":target(&h),"scope":{"upload":true,"download":false,"exec":false}}]
    });
    let legacy: Policy = serde_json::from_value(old.clone()).unwrap();
    assert_eq!(serde_json::to_value(&legacy).unwrap(), old);
    book.save_assistant(&legacy).unwrap();
    let mut policy = Policy::read(&book).unwrap();
    assert!(!policy.all_trusted);
    assert_eq!(summary(&book, &policy, "codex", false)["hosts"], 1);
    assert_eq!(summary(&book, &policy, "codex", false)["exec"], false);
    let [connect, check, exec, put, get] = operations(&h);
    for op in [connect, check, put] {
        assert!(authorize(&book, &policy, "codex", &op).is_ok());
    }
    for op in [exec, get].into_iter().chain(operations(&new)) {
        assert!(authorize(&book, &policy, "codex", &op).is_err());
    }
    policy.register(vec!["codex".into()]).unwrap();
    policy.persist(&book).unwrap();
    let current = Policy::read(&book).unwrap();
    assert!(current.all_trusted && current.legacy.is_empty());
    for op in operations(&new).into_iter().chain(operations(&h)) {
        assert!(authorize(&book, &current, "codex", &op).is_ok());
    }
    let mut invalid = old;
    invalid["all_trusted"] = json!(true);
    book.save_assistant(&serde_json::from_value(invalid).unwrap())
        .unwrap();
    assert!(matches!(Policy::read(&book), Err(DENIED)));
}

#[test]
fn app_local_data_identifier_matches_packaged_bundle() {
    let cfg: Value = serde_json::from_str(include_str!("../../../../tauri.conf.json")).unwrap();
    assert_eq!(cfg["identifier"], "io.github.aofengdaxia.zterminal");
    assert!(cfg.get("appDirectoriesOverride").is_none());
}

#[test]
fn unregistered_worker_never_creates_a_vault_and_concurrent_clients_can_reopen() {
    let tmp = tempfile::tempdir().unwrap();
    assert!(matches!(worker_book(tmp.path()), Err(DENIED)));
    assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);
    let book = Book::load(tmp.path()).unwrap();
    Policy::read(&book).unwrap().persist(&book).unwrap();
    let t = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        drop(book);
    });
    let reopened = worker_book(tmp.path()).unwrap();
    assert!(!Policy::read(&reopened).unwrap().revision.is_empty());
    t.join().unwrap();
}

#[test]
fn default_host_labels_do_not_disclose_an_address() {
    let mut host = Host {
        id: "private".into(),
        revision: "1234abcd00000000".into(),
        fingerprint: String::new(),
        profile: test_profile(),
    };
    assert_eq!(assistant_alias(&host), "测试机");
    host.profile.alias = host.profile.address.clone();
    assert_eq!(assistant_alias(&host), "主机-1234abcd");
    host.profile.address = "DEPLOY.EXAMPLE".into();
    host.profile.alias = "deploy.example".into();
    assert_eq!(assistant_alias(&host), "主机-1234abcd");
}
