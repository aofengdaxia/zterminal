//! The CLI and packaged desktop share a single pairing store and SSH implementation.
#![cfg(any(target_os = "linux", target_os = "macos", windows))]
mod bridge;
pub mod managed;
mod pair;
pub use bridge::Result;
#[cfg(feature = "cli")]
pub use bridge::run;
#[cfg(unix)]
pub use bridge::uid;
#[cfg(unix)]
pub type LocalId = u32;
#[cfg(windows)]
pub type LocalId = String;

/// The local desktop or assistant principal, independent of the remote OS.
pub fn principal() -> Result<LocalId> {
    #[cfg(unix)]
    {
        let id = uid();
        if id == 0 || id == u32::MAX {
            return Err("dedicated_non_root_account_required");
        }
        Ok(id)
    }
    #[cfg(windows)]
    zterminal_platform::security::current_sid().map_err(|_| "invalid_local_account")
}
pub use pair::{Config, Pair, ServiceIdentity};
pub use zterminal_ssh::inspect;
