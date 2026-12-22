pub mod spool;
pub mod ssh;
pub mod storage;
pub mod vault;

// Only these fixed errors may cross the private verification boundary.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    AccessDenied,
    HostKeyUnknown,
    HostKeyChanged,
    #[cfg(any(test, unix))]
    TargetNotAllowed,
    CredentialLocked,
    CredentialMissing,
    InvalidCredential,
    ConnectionFailed,
    HandshakeFailed,
    AuthenticationFailed,
    VerificationRequired,
    Timeout,
    AuthorizationChanged,
    InvalidProfile,
    DirectoryUnavailable,
    NotFound,
    DuplicateAlias,
    ConfirmationExpired,
    #[cfg(unix)]
    KeyringUnavailable,
    MasterKeyMissing,
    StorageUnavailable,
    StorageCorrupt,
    CapacityReached,
    InvalidGrant,
    GrantExists,
}

impl Failure {
    pub fn code(self) -> String {
        serde_json::to_value(self)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| "unavailable".into())
    }
}
pub fn epoch_seconds() -> Result<u64, Failure> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|_| Failure::AccessDenied)
}
