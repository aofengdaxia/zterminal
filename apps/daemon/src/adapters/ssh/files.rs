//! Bounded, owner-only directory metadata. No shell expansion or link traversal.
use super::authenticate;
use crate::adapters::{
    Failure::{self, DirectoryUnavailable as Unavailable},
    vault::Vault,
};
use zterminal_core::TrustedHost;
use zterminal_protocol::owner::{DirectoryCursor, OwnerReply};
use zterminal_ssh::files;

pub async fn directory(
    host: TrustedHost,
    vault: Vault,
    path: Option<String>,
    after: Option<DirectoryCursor>,
) -> Result<OwnerReply, Failure> {
    files::validate(path.as_deref(), after.as_ref()).map_err(|_| Unavailable)?;
    let connection = authenticate(&host, || vault.open(&host)).await?;
    drop(vault);
    files::directory(&connection, path, after)
        .await
        .map_err(|_| Unavailable)
}
