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

#[test]
fn access_requires_current_profile_pin_client_and_scope() {
    let tmp = tempfile::tempdir().unwrap();
    let mut book = Book::load(tmp.path()).unwrap();
    let h = book
        .save(
            None,
            test_profile(),
            Some(Secret::password("discarded-fixture".into()).unwrap()),
        )
        .unwrap();
    let target = Target {
        host_id: h.id.clone(),
        revision: h.revision.clone(),
    };
    let g = Grant {
        target: target.clone(),
        scope: Scope::default(),
    };
    assert!(review(&book, std::slice::from_ref(&g)).is_err());
    book.trust(&target, &format!("SHA256:{}", "A".repeat(43)))
        .unwrap();
    assert!(review(&book, std::slice::from_ref(&g)).is_ok());
    assert!(review(&book, &[g.clone(), g.clone()]).is_err());
    let mut p = Policy::read(&book).unwrap();
    let connect = Operation::Connect {
        host_id: h.revision.clone(),
    };
    let check = Operation::Check {
        host_id: h.revision.clone(),
        check: "disk".into(),
    };
    let exec = Operation::Exec {
        host_id: h.revision.clone(),
        command: "true".into(),
    };
    let put = Operation::Upload {
        host_id: h.revision.clone(),
        file: "file".into(),
        directory: "/tmp".into(),
    };
    let get = Operation::Download {
        host_id: h.revision.clone(),
        path: "/tmp/file".into(),
    };
    p.grants.push(g);
    assert!(authorize(&book, &p, "codex", &connect).is_err());
    p.clients.push("codex".into());
    assert!(authorize(&book, &p, "claude", &connect).is_err());
    for op in [&connect, &check] {
        assert!(authorize(&book, &p, "codex", op).is_ok());
    }
    for op in [&put, &get, &exec] {
        assert!(authorize(&book, &p, "codex", op).is_err());
    }
    p.grants[0].scope.upload = true;
    assert!(authorize(&book, &p, "codex", &put).is_ok());
    assert!(authorize(&book, &p, "codex", &get).is_err());
    p.persist(&book).unwrap();
    let old = p.revision.clone();
    let s = summary(&book, &p, "codex", true).to_string();
    for hidden in [
        "127.0.0.1",
        "test-user",
        "discarded-fixture",
        "SHA256",
        h.id.as_str(),
    ] {
        assert!(!s.contains(hidden));
    }
    assert!(s.contains("测试机"));
    assert_eq!(summary(&book, &p, "claude", true), json!({"hosts":[]}));
    assert_eq!(summary(&book, &p, "codex", false)["target_checked"], false);
    drop(book);
    let mut book = Book::load(tmp.path()).unwrap();
    let mut policy = Policy::read(&book).unwrap();
    policy.check_revision(&old).unwrap();
    policy.grants[0].scope.exec = true;
    policy.persist(&book).unwrap();
    assert!(policy.check_revision(&old).is_err());
    assert!(authorize(&book, &policy, "codex", &exec).is_ok());
    let replacement = book.save(Some(&target), test_profile(), None).unwrap();
    assert_ne!(replacement.revision, h.revision);
    assert!(authorize(&book, &policy, "codex", &exec).is_err());
    assert_eq!(summary(&book, &policy, "codex", false)["ready"], false);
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
