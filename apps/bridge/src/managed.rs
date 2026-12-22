//! Desktop-launched listeners. The local administrator can ask only for the
//! identity of a running listener or stop it. Assistant sessions continue to
//! require the separately enrolled peer UID and the typed task protocol.
use crate::{Pair, Result, bridge::listen};
#[cfg(unix)]
use crate::{pair::owned_dir, uid};
#[cfg(unix)]
use std::{
    fs::{self, DirBuilder, Permissions},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::Path,
};
use std::{
    io::{self, ErrorKind},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
#[cfg(unix)]
use tokio::net::UnixStream as Stream;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};
#[cfg(windows)]
use zterminal_ipc::pipe::{self, Stream};
#[cfg(unix)]
use zterminal_protocol::executor::valid_name;

const BIND: &str = "bridge_socket_unavailable";
const INVALID: &str = "invalid_pair";
const LIMIT: Duration = Duration::from_secs(2);

#[cfg(unix)]
fn directory() -> PathBuf {
    let base = if cfg!(target_os = "macos") {
        "/private/tmp"
    } else {
        "/tmp"
    };
    Path::new(base).join(format!("zterminal-bridge-{}", uid()))
}

#[cfg(windows)]
pub fn socket(name: &str) -> Result<PathBuf> {
    pipe::path(&crate::principal()?, name, false).map_err(|_| INVALID)
}

#[cfg(unix)]
pub fn socket(name: &str) -> Result<PathBuf> {
    if !valid_name(name) || uid() == 0 {
        return Err(INVALID);
    }
    Ok(directory().join(format!("{name}.sock")))
}

#[cfg(windows)]
pub async fn serve(pair: Pair) -> Result<()> {
    let home = std::env::home_dir().ok_or("private_storage_required")?;
    let _guard = pair.lock_listener(&home)?;
    listen(Arc::new(pair)).await
}

#[cfg(unix)]
pub async fn serve(pair: Pair) -> Result<()> {
    let path = socket(&pair.config.name)?;
    let dir = directory();
    match DirBuilder::new().mode(0o711).create(&dir) {
        Ok(()) => fs::set_permissions(&dir, Permissions::from_mode(0o711)).map_err(|_| BIND)?,
        Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err(BIND),
    }
    owned_dir(&dir, 0o066)?;
    if fs::metadata(&dir).map_err(|_| BIND)?.permissions().mode() & 0o111 != 0o111 {
        return Err(BIND);
    }
    listen(Arc::new(pair), path, true).await
}

// This handler is selected only after verifying the kernel peer UID equals
// the broker UID. Its messages can never enter the SSH task stream.
pub(crate) async fn control(mut client: Stream, pair: &Pair) -> bool {
    let Ok(public) = pair.authorized_key() else {
        return false;
    };
    let exchange = async {
        client.write_all(public.as_bytes()).await?;
        client.write_u8(b'\n').await?;
        match client.read_u8().await? {
            b'S' => {
                client.write_u8(b'Y').await?;
                Ok::<_, io::Error>(true)
            }
            _ => Ok(false),
        }
    };
    matches!(timeout(LIMIT, exchange).await, Ok(Ok(true)))
}

async fn contact(pair: &Pair, stop: bool) -> Result<bool> {
    #[cfg(unix)]
    let path = socket(&pair.config.name)?;
    #[cfg(unix)]
    match directory().symlink_metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        _ => owned_dir(&directory(), 0o066)?,
    }
    let public = pair.authorized_key()?;
    let rpc = async {
        #[cfg(windows)]
        let connected = pipe::connect(&crate::principal()?, &pair.config.name, true).await;
        #[cfg(unix)]
        let connected = Stream::connect(path).await;
        let mut s = match connected {
            Ok(s) => s,
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
                return Ok(false);
            }
            Err(_) => return Err(BIND),
        };
        #[cfg(unix)]
        if s.peer_cred().map_err(|_| BIND)?.uid() != uid() {
            return Err(BIND);
        }
        let mut proof = vec![0; public.len() + 1];
        s.read_exact(&mut proof).await.map_err(|_| BIND)?;
        if !proof.ends_with(b"\n") || proof[..public.len()] != *public.as_bytes() {
            return Err("listener_mismatch");
        }
        s.write_u8(if stop { b'S' } else { b'?' })
            .await
            .map_err(|_| BIND)?;
        if stop && s.read_u8().await.map_err(|_| BIND)? != b'Y' {
            return Err(BIND);
        }
        Ok(true)
    };
    timeout(LIMIT, rpc).await.map_err(|_| BIND)?
}

pub async fn running(pair: &Pair) -> Result<bool> {
    contact(pair, false).await
}

pub async fn stop(pair: &Pair) -> Result<()> {
    if contact(pair, true).await? {
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if !running(pair).await? {
                return Ok(());
            }
        }
        return Err("stop_unconfirmed");
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::Config;

    #[tokio::test]
    async fn lifecycle_never_needs_a_desktop_or_a_network() {
        let home = tempfile::tempdir().unwrap();
        let name = format!("lifecycle{}", std::process::id());
        let config = Config {
            name: name.clone(),
            address: "executor.invalid".into(),
            port: 22,
            login: "receiver".into(),
            assistant_uid: "S-1-5-21-1-2-3-12345".into(),
            service_uid: crate::ServiceIdentity::Linux(12001),
            pin: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
        };
        let pair = Arc::new(Pair::create(home.path(), config).unwrap());
        assert!(!running(&pair).await.unwrap());
        for _ in 0..2 {
            let job = tokio::spawn(listen(pair.clone()));
            for _ in 0..20 {
                if running(&pair).await.unwrap() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(running(&pair).await.unwrap());
            stop(&pair).await.unwrap();
            timeout(Duration::from_secs(2), job)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(!running(&pair).await.unwrap());
        }
    }
}
