//! The CLI and packaged desktop share a single pairing store and SSH implementation.
#![cfg(any(target_os = "linux", target_os = "macos"))]
mod bridge;
pub mod managed;
mod pair;
#[cfg(feature = "cli")]
pub use bridge::run;
pub use bridge::{Result, uid};
pub use pair::{Config, Pair};
pub use zterminal_ssh::inspect;
