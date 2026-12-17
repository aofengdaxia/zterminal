//! A trusted controller, the actual daemon binary and a one-use loopback SSH
//! server. Everything is generated for the test. No host files, agent or OS user.
#![cfg(target_os = "linux")]

use command_fds::{CommandFdExt, FdMapping};
use ring::rand::{SecureRandom, SystemRandom};
use russh::{
    keys::{Algorithm, HashAlg, PrivateKey, PublicKey, ssh_key::LineEnding},
    server::{self, Auth, PublicKeyOffer, VerifiedPublicKey},
};
use serde_json::{Value, json};
use std::{
    io::Read,
    os::unix::net::UnixStream as Socket,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, UnixStream},
    time::timeout,
};
use zeroize::Zeroizing;

const WAIT: Duration = Duration::from_secs(6);
struct Wire(BufReader<UnixStream>);

impl Wire {
    async fn send(&mut self, value: Value) {
        let mut frame = serde_json::to_vec(&value).unwrap();
        frame.push(b'\n');
        self.0.get_mut().write_all(&frame).await.unwrap();
    }
    async fn receive(&mut self) -> Value {
        let mut line = String::new();
        timeout(WAIT, self.0.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    }
    async fn call(&mut self, value: Value) -> Value {
        self.send(value).await;
        self.receive().await
    }
}

fn key() -> PrivateKey {
    PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()
}

fn pin(key: &PrivateKey) -> String {
    key.public_key().fingerprint(HashAlg::Sha256).to_string()
}

fn random_master() -> Zeroizing<[u8; 32]> {
    let mut master = Zeroizing::new([0; 32]);
    SystemRandom::new().fill(master.as_mut()).unwrap();
    master
}

fn permission() -> Value {
    json!({"action":"upload","scope":"incoming"})
}
fn verify() -> Value {
    json!({"host_id":"h-test","permission":permission()})
}
fn rejected(code: &str) -> Value {
    json!({"rejected":code})
}

struct Lab {
    child: Child,
    dir: tempfile::TempDir,
    control: Wire,
    secrets: Wire,
    probe: Wire,
    client: Wire,
    master: Zeroizing<[u8; 32]>,
}

impl Drop for Lab {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Lab {
    async fn new(server: &TcpListener) -> Self {
        rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable)
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let mut wires = Vec::new();
        let mut mappings = Vec::new();
        for child_fd in 3..=6 {
            let (local, remote) = Socket::pair().unwrap();
            local.set_nonblocking(true).unwrap();
            wires.push(Wire(BufReader::new(UnixStream::from_std(local).unwrap())));
            mappings.push(FdMapping {
                parent_fd: remote.into(),
                child_fd,
            });
        }
        let child = Command::new(env!("CARGO_BIN_EXE_zterminald"))
            .args(["--controlled-ssh", "uploader", "uploader"])
            .env_clear()
            .env("ZTERMINAL_RUNTIME_DIR", dir.path())
            .env("LISTEN_FDS", "4")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .fd_mappings(mappings)
            .unwrap()
            .spawn()
            .unwrap();
        let [control, secrets, probe, client] = wires.try_into().ok().unwrap();
        let mut lab = Self {
            child,
            dir,
            control,
            secrets,
            probe,
            client,
            master: random_master(),
        };
        lab.put(server, "tester", "demo").await;
        lab.grant(true).await;
        lab
    }
    async fn put(&mut self, listener: &TcpListener, login: &str, alias: &str) {
        let port = listener.local_addr().unwrap().port();
        assert_eq!(self.control.call(json!({"op":"put_host","host":{
            "id":"h-test","alias":alias,"address":"127.0.0.1","port":port,"login":login,"environment":"test"
        }})).await,true);
    }
    async fn grant(&mut self, enabled: bool) {
        let permissions: Vec<_> = enabled.then(permission).into_iter().collect();
        let expiry = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 60;
        assert_eq!(
            self.control
                .call(
                    json!({"op":"set_grant","principal":"uploader","host_id":"h-test",
            "permissions":permissions,"expires_at":expiry})
                )
                .await,
            true
        );
    }
    async fn trust(&mut self, key: &PrivateKey) {
        assert_eq!(
            self.control
                .call(json!({"op":"pin_host","host_id":"h-test","fingerprint":pin(key)}))
                .await,
            true
        );
    }
    async fn unlock(&mut self) {
        self.secrets
            .0
            .get_mut()
            .write_all(self.master.as_ref())
            .await
            .unwrap();
        assert_eq!(self.control.call(json!({"op":"unlock"})).await, true);
    }
    async fn store(&mut self, method: &str, secret: &[u8]) -> bool {
        self.secrets.0.get_mut().write_all(secret).await.unwrap();
        self.control
            .call(json!({"op":"store","host_id":"h-test","length":secret.len(),"method":method}))
            .await
            == true
    }
    async fn enroll(&mut self, key: &PrivateKey) {
        let pem = key.to_openssh(LineEnding::LF).unwrap();
        assert!(self.store("ed25519", pem.as_bytes()).await);
    }
    async fn prepare(&mut self, server_key: &PrivateKey, user_key: &PrivateKey) {
        self.trust(server_key).await;
        self.unlock().await;
        self.enroll(user_key).await;
    }
    async fn audit(&mut self) -> String {
        self.control.0.get_mut().shutdown().await.unwrap();
        let mut stderr = String::new();
        self.child
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut stderr)
            .unwrap();
        assert!(self.child.wait().unwrap().success());
        stderr
    }
}

#[derive(Clone)]
struct Account {
    require_second_factor: bool,
    allowed: PublicKey,
    password: Arc<Zeroizing<String>>,
    offers: Arc<AtomicUsize>,
    signed: Arc<AtomicUsize>,
    passwords: Arc<AtomicUsize>,
}

impl Account {
    fn new(user_key: &PrivateKey) -> Self {
        use rand::{RngExt, distr::Alphanumeric};
        let password = rand::rng()
            .sample_iter(Alphanumeric)
            .take(40)
            .map(char::from)
            .collect();
        Self {
            require_second_factor: false,
            allowed: user_key.public_key().clone(),
            password: Arc::new(Zeroizing::new(password)),
            offers: Default::default(),
            signed: Default::default(),
            passwords: Default::default(),
        }
    }

    async fn serve(&self, listener: &TcpListener, host_key: &PrivateKey) {
        let config = server::Config {
            keys: vec![host_key.clone()],
            auth_rejection_time: Duration::ZERO,
            inactivity_timeout: Some(WAIT),
            ..Default::default()
        };
        let (stream, _) = listener.accept().await.unwrap();
        let running = server::run_stream(Arc::new(config), stream, self.clone())
            .await
            .unwrap();
        // A rejected pin terminates key exchange from the client side.
        let _ = running.await;
    }

    async fn attempt(
        &self,
        lab: &mut Lab,
        listener: &TcpListener,
        host_key: &PrivateKey,
        expect: Value,
    ) {
        let (actual, _) = timeout(WAIT, async {
            tokio::join!(lab.probe.call(verify()), self.serve(listener, host_key))
        })
        .await
        .unwrap();
        assert_eq!(actual, expect);
    }
}

impl server::Handler for Account {
    type Error = russh::Error;

    async fn auth_publickey_offered(
        &mut self,
        user: &str,
        offer: PublicKeyOffer<'_>,
    ) -> Result<Auth, Self::Error> {
        self.offers.fetch_add(1, Ordering::SeqCst);
        Ok(if user == "tester" && offer.public_key == &self.allowed {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }
    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        self.signed.fetch_add(1, Ordering::SeqCst);
        Ok(if user == "tester" && key.public_key == &self.allowed {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }
    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        self.passwords.fetch_add(1, Ordering::SeqCst);
        Ok(if user == "tester" && password == self.password.as_str() {
            if self.require_second_factor {
                Auth::Reject {
                    proceed_with_methods: None,
                    partial_success: true,
                }
            } else {
                Auth::Accept
            }
        } else {
            Auth::reject()
        })
    }
}

async fn listener() -> TcpListener {
    TcpListener::bind(("127.0.0.1", 0)).await.unwrap()
}

#[tokio::test]
async fn host_identity_before_user_authentication() {
    let server = listener().await;
    let mut lab = Lab::new(&server).await;
    let host = key();
    let user = key();
    let account = Account::new(&user);
    assert_eq!(lab.probe.call(verify()).await, rejected("host_key_unknown"));
    assert_eq!(
        lab.control
            .call(json!({"op":"pin_host","host_id":"h-test","fingerprint":"SHA256:bad"}))
            .await,
        false
    );
    lab.trust(&host).await;
    assert_eq!(
        lab.probe.call(verify()).await,
        rejected("credential_locked")
    );
    lab.unlock().await;
    assert_eq!(
        lab.probe.call(verify()).await,
        rejected("credential_missing")
    );
    lab.enroll(&user).await;
    account
        .attempt(&mut lab, &server, &key(), rejected("host_key_changed"))
        .await;
    assert_eq!(account.offers.load(Ordering::SeqCst), 0);
    assert_eq!(account.signed.load(Ordering::SeqCst), 0);
    account
        .attempt(&mut lab, &server, &host, json!("authenticated"))
        .await;
    assert_eq!(account.signed.load(Ordering::SeqCst), 1);
    assert!(lab.store("password", account.password.as_bytes()).await);
    account
        .attempt(&mut lab, &server, &key(), rejected("host_key_changed"))
        .await;
    assert_eq!(account.passwords.load(Ordering::SeqCst), 0);
    account
        .attempt(&mut lab, &server, &host, json!("authenticated"))
        .await;
    assert_eq!(account.passwords.load(Ordering::SeqCst), 1);
    let audit = lab.audit().await;
    assert!(audit.contains("caller=uploader host=h-test result=authenticated"));
    assert!(audit.contains("HostKeyChanged"));
    assert!(!audit.contains(account.password.as_str()));
    for forbidden in ["PRIVATE KEY", "tester", "127.0.0.1", "SHA256:"] {
        assert!(!audit.contains(forbidden));
    }
}
#[tokio::test]
async fn rotation_lock_and_rebinding_have_no_fallback() {
    let server = listener().await;
    let mut lab = Lab::new(&server).await;
    let host = key();
    let old = key();
    let user = key();
    let account = Account::new(&user);
    lab.prepare(&host, &old).await;
    account
        .attempt(&mut lab, &server, &host, rejected("authentication_failed"))
        .await;
    lab.enroll(&user).await;
    assert!(!lab.store("ed25519", b"not a key").await);
    lab.put(&server, "tester", "renamed").await;
    account
        .attempt(&mut lab, &server, &host, json!("authenticated"))
        .await;
    assert_eq!(account.signed.load(Ordering::SeqCst), 1);
    assert_eq!(lab.control.call(json!({"op":"lock"})).await, true);
    assert_eq!(
        lab.probe.call(verify()).await,
        rejected("credential_locked")
    );
    lab.secrets
        .0
        .get_mut()
        .write_all(random_master().as_ref())
        .await
        .unwrap();
    assert_eq!(lab.control.call(json!({"op":"unlock"})).await, false);
    assert_eq!(
        lab.probe.call(verify()).await,
        rejected("credential_locked")
    );
    lab.unlock().await;
    account
        .attempt(&mut lab, &server, &host, json!("authenticated"))
        .await;
    let other = Account::new(&key());
    assert!(lab.store("password", other.password.as_bytes()).await);
    account
        .attempt(&mut lab, &server, &host, rejected("authentication_failed"))
        .await;
    assert_eq!(account.passwords.load(Ordering::SeqCst), 1);
    assert_eq!(account.signed.load(Ordering::SeqCst), 2);
    lab.trust(&key()).await;
    lab.trust(&host).await;
    assert_eq!(lab.probe.call(verify()).await, rejected("access_denied"));
    lab.grant(true).await;
    assert_eq!(
        lab.probe.call(verify()).await,
        rejected("credential_missing")
    );
    lab.enroll(&user).await;
    lab.put(&server, "different", "renamed").await;
    lab.put(&server, "tester", "demo").await;
    lab.grant(true).await;
    assert_eq!(lab.probe.call(verify()).await, rejected("host_key_unknown"));
    lab.trust(&host).await;
    assert_eq!(
        lab.probe.call(verify()).await,
        rejected("credential_missing")
    );
}

#[tokio::test]
async fn revocation_and_timeout_close_the_wire_without_retry() {
    let server = listener().await;
    let mut lab = Lab::new(&server).await;
    let host = key();
    let user = key();
    lab.prepare(&host, &user).await;
    for (action, scope) in [("upload", "other"), ("run_check", "incoming")] {
        assert_eq!(
            lab.probe
                .call(json!({"host_id":"h-test","permission":{"action":action,"scope":scope}}))
                .await,
            rejected("access_denied")
        );
    }
    lab.probe.send(verify()).await;
    let (pending, _) = timeout(WAIT, server.accept()).await.unwrap().unwrap();
    // TCP accept can precede the client's first write. Wait for the SSH
    // identification line to establish the exact point of revocation.
    let mut pending = BufReader::new(pending);
    let mut greeting = String::new();
    timeout(WAIT, pending.read_line(&mut greeting))
        .await
        .unwrap()
        .unwrap();
    assert!(greeting.starts_with("SSH-2.0-"));
    lab.grant(false).await;
    assert_eq!(lab.probe.receive().await, rejected("authorization_changed"));
    assert!(
        timeout(WAIT, pending.fill_buf())
            .await
            .unwrap()
            .unwrap()
            .is_empty()
    );
    assert_eq!(lab.probe.call(verify()).await, rejected("access_denied"));
    lab.grant(true).await;
    lab.probe.send(verify()).await;
    let (stalled, _) = timeout(WAIT, server.accept()).await.unwrap().unwrap();
    assert_eq!(lab.probe.receive().await, rejected("timeout"));
    drop(stalled);
    assert!(
        timeout(Duration::from_millis(100), server.accept())
            .await
            .is_err()
    );
    drop(server);
    assert_eq!(
        lab.probe.call(verify()).await,
        rejected("connection_failed")
    );
}

#[tokio::test]
async fn second_factor_stops_after_one_request() {
    let server = listener().await;
    let mut lab = Lab::new(&server).await;
    let host = key();
    let mut account = Account::new(&key());
    account.require_second_factor = true;
    lab.trust(&host).await;
    lab.unlock().await;
    assert!(lab.store("password", account.password.as_bytes()).await);
    account
        .attempt(&mut lab, &server, &host, rejected("verification_required"))
        .await;
    assert_eq!(account.passwords.load(Ordering::SeqCst), 1);
    assert_eq!(account.offers.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn local_shell_and_discovery_cannot_read_or_invoke_credentials() {
    let server = listener().await;
    let mut lab = Lab::new(&server).await;
    let host = key();
    let user = key();
    let account = Account::new(&user);
    lab.prepare(&host, &user).await;
    assert!(lab.store("password", account.password.as_bytes()).await);
    let list = lab
        .client
        .call(json!({"protocol_version":1,"operation":"list_hosts"}))
        .await;
    assert!(
        list == json!({"hosts":[{"alias":"demo","environment":"test","id":"h-test","permissions":[permission()]}]})
    );
    // The same-UID shell runs while credentials are unlocked. Check only this
    // disposable fixture. Do not read or print process memory, even on failure.
    let status = Command::new("/bin/sh")
        .arg("-c")
        .arg(
            r#"
        test "$(id -u)" = "$3" || exit 1
        test -z "$SSH_AUTH_SOCK$LISTEN_FDS$ZTERMINAL_CHANNEL" || exit 2
        test -S service.sock || exit 3
        for name in ./* ./.[!.]*; do
            if test -e "$name" && test "$name" != ./service.sock; then exit 4; fi
        done
        for fd in /proc/self/fd/*; do
            if test -S "$fd"; then exit 5; fi
        done
        for pid in "$1" "$2"; do
            test -d "/proc/$pid" || exit 8
            if ( : < "/proc/$pid/mem" ) 2>/dev/null; then exit 6; fi
            if readlink "/proc/$pid/fd/3" >/dev/null 2>&1; then exit 7; fi
        done
    "#,
        )
        .arg("isolated-test")
        .arg(lab.child.id().to_string())
        .arg(std::process::id().to_string())
        .arg(rustix::process::geteuid().as_raw().to_string())
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .current_dir(lab.dir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(
        status.success(),
        "local-shell isolation check failed: {status}"
    );
    for op in ["sign", "unlock", "store", "verify_ssh", "export"] {
        let mut socket = UnixStream::connect(lab.dir.path().join("service.sock"))
            .await
            .unwrap();
        socket
            .write_all(format!("{{\"protocol_version\":1,\"operation\":\"{op}\"}}\n").as_bytes())
            .await
            .unwrap();
        let mut bytes = Vec::new();
        timeout(
            WAIT,
            tokio::io::AsyncReadExt::read_to_end(&mut socket, &mut bytes),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(bytes.is_empty());
    }
    lab.client.send(verify()).await;
    let mut extra = String::new();
    assert_eq!(
        timeout(WAIT, lab.client.0.read_line(&mut extra))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    assert!(
        timeout(Duration::from_millis(100), server.accept())
            .await
            .is_err()
    );
    account
        .attempt(&mut lab, &server, &host, json!("authenticated"))
        .await;
    assert_eq!(account.passwords.load(Ordering::SeqCst), 1);
}
