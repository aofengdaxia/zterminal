//! The Linux service authenticates using the vault before granting a PTY.
use super::authenticate;
use crate::adapters::{Failure, vault::Vault};
use zterminal_core::TrustedHost;
use zterminal_protocol::terminal::Size;
use zterminal_ssh::Shell;

pub async fn start(
    target: TrustedHost,
    vault: Vault,
    size: Size,
    bash: Option<[u8; 16]>,
) -> Result<Shell, String> {
    let connection = authenticate(&target, || vault.open(&target))
        .await
        .map_err(Failure::code)?;
    drop(vault);
    Shell::open(connection, size, bash)
        .await
        .map_err(String::from)
}
