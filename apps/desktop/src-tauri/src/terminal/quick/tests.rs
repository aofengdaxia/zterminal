//! Exercise the shared saved login, replacing only the native confirmation.
//! Unit tests use ephemeral keys. The OpenSSH fixture uses a disposable OS account.
use super::*;
use russh::{
    Channel, ChannelId, Pty,
    keys::{Algorithm, HashAlg, PrivateKey},
    server::{self, Auth, ChannelOpenHandle, Msg, Session},
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::{cell::RefCell, fs, path::Path, result::Result};
use tokio::{net::TcpListener, sync::mpsc};
use zeroize::Zeroizing;
use zterminal_protocol::terminal::Size;
use zterminal_protocol::terminal::{Event, Input};
use zterminal_ssh::Shell;

const SIZE: Size = Size { cols: 95, rows: 26 };

fn endpoint(port: u16) -> Profile {
    Profile {
        address: "127.0.0.1".into(),
        port,
        alias: "测试服务器".into(),
        environment: "默认".into(),
        method: Method::Password,
        login: "tester".into(),
    }
}

#[test]
fn endpoints_allow_dns_and_ipv6_but_no_secrets_or_commands() {
    for value in ["example.org", "127.0.0.1", "::1", "2001:db8::42"] {
        assert!(
            Profile {
                address: value.into(),
                ..endpoint(22)
            }
            .endpoint()
            .is_ok()
        );
    }
    for value in [
        "a b",
        "-oFoo",
        "test@example.org",
        "example.org:22",
        "x\n",
        "a..com",
    ] {
        assert!(
            Profile {
                address: value.into(),
                ..endpoint(22)
            }
            .endpoint()
            .is_err()
        );
    }
    assert!(endpoint(0).endpoint().is_err());
    let extra = serde_json::json!({"alias":"test","method":"password","environment":"default","address":"127.0.0.1","port":22,"login":"tester","password":"forbidden"});
    assert!(serde_json::from_value::<Profile>(extra).is_err());
}

struct Peer(Arc<AtomicUsize>, Option<u16>);

impl server::Handler for Peer {
    type Error = russh::Error;
    async fn auth_password(&mut self, login: &str, password: &str) -> Result<Auth, Self::Error> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(if login == "tester" && password == "test value 123456" {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }
    async fn auth_publickey(
        &mut self,
        user: &str,
        _: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        assert_eq!(user, "tester");
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Auth::Accept)
    }
    async fn auth_openssh_certificate(
        &mut self,
        user: &str,
        cert: &Certificate,
    ) -> Result<Auth, Self::Error> {
        assert_eq!(user, "tester");
        assert_eq!(cert.valid_principals(), &["tester"]);
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Auth::Accept)
    }
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _: &str,
        _: u32,
        reply: ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(host, "127.0.0.1");
        assert_eq!(Some(port), self.1.map(u32::from));
        let mut remote = tokio::net::TcpStream::connect(("127.0.0.1", self.1.unwrap()))
            .await
            .unwrap();
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut remote).await;
        });
        Ok(())
    }
    async fn channel_open_session(
        &mut self,
        _: Channel<Msg>,
        reply: ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }
    async fn pty_request(
        &mut self,
        id: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        assert_eq!((term, cols, rows), ("xterm-256color", 95, 26));
        session.channel_success(id)
    }
    async fn shell_request(
        &mut self,
        id: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(id)
    }
    async fn data(
        &mut self,
        id: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.1.is_some() {
            return Ok(());
        }
        session.data(id, data.to_vec())?;
        session.exit_status_request(id, 7)?;
        session.close(id)
    }
}

fn key() -> PrivateKey {
    PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()
}

async fn listen(keys: Vec<PrivateKey>) -> (u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    (port, serve(listener, keys))
}

fn serve(listener: TcpListener, keys: Vec<PrivateKey>) -> Arc<AtomicUsize> {
    serve_with_forward(listener, keys, None)
}
fn serve_with_forward(
    listener: TcpListener,
    keys: Vec<PrivateKey>,
    forward_port: Option<u16>,
) -> Arc<AtomicUsize> {
    let count = Arc::new(AtomicUsize::new(0));
    let attempts = count.clone();
    tokio::spawn(async move {
        for key in keys {
            let config = server::Config {
                keys: vec![key],
                auth_rejection_time: Duration::ZERO,
                ..Default::default()
            };
            let (stream, _) = listener.accept().await.unwrap();
            let peer = Peer(attempts.clone(), forward_port);
            tokio::spawn(async move {
                if let Ok(session) = server::run_stream(Arc::new(config), stream, peer).await {
                    let _ = session.await;
                }
            });
        }
    });
    count
}

// Test runners can use a permissive umask. Match the application's owned
// directory instead of implicitly trusting a shared temporary parent.
#[cfg(windows)]
fn private_root() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

#[cfg(unix)]
fn private_root() -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;
    tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

fn book(dir: &Path) -> super::Result<store::Book> {
    store::Book::load(dir)
}
fn target(host: Host) -> Target {
    Target {
        host_id: host.id,
        revision: host.revision,
    }
}
fn save(dir: &Path, port: u16, value: &str) -> Target {
    target(
        book(dir)
            .unwrap()
            .save(
                None,
                endpoint(port),
                Some(Secret::password(value.to_string()).unwrap()),
            )
            .unwrap(),
    )
}

#[test]
fn encrypted_catalog_survives_restart_and_protects_identity_and_revisions() {
    let root = private_root();
    let dir = root.path();
    let id = save(dir, 22, " \r\n  catalog-private-test-value  \r\n");
    let text = fs::read(dir.join(vault::DIRECTORY).join(store::HOST_FILE)).unwrap();
    let body = String::from_utf8_lossy(&text);
    assert!(!body.contains("catalog-private-test-value") && !body.contains("测试服务器"));
    let key_file = dir.join(vault::DIRECTORY).join(vault::KEY);
    let original = Zeroizing::new(fs::read(&key_file).unwrap());
    fs::write(&key_file, [11; 32]).unwrap();
    assert!(matches!(book(dir), Err("storage_corrupt")));
    fs::write(&key_file, original.as_slice()).unwrap();
    let mut b = book(dir).unwrap();
    assert!(matches!(book(dir), Err("login_busy")));
    assert_eq!(b.hosts().len(), 1);
    assert!(
        !serde_json::to_string(&b.hosts())
            .unwrap()
            .contains("catalog-private-test-value")
    );
    assert!(matches!(
        b.save(None, endpoint(23), None),
        Err("duplicate_alias")
    ));
    assert!(matches!(
        b.save(Some(&id), endpoint(23), None),
        Err("invalid_credential")
    ));
    let mut renamed = endpoint(22);
    renamed.alias = "新名称".into();
    let next = target(b.save(Some(&id), renamed, None).unwrap());
    assert_eq!(id.host_id, next.host_id);
    assert!(matches!(b.record(&id), Err("authorization_changed")));
    drop(b);
    assert_eq!(
        book(dir).unwrap().record(&next).unwrap().secret.value,
        "catalog-private-test-value"
    );
    book(dir).unwrap().delete(&next).unwrap();
    assert!(book(dir).unwrap().hosts().is_empty());
    let mut bytes = fs::read(dir.join(vault::DIRECTORY).join(store::HOST_FILE)).unwrap();
    bytes[12] ^= 1;
    fs::write(dir.join(vault::DIRECTORY).join(store::HOST_FILE), bytes).unwrap();
    assert!(matches!(book(dir), Err("storage_corrupt")));
}

#[test]
fn pasted_password_trims_edges_only_and_rejects_empty_or_multiline() {
    let value = Secret::password(" \t\r\n  a b  c 中  \r\n".into()).unwrap();
    assert!(value.value == "a b  c 中");
    for input in ["", " \r\n\t", "two\nlines", "a\rb", "a\0b"] {
        assert!(Secret::password(input.to_owned()).is_err());
    }
    assert!(Secret::password("x".repeat(MAX_SECRET + 1)).is_err());
    assert!(
        serde_json::from_value::<password::Request>(serde_json::json!({
            "op":"open", "saved":null, "managed":false, "value":"forbidden"
        }))
        .is_err()
    );
}

// Opt in only inside the network-isolated container in tests/openssh/desktop.sh.
#[tokio::test]
#[ignore = "requires the disposable sshd in tests/openssh/desktop.sh"]
async fn desktop_openssh_login() {
    // Run in two distinct test processes with the same private directory.
    // Neither an in-memory cache nor the credential input is available on restart.
    let first = match std::env::var("ZT_DESKTOP_PHASE").as_deref() {
        Ok("save") => true,
        Ok("reopen") => false,
        _ => panic!("run this test via tests/openssh/desktop.sh"),
    };
    // On Windows the disposable test launcher places the fixture files
    // beside a per-kex vault. Only permit a loopback SSH endpoint.
    #[cfg(windows)]
    let (config, password_file, port) = {
        let dir = std::env::current_dir().unwrap();
        let port = fs::read_to_string(dir.join("port")).unwrap();
        (
            dir.clone(),
            dir.join("test-password"),
            port.trim().parse::<u16>().unwrap(),
        )
    };
    #[cfg(unix)]
    let (config, password_file, port) = (
        Path::new("/run").to_owned(),
        Path::new("/home/desktop/test-password").to_owned(),
        22222,
    );
    let base = std::env::current_dir().unwrap();
    let load = || book(&base);
    let host_key = fs::read_to_string(config.join("test-host.pub")).unwrap();
    let pin = russh::keys::PublicKey::from_openssh(&host_key)
        .unwrap()
        .fingerprint(HashAlg::Sha256)
        .to_string();
    let id = if first {
        assert!(load().unwrap().hosts().is_empty());
        load().unwrap().save_model(&"local-fixture").unwrap();
        let password = Zeroizing::new(fs::read_to_string(password_file).unwrap());
        target(
            load()
                .unwrap()
                .save(
                    None,
                    Profile {
                        login: "sshtrial".into(),
                        ..endpoint(port)
                    },
                    Some(Secret::password(format!(" \r\n{} \r\n", password.as_str())).unwrap()),
                )
                .unwrap(),
        )
    } else {
        let saved = load().unwrap();
        assert_eq!(
            saved.model::<String>().unwrap().as_deref(),
            Some("local-fixture")
        );
        let mut hosts = saved.hosts();
        assert_eq!(hosts.len(), 1);
        let host = hosts.pop().unwrap();
        assert_eq!(host.fingerprint, pin);
        assert_eq!(host.profile.address, "127.0.0.1");
        assert_eq!(host.profile.port, port);
        target(host)
    };
    let compatibility = config.join("test-compat").exists();
    if first && compatibility {
        // This fixture only accepts NIST ECDH. The primary transport cannot
        // negotiate it and must not save a pin or attempt authentication.
        assert!(matches!(
            login(
                load,
                &id,
                |_| {},
                |_, _| async { panic!("unexpected trust request") }
            )
            .await,
            Err("algorithm_mismatch")
        ));
    }
    let expected = first.then_some(pin);
    let confirm = |_: Profile, offered: String| async move {
        assert_eq!(Some(offered), expected);
        Ok(())
    };
    let (tx, keys) = mpsc::channel(2);
    let (events, mut rx) = mpsc::channel(4);
    let tag = (!first).then_some([0x1a; 16]);
    let link;
    let forward = if compatibility {
        let client: compat::Client = login_with(load, &id, |_| {}, confirm).await.unwrap();
        let shell = client.shell(SIZE, tag).await.unwrap();
        let (tx, scripts) = mpsc::channel(1);
        link = crate::terminal::script::Link::Compatible(tx);
        tokio::spawn(async move { shell.forward(keys, &events, scripts).await })
    } else {
        let connection = login(load, &id, |_| {}, confirm).await.unwrap();
        #[cfg(target_os = "linux")]
        if std::env::var_os("ZT_DESKTOP_SERVICES").is_some() {
            crate::editor::openssh_trial(connection).await;
            return;
        }
        if first && std::env::var_os("ZT_DESKTOP_TREE").is_some() {
            let host = load().unwrap().hosts().pop().unwrap();
            files::local::tree::roundtrip(&connection, &host).await;
        }
        let shell = match tag {
            Some(marker) => Shell::with_diagnostics(connection, SIZE, marker).await,
            None => Shell::open(connection, SIZE, None).await,
        }
        .unwrap();
        link = crate::terminal::script::Link::Standard(shell.transport());
        tokio::spawn(async move { shell.forward(keys, &events).await.map_err(|_| "closed") })
    };
    timeout(Duration::from_secs(8), async {
        assert!(matches!(rx.recv().await, Some(Event::Ready)));
        if first {
            crate::terminal::script::tests::openssh_trial(link).await;
        }
        tx.send(Input::Resize {
            size: Size { cols: 91, rows: 31 },
        })
        .await
        .unwrap();
        if tag.is_some() {
            let mut received = String::new();
            tx.send(Input::Data {
                bytes: b"false\r".to_vec(),
            })
            .await
            .unwrap();
            while !received.contains(";D;1;user;") {
                let Some(Event::Data { bytes }) = rx.recv().await else {
                    panic!("missing Bash prompt after failure");
                };
                received.push_str(&String::from_utf8_lossy(&bytes));
                assert!(received.len() < 8192);
            }
            assert!(received.contains(&format!("633;{};E;", "1a".repeat(16))));
            assert!(received.contains(";bash;"));
            let mut dirs = crate::terminal::directory::Directories::new(&"1a".repeat(16));
            let mut output = received.as_bytes().to_vec();
            dirs.filter(&mut output);
            assert!(dirs.resolve(1, "file.conf").is_some());
            assert!(received.contains(";C\x07"));
            assert!(received.contains("?2004h"));
        }
        tx.send(Input::Data {
            bytes: b"test \"$(stty size)\" = \"31 91\" && exit 7 || exit 9\r".to_vec(),
        })
        .await
        .unwrap();
        loop {
            match rx.recv().await {
                Some(Event::Data { .. }) => (),
                Some(Event::Exit { code: Some(7) }) => break,
                _ => panic!("expected remote exit status 7"),
            }
        }
        forward.await.unwrap().unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn silent_peer_times_out_without_trust_and_can_retry_same_host() {
    use ConnectStage::*;
    use tokio::io::AsyncReadExt;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = private_root();
    let id = save(
        root.path(),
        listener.local_addr().unwrap().port(),
        "test value 123456",
    );
    let load = || book(root.path());
    let stages = RefCell::new(Vec::new());
    let progress = |s| stages.borrow_mut().push(s);

    // Accept a TCP connection but never send an SSH banner.
    let mut pending = Box::pin(login(load, &id, progress, |_, _| async {
        panic!("no trust prompt before a verified SSH handshake")
    }));
    let (mut peer, _) = tokio::select! {
        accepted = listener.accept() => accepted.unwrap(),
        _ = &mut pending => panic!("connection finished before accept"),
    };
    assert!(matches!(
        timeout(NETWORK_LIMIT + Duration::from_secs(2), pending).await,
        Ok(Err("ssh_timeout"))
    ));
    assert_eq!(stages.take(), [CheckingHost]);
    assert!(
        load()
            .unwrap()
            .record(&id)
            .unwrap()
            .host
            .fingerprint
            .is_empty()
    );
    let mut bytes = Vec::new();
    timeout(Duration::from_secs(1), peer.read_to_end(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert!(bytes.starts_with(b"SSH-"));

    let host_key = key();
    let attempts = serve(listener, vec![host_key.clone(), host_key]);
    let connection = login(load, &id, progress, |_, pin| async move {
        assert!(parse_pin(&pin).is_some());
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(
        stages.take(),
        [CheckingHost, Confirming, Connecting, Authenticating]
    );
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    drop(connection);
}

#[tokio::test]
async fn refused_tcp_port_does_not_ask_for_trust() {
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let root = private_root();
    let id = save(
        root.path(),
        socket.local_addr().unwrap().port(),
        "test value 123456",
    );
    let outcome = login(
        || book(root.path()),
        &id,
        |s| assert_eq!(s, ConnectStage::CheckingHost),
        |_, _| async { panic!("no trust decision on a refused socket") },
    )
    .await;
    assert!(matches!(outcome, Err("connection_refused")));
}

#[test]
fn local_credentials_survive_reopen_and_each_installation_has_a_private_key() {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let root = private_root();
    let base = root.path();
    let dir = base.join(vault::DIRECTORY);
    book(base)
        .unwrap()
        .save_model(&"private-test-credential")
        .unwrap();
    let file = dir.join(store::MODEL_FILE);
    assert!(
        !String::from_utf8_lossy(&fs::read(&file).unwrap()).contains("private-test-credential")
    );
    let target = save(base, 22, "test value 123456");
    for _ in 0..8 {
        let b = book(base).unwrap();
        assert!(b.record(&target).is_ok());
        assert_eq!(
            b.model::<String>().unwrap().as_deref(),
            Some("private-test-credential")
        );
    }
    #[cfg(unix)]
    assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);
    #[cfg(unix)]
    for name in [
        vault::KEY,
        "vault.lock",
        store::HOST_FILE,
        store::MODEL_FILE,
    ] {
        let meta = fs::metadata(dir.join(name)).unwrap();
        assert_eq!(meta.mode() & 0o777, 0o600);
        assert_eq!(meta.nlink(), 1);
    }
    let first = Zeroizing::new(fs::read(dir.join(vault::KEY)).unwrap());
    assert_eq!(first.len(), 32);
    let second = private_root();
    book(second.path()).unwrap();
    let other =
        Zeroizing::new(fs::read(second.path().join(vault::DIRECTORY).join(vault::KEY)).unwrap());
    assert!(first != other);

    book(base).unwrap().delete(&target).unwrap();
    assert!(book(base).unwrap().record(&target).is_err());
    fs::copy(file, dir.join(store::HOST_FILE)).unwrap();
    assert!(matches!(book(base), Err("storage_corrupt")));
}

#[test]
fn missing_invalid_and_incorrect_keys_preserve_host_or_model_only_data() {
    for name in [store::HOST_FILE, store::MODEL_FILE] {
        let root = private_root();
        let base = root.path();
        let dir = base.join(vault::DIRECTORY);
        if name == store::HOST_FILE {
            save(base, 22, "fixture-password");
        } else {
            book(base).unwrap().save_model(&"fixture-model").unwrap();
        }
        let encrypted = fs::read(dir.join(name)).unwrap();
        let path = dir.join(vault::KEY);
        let original = dir.join("original");
        fs::rename(&path, &original).unwrap();
        assert!(matches!(book(base), Err("local_key_missing")));
        assert!(!path.exists());
        fs::copy(&original, &path).unwrap();
        fs::write(&path, [11; 31]).unwrap();
        assert!(matches!(book(base), Err("local_key_invalid")));
        fs::write(&path, [11; 32]).unwrap();
        assert!(matches!(book(base), Err("storage_corrupt")));
        assert_eq!(fs::read(dir.join(name)).unwrap(), encrypted);
        fs::rename(&original, &path).unwrap();
        assert!(book(base).is_ok());
    }
}

#[cfg(unix)]
#[test]
fn rejects_exposed_or_linked_credentials_and_does_not_follow_directory_links() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = private_root();
    let base = root.path();
    let dir = base.join(vault::DIRECTORY);
    let other = private_root();
    fs::set_permissions(base, fs::Permissions::from_mode(0o777)).unwrap();
    assert!(matches!(book(base), Err("storage_permissions")));
    assert!(!dir.exists());
    fs::set_permissions(base, fs::Permissions::from_mode(0o700)).unwrap();
    symlink(other.path(), &dir).unwrap();
    assert!(matches!(book(base), Err("storage_permissions")));
    assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
    fs::remove_file(&dir).unwrap();
    save(base, 22, "fixture-password");
    book(base).unwrap().save_model(&"fixture-model").unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(matches!(book(base), Err("storage_permissions")));
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    #[cfg(unix)]
    for name in [
        vault::KEY,
        "vault.lock",
        store::HOST_FILE,
        store::MODEL_FILE,
    ] {
        let path = dir.join(name);
        let other = dir.join("duplicate");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(book(base), Err("storage_permissions")));
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::hard_link(&path, &other).unwrap();
        assert!(matches!(book(base), Err("storage_permissions")));
        fs::remove_file(&other).unwrap();
        fs::rename(&path, &other).unwrap();
        symlink(&other, &path).unwrap();
        assert!(matches!(book(base), Err("storage_permissions")));
        fs::rename(&other, &path).unwrap();
        assert!(book(base).is_ok());
    }
}

#[test]
fn old_encrypted_data_remains_separate_and_is_never_overwritten() {
    let root = private_root();
    let base = root.path();
    let old = base.join("ssh");
    assert!(!store::legacy(base, store::HOST_FILE));
    fs::create_dir(&old).unwrap();
    for name in [store::HOST_FILE, store::MODEL_FILE] {
        fs::write(old.join(name), b"legacy ciphertext").unwrap();
        assert!(store::legacy(base, name));
    }
    let empty = book(base).unwrap();
    assert!(empty.hosts().is_empty());
    assert!(empty.model::<String>().unwrap().is_none());
    drop(empty);
    save(base, 22, "fixture-password");
    book(base).unwrap().save_model(&"fixture-model").unwrap();
    for name in [store::HOST_FILE, store::MODEL_FILE] {
        assert!(!store::legacy(base, name));
        assert_eq!(fs::read(old.join(name)).unwrap(), b"legacy ciphertext");
    }
}

#[test]
fn invalid_model_cannot_be_silently_overwritten_or_substituted_for_hosts() {
    let root = private_root();
    let base = root.path();
    let dir = base.join(vault::DIRECTORY);
    let target = save(base, 22, "fixture-password");
    book(base).unwrap().save_model(&"fixture-model").unwrap();
    let path = dir.join(store::MODEL_FILE);
    fs::copy(dir.join(store::HOST_FILE), &path).unwrap();
    let bytes = fs::read(&path).unwrap();
    let b = book(base).unwrap();
    assert!(b.record(&target).is_ok());
    assert!(matches!(b.model::<String>(), Err("storage_corrupt")));
    assert!(matches!(
        b.save_model(&"replacement"),
        Err("storage_corrupt")
    ));
    assert_eq!(fs::read(&path).unwrap(), bytes);
}

#[tokio::test]
async fn verified_password_starts_interactive_shell_and_pins_reconnects() {
    let key1 = key();
    let expected = key1.public_key().fingerprint(HashAlg::Sha256).to_string();
    let (port, attempts) = listen(vec![key1.clone(), key1.clone(), key1, key()]).await;
    let root = private_root();
    let load = || book(root.path());
    let id = save(root.path(), port, "test value 123456");
    let conn = login(
        load,
        &id,
        |_| {},
        |profile, pin| async move {
            assert!(profile.description().contains("tester@127.0.0.1"));
            assert_eq!(pin, expected);
            Ok(())
        },
    )
    .await
    .unwrap();
    let shell = Shell::open(conn, SIZE, None).await.unwrap();
    let (tx, keys) = mpsc::channel(2);
    let (events, mut rx) = mpsc::channel(4);
    let forward = tokio::spawn(async move { shell.forward(keys, &events).await });
    timeout(Duration::from_secs(6), async {
        assert!(matches!(rx.recv().await, Some(Event::Ready)));
        let text = "运行测试\r".as_bytes().to_vec();
        tx.send(Input::Data {
            bytes: text.clone(),
        })
        .await
        .unwrap();
        assert!(matches!(rx.recv().await,Some(Event::Data{bytes}) if bytes==text));
        assert!(matches!(
            rx.recv().await,
            Some(Event::Exit { code: Some(7) })
        ));
        forward.await.unwrap().unwrap();
    })
    .await
    .unwrap();

    let stages = RefCell::new(Vec::new());
    let reconnected = login(
        load,
        &id,
        |stage| stages.borrow_mut().push(stage),
        |_, _| async { panic!("saved target must not ask again") },
    )
    .await
    .unwrap();
    assert_eq!(
        stages.take(),
        [ConnectStage::Connecting, ConnectStage::Authenticating,]
    );
    drop(reconnected);
    assert!(matches!(
        login(load, &id, |_| {}, |_, _| async { Ok(()) }).await,
        Err("host_key_changed")
    ));
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn compatibility_requires_approval_and_never_authenticates_a_changed_key() {
    let (port, attempts) = listen(vec![key(), key(), key(), key()]).await;
    let root = private_root();
    let load = || book(root.path());
    let id = save(root.path(), port, "test value 123456");
    assert!(matches!(
        login_with::<compat::Client, _>(load, &id, |_| {}, |_, _| async { Err("cancelled") }).await,
        Err("cancelled")
    ));
    assert!(
        load()
            .unwrap()
            .record(&id)
            .unwrap()
            .host
            .fingerprint
            .is_empty()
    );
    assert!(matches!(
        login_with::<compat::Client, _>(
            load,
            &id,
            |_| {},
            |_, pin| async move {
                assert!(parse_pin(&pin).is_some());
                Ok(())
            }
        )
        .await,
        Err("host_key_changed")
    ));
    // A pin recorded by compatibility mode is enforced by the primary path too.
    assert!(matches!(
        login(
            load,
            &id,
            |_| {},
            |_, _| async { panic!("saved target must not ask again") }
        )
        .await,
        Err("host_key_changed")
    ));
    assert_eq!(attempts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn early_disconnect_and_invalid_banner_have_distinct_redacted_errors() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    for (reply, expected) in [
        (vec![], "handshake_closed"),
        (vec![b'X'; 256], "invalid_banner"),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            BufReader::new(&mut socket)
                .read_line(&mut String::new())
                .await
                .unwrap();
            socket.write_all(&reply).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let root = private_root();
        let id = save(root.path(), port, "test value 123456");
        let result = login(
            || book(root.path()),
            &id,
            |_| {},
            |_, _| async { panic!("unexpected prompt") },
        )
        .await;
        assert_eq!(result.err(), Some(expected));
        server.await.unwrap();
    }
}

#[tokio::test]
async fn cancellation_or_switched_keys_send_no_password() {
    let (port, attempts) = listen(vec![key(), key(), key()]).await;
    let root = private_root();
    let load = || book(root.path());
    let id = save(root.path(), port, "test value 123456");
    assert!(matches!(
        login(load, &id, |_| {}, |_, _| async { Err("cancelled") }).await,
        Err("cancelled")
    ));
    assert!(
        load()
            .unwrap()
            .record(&id)
            .unwrap()
            .host
            .fingerprint
            .is_empty()
    );
    assert!(matches!(
        login(load, &id, |_| {}, |_, _| async { Ok(()) }).await,
        Err("host_key_changed")
    ));
    assert_eq!(attempts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn rejected_password_never_opens_a_shell() {
    let host = key();
    let (port, attempts) = listen(vec![host.clone(), host]).await;
    let root = private_root();
    let id = save(root.path(), port, "incorrect");
    assert!(matches!(
        login(|| book(root.path()), &id, |_| {}, |_, _| async { Ok(()) }).await,
        Err("authentication_failed")
    ));
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn key_and_user_certificate_work_and_mismatched_key_is_rejected() {
    use russh::keys::ssh_key::certificate::Builder;
    let user = key();
    let mut builder = Builder::new(
        vec![9u8; 32],
        user.public_key().key_data().clone(),
        1,
        4_000_000_000,
    )
    .unwrap();
    builder.valid_principal("tester").unwrap();
    let cert = builder.sign(&key()).unwrap().to_openssh().unwrap();
    assert!(matches!(
        Secret::key(&key(), Some(cert.clone())),
        Err("invalid_certificate")
    ));
    let host = key();
    let (port, attempts) = listen(vec![host; 5]).await;
    let root = private_root();
    let load = || book(root.path());
    for (method, certificate) in [(Method::Key, None), (Method::Certificate, Some(cert))] {
        let mut profile = endpoint(port);
        profile.method = method;
        if method == Method::Key {
            profile.alias = "私钥认证".into()
        }
        let secret = Secret::key(&user, certificate).unwrap();
        let id = target(load().unwrap().save(None, profile, Some(secret)).unwrap());
        login(
            load,
            &id,
            |_| {},
            |_, pin| async move {
                assert!(parse_pin(&pin).is_some() && method == Method::Key);
                Ok(())
            },
        )
        .await
        .unwrap();
        login_with::<compat::Client, _>(
            load,
            &id,
            |_| {},
            |_, _| async { panic!("saved target must not ask again") },
        )
        .await
        .unwrap();
    }
    assert_eq!(attempts.load(Ordering::SeqCst), 4);
}

// Exercise the real OpenSSH SFTP server over a private socket pair without
// network, user accounts or a persistent SSH daemon.
#[cfg(unix)]
#[tokio::test]
async fn sftp_roundtrip_rejects_overwrite_links_and_unverified_files() {
    use std::{
        os::{
            fd::OwnedFd,
            unix::{fs::symlink, net::UnixStream},
        },
        process::Command,
    };
    let executable = Path::new("/usr/lib/openssh/sftp-server");
    if !executable.exists() {
        eprintln!("OpenSSH SFTP server not installed");
        return;
    }
    let root = private_root();
    let dir = root.path();
    let remote = dir.join("remote");
    let dest = dir.join("download");
    fs::create_dir(&remote).unwrap();
    fs::create_dir(&dest).unwrap();
    let (client, server) = UnixStream::pair().unwrap();
    let mut child = Command::new(executable)
        .current_dir(dir)
        .env_clear()
        .stdin(OwnedFd::from(server.try_clone().unwrap()))
        .stdout(OwnedFd::from(server))
        .spawn()
        .unwrap();
    let shutdown = client.try_clone().unwrap();
    client.set_nonblocking(true).unwrap();
    let client = tokio::net::UnixStream::from_std(client).unwrap();
    let sftp = russh_sftp::client::SftpSession::new(client).await.unwrap();
    let name = "测试 data.bin";
    let file = dir.join(name);
    let body = vec![0xAE; 1024 * 1024 + 51];
    fs::write(&file, &body).unwrap();
    let path = remote.join(name);
    let text = path.to_str().unwrap();
    let folder = remote.to_str().unwrap();
    let report = |p: files::Progress| {
        assert!(p.bytes <= p.total);
        Ok(())
    };
    use files::jobs::{Job, Jobs, Status};
    let host = Host {
        id: "fixture".into(),
        revision: "one".into(),
        profile: endpoint(22),
        fingerprint: "pin".into(),
    };
    let jobs = Jobs::default();
    let mut first = Job::new(&host, true, folder, file.clone(), None).unwrap();
    jobs.start(dir, &first).unwrap();
    jobs.run(dir, &sftp, &mut first, &report).await.unwrap();
    jobs.finish(dir, &first.info.id, Ok(())).unwrap();
    assert_eq!(fs::read(&path).unwrap(), body);
    let mut conflict = Job::new(&host, true, folder, file.clone(), None).unwrap();
    jobs.start(dir, &conflict).unwrap();
    let result = jobs.run(dir, &sftp, &mut conflict, &report).await;
    assert_eq!(
        jobs.finish(dir, &conflict.info.id, result),
        Err("destination_exists")
    );
    let mut target = zterminal_protocol::terminal::Target {
        host_id: host.id.clone(),
        revision: host.revision.clone(),
    };
    let receipts = jobs.receipts(dir, &target).unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].id, first.info.id);
    assert_eq!(receipts[0].bytes, Some(body.len() as u64));
    let digest = ring::digest::digest(&ring::digest::SHA256, &body);
    let hex = digest
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    assert_eq!(receipts[0].sha256.as_deref(), Some(hex.as_str()));
    target.revision = "changed".into();
    assert!(jobs.receipts(dir, &target).unwrap().is_empty());
    let mut version = jobs.claim(dir, &conflict.info.id, true, false).unwrap();
    assert_ne!(version.info.name, name);
    jobs.run(dir, &sftp, &mut version, &report).await.unwrap();
    jobs.finish(dir, &version.info.id, Ok(())).unwrap();
    assert_eq!(fs::read(&version.info.remote).unwrap(), body);
    assert_eq!(fs::read(&path).unwrap(), body);
    fs::remove_file(&version.info.remote).unwrap();
    let size = body.len() as u64;
    assert_eq!(
        files::download(&sftp, text, size + 1, &dest, &report).await,
        Err("size_mismatch")
    );
    assert_eq!(
        files::download(&sftp, text, size, &dest, &|p| {
            if p.phase == "reading" && p.bytes == size {
                fs::write(&path, vec![1; size as usize]).unwrap();
            }
            Ok(())
        })
        .await,
        Err("digest_mismatch")
    );
    assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
    fs::write(&path, &body).unwrap();
    files::download(&sftp, text, size, &dest, &report)
        .await
        .unwrap();
    assert_eq!(fs::read(dest.join(name)).unwrap(), body);
    assert_eq!(
        files::download(&sftp, text, size, &dest, &report).await,
        Err("destination_exists")
    );
    let link = remote.join("link");
    symlink(&file, &link).unwrap();
    assert_eq!(
        files::download(&sftp, link.to_str().unwrap(), size, &dest, &report).await,
        Err("unsafe_source")
    );
    assert!(Job::new(&host, true, folder, link.clone(), None).is_err());
    // Both directions retain exactly the verified prefix across a restart.
    let stopped = dir.join("paused.bin");
    fs::write(&stopped, &body).unwrap();
    let into = dir.join("downloads");
    fs::create_dir(&into).unwrap();
    drop(jobs);
    for upload in [true, false] {
        let jobs = Jobs::default();
        let mut job = if upload {
            Job::new(&host, true, folder, stopped.clone(), None)
        } else {
            Job::new(&host, false, text, into.clone(), Some(size))
        }
        .unwrap();
        let id = job.info.id.clone();
        jobs.start(dir, &job).unwrap();
        let result = jobs
            .run(dir, &sftp, &mut job, &|p| {
                if ["writing", "reading"].contains(&p.phase) && p.bytes == 0 {
                    jobs.stop(dir, &id, false)?;
                }
                Ok(())
            })
            .await;
        assert_eq!(result, Err("transfer_paused"));
        assert_eq!(jobs.finish(dir, &id, result), result);
        drop(jobs);
        let jobs = Jobs::default();
        let list = jobs.list(dir).unwrap();
        assert_eq!(list[0].status, Status::Paused);
        assert!(!serde_json::to_string(&list).unwrap().contains("downloads/"));
        let sealed = fs::read(dir.join("transfers/credentials/tasks.v1")).unwrap();
        assert!(!String::from_utf8_lossy(&sealed).contains("paused.bin"));
        let mut resume = jobs.claim(dir, &id, false, false).unwrap();
        assert!(jobs.claim(dir, &id, false, false).is_err());
        let offset = std::sync::atomic::AtomicU64::new(0);
        let result = jobs
            .run(dir, &sftp, &mut resume, &|p| {
                if p.phase == "checking_prefix" {
                    offset.store(p.bytes, std::sync::atomic::Ordering::Relaxed);
                }
                Ok(())
            })
            .await;
        jobs.finish(dir, &id, result).unwrap();
        assert_eq!(
            offset.load(std::sync::atomic::Ordering::Relaxed),
            512 * 1024
        );
        let output = if upload {
            remote.join("paused.bin")
        } else {
            into.join(name)
        };
        assert_eq!(fs::read(&output).unwrap(), body);
        fs::remove_file(output).unwrap();
    }
    let jobs = Jobs::default();
    let mut job = Job::new(&host, true, folder, stopped.clone(), None).unwrap();
    let id = job.info.id.clone();
    jobs.start(dir, &job).unwrap();
    let result = jobs
        .run(dir, &sftp, &mut job, &|p| {
            if p.phase == "writing" && p.bytes == 0 {
                jobs.stop(dir, &id, true)?;
            }
            Ok(())
        })
        .await;
    assert_eq!(jobs.finish(dir, &id, result), Err("task_cancelled"));
    assert_eq!(jobs.list(dir).unwrap()[0].status, Status::Cancelled);
    jobs.forget(dir, &id).unwrap();
    assert!(jobs.forget(dir, &id).is_err());

    // Refuse both a modified source of the same size and an altered prefix.
    let mut job = Job::new(&host, true, folder, stopped.clone(), None).unwrap();
    let id = job.info.id.clone();
    jobs.start(dir, &job).unwrap();
    assert!(jobs.forget(dir, &id).is_err());
    let result = jobs
        .run(dir, &sftp, &mut job, &|p| {
            if p.phase == "writing" && p.bytes == 0 {
                jobs.stop(dir, &id, false)?;
            }
            Ok(())
        })
        .await;
    assert_eq!(jobs.finish(dir, &id, result), Err("transfer_paused"));
    let mut changed = body.clone();
    changed[0] ^= 1;
    fs::write(&stopped, &changed).unwrap();
    let mut job = jobs.claim(dir, &id, false, false).unwrap();
    let result = jobs.run(dir, &sftp, &mut job, &report).await;
    assert_eq!(jobs.finish(dir, &id, result), Err("source_changed"));
    fs::write(&stopped, &body).unwrap();
    let part = remote.join(format!(".zterminal-{id}.part"));
    fs::write(&part, &changed[..512 * 1024]).unwrap();
    let mut job = jobs.claim(dir, &id, false, false).unwrap();
    let result = jobs.run(dir, &sftp, &mut job, &report).await;
    assert_eq!(jobs.finish(dir, &id, result), Err("prefix_mismatch"));
    assert!(!remote.join("paused.bin").exists());
    let mut job = jobs.claim(dir, &id, false, true).unwrap();
    assert!(job.needs_remote_cleanup());
    // Cancelling a login prompt must never imply the staged file was removed.
    assert_eq!(jobs.finish(dir, &id, Err("cancelled")), Err("cancelled"));
    assert_eq!(jobs.list(dir).unwrap()[0].status, Status::Paused);
    job = jobs.claim(dir, &id, false, true).unwrap();
    let result = jobs.run(dir, &sftp, &mut job, &report).await;
    assert_eq!(jobs.finish(dir, &id, result), Err("task_cancelled"));
    assert!(!part.exists());
    let job = Job::new(&host, true, folder, stopped.clone(), None).unwrap();
    let id = job.info.id.clone();
    jobs.start(dir, &job).unwrap();
    assert_eq!(
        jobs.finish(dir, &id, Err("publication_unknown")),
        Err("publication_unknown")
    );
    assert_eq!(jobs.list(dir).unwrap()[0].status, Status::Unknown);
    assert!(jobs.claim(dir, &id, false, false).is_err());
    assert!(jobs.claim(dir, &id, true, false).is_err());
    assert_eq!(fs::read_dir(&remote).unwrap().count(), 2);
    assert!(files::validate("/../bad", None).is_err());
    assert!(files::validate("/tmp/file", Some((1 << 30) + 1)).is_err());

    use files::operations::{Action, create_folder, remote as operate};
    create_folder(&sftp, folder, "新建").await.unwrap();
    let created = remote.join("新建");
    assert!(created.is_dir());
    transfer_native_selection(&sftp, &created, &host).await;
    assert_eq!(
        create_folder(&sftp, folder, "新建").await,
        Err("destination_exists")
    );
    for invalid in ["..", "items/log", " ", "."] {
        assert!(create_folder(&sftp, folder, invalid).await.is_err());
    }
    let alias = remote.join("alias-for-dir");
    std::os::unix::fs::symlink(&created, &alias).unwrap();
    assert!(
        create_folder(&sftp, alias.to_str().unwrap(), "no")
            .await
            .is_err()
    );
    assert!(!created.join("no").exists());
    assert!(create_folder(&sftp, "/", "no").await.is_err());
    use std::os::unix::fs::MetadataExt;
    use zterminal_protocol::owner::{DirectoryEntry, EntryKind};
    let entry = |name: &str| {
        let meta = fs::symlink_metadata(remote.join(name)).unwrap();
        DirectoryEntry {
            name: name.to_owned(),
            bytes: Some(meta.len()),
            modified: Some(meta.mtime() as u32),
            kind: if meta.is_dir() {
                EntryKind::Directory
            } else {
                EntryKind::File
            },
        }
    };
    let rename = |name: &str| Action::Rename { name: name.into() };
    assert!(
        operate(&sftp, folder, &entry("link"), Action::Delete {}, &report)
            .await
            .is_err()
    );
    let original = entry(name);
    assert!(
        operate(&sftp, folder, &original, rename("../outside"), &report)
            .await
            .is_err()
    );
    assert!(
        operate(&sftp, folder, &original, rename("link"), &report)
            .await
            .is_err()
    );
    assert!(link.is_symlink());
    let mut stale = entry(name);
    stale.bytes = Some(1);
    assert!(
        operate(&sftp, folder, &stale, Action::Delete {}, &report)
            .await
            .is_err()
    );
    operate(&sftp, folder, &original, rename("新版.log"), &report)
        .await
        .unwrap();
    assert!(!path.exists());
    let renamed = entry("新版.log");
    let preview = operate(&sftp, folder, &renamed, Action::Preview {}, &report)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fs::read(&preview.path).unwrap(), body);
    assert_eq!(fs::metadata(&preview.path).unwrap().mode() & 0o777, 0o400);
    operate(&sftp, folder, &renamed, Action::Delete {}, &report)
        .await
        .unwrap();
    assert!(!remote.join("新版.log").exists());
    fs::create_dir(remote.join("test")).unwrap();
    fs::write(remote.join("test/keep"), b"keep").unwrap();
    assert!(
        operate(&sftp, folder, &entry("test"), Action::Delete {}, &report)
            .await
            .is_err()
    );
    assert_eq!(fs::read(remote.join("test/keep")).unwrap(), b"keep");
    fs::remove_file(remote.join("test/keep")).unwrap();
    operate(&sftp, folder, &entry("test"), rename("empty"), &report)
        .await
        .unwrap();
    operate(&sftp, folder, &entry("empty"), Action::Delete {}, &report)
        .await
        .unwrap();
    assert!(!remote.join("empty").exists());
    sftp.close().await.unwrap();
    drop(sftp);
    shutdown.shutdown(std::net::Shutdown::Both).unwrap();
    child.wait().unwrap();
}

// Exercise the handles the UI actually receives over IPC, including a skipped
// item, a collision between successes and two downloads to the same left pane.
#[cfg(unix)]
async fn transfer_native_selection(
    sftp: &russh_sftp::client::SftpSession,
    remote: &Path,
    host: &Host,
) {
    use files::jobs::{Job, Jobs, Status};
    let state = private_root();
    let home = private_root();
    let base = state.path();
    let dir = remote.to_str().unwrap();
    let mut browser = files::local::Browser::new(home.path().into(), base.into()).unwrap();
    let names = ["empty", "existing", "excluded", "部署说明.txt"];
    let sources = names
        .iter()
        .map(|n| home.path().join(n))
        .collect::<Vec<_>>();
    for (i, path) in sources.iter().enumerate() {
        fs::write(path, vec![i as u8; i * 42]).unwrap();
    }
    fs::write(remote.join("existing"), b"keep").unwrap();
    let batch = serde_json::to_value(browser.prepare(dir.into(), sources).unwrap()).unwrap();
    let jobs = Jobs::default();
    for item in batch["files"].as_array().unwrap() {
        if item["name"] == "excluded" {
            continue;
        }
        let token = item["token"].as_str().unwrap();
        let path = browser.upload_source(token, dir).unwrap();
        let mut job = Job::new(host, true, dir, path, None).unwrap();
        jobs.start(base, &job).unwrap();
        let result = jobs.run(base, sftp, &mut job, &|_| Ok(())).await;
        let receipt = jobs.finish(base, &job.info.id, result);
        if item["name"] == "existing" {
            assert_eq!(receipt, Err("destination_exists"));
        } else {
            receipt.unwrap();
        }
    }
    browser.discard_uploads(batch["id"].as_str().unwrap());
    assert!(
        browser
            .upload_source(batch["files"][2]["token"].as_str().unwrap(), dir)
            .is_err()
    );
    assert!(!remote.join("excluded").exists());
    assert_eq!(fs::read(remote.join("existing")).unwrap(), b"keep");
    let listing = serde_json::to_value(browser.list("~/", None, None).unwrap()).unwrap();
    let root = listing["folder"].as_str().unwrap();
    browser.create_folder(root, "收到").unwrap();
    let dest = serde_json::to_value(browser.list("~/收到", None, None).unwrap()).unwrap();
    for name in ["empty", "部署说明.txt"] {
        let path = remote.join(name);
        let expected = fs::read(home.path().join(name)).unwrap();
        assert_eq!(fs::read(&path).unwrap(), expected);
        let folder = browser.folder(dest["folder"].as_str().unwrap()).unwrap();
        let mut job = Job::new(
            host,
            false,
            path.to_str().unwrap(),
            folder,
            Some(expected.len() as u64),
        )
        .unwrap();
        jobs.start(base, &job).unwrap();
        let result = jobs.run(base, sftp, &mut job, &|_| Ok(())).await;
        jobs.finish(base, &job.info.id, result).unwrap();
        assert_eq!(
            fs::read(home.path().join("收到").join(name)).unwrap(),
            expected
        );
    }
    assert!(matches!(Jobs::default().list(base), Err("login_busy")));
    drop(jobs);
    let reopened = Jobs::default().list(base).unwrap();
    assert_eq!(reopened.len(), 5);
    assert_eq!(
        reopened
            .iter()
            .filter(|t| t.status == Status::Completed)
            .count(),
        4
    );
    assert!(
        reopened
            .iter()
            .any(|t| t.name == "existing" && t.status == Status::Conflict)
    );
}

pub(crate) async fn database_tunnel_for_test(
    target_port: u16,
) -> (u16, tokio::task::JoinHandle<()>) {
    let private = key();
    let expected = private
        .public_key()
        .fingerprint(HashAlg::Sha256)
        .to_string();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    serve_with_forward(listener, vec![private.clone(), private], Some(target_port));
    let dir = private_root();
    let id = save(dir.path(), port, "test value 123456");
    let conn = login(
        || book(dir.path()),
        &id,
        |_| {},
        |_, pin| async move {
            assert_eq!(pin, expected);
            Ok(())
        },
    )
    .await
    .unwrap();
    forward_database(conn, "127.0.0.1".into(), target_port)
        .await
        .unwrap()
}

#[tokio::test]
async fn database_tunnel_forwards_multiple_connections_and_closes() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (port, task) = database_tunnel_for_test(listener.local_addr().unwrap().port()).await;
    timeout(Duration::from_secs(5), async {
        for _ in 0..2 {
            let mut source = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap();
            let (mut dest, _) = listener.accept().await.unwrap();
            source.write_all(b"query").await.unwrap();
            let mut buf = [0u8; 5];
            dest.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"query");
            dest.write_all(b"reply").await.unwrap();
            source.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"reply");
        }
    })
    .await
    .unwrap();
    task.abort();
    let _ = task.await;
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err()
    );
}
