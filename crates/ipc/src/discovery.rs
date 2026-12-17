use crate::{DEADLINE, exchange};
use std::io;
use tokio::time::timeout;
use zterminal_protocol::{HostList, Operation, Response};

#[derive(Clone, Copy, Debug)]
pub enum HostError {
    Denied,
    Unavailable,
    Incompatible,
    TooLarge,
}
impl HostError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Denied => "access_denied",
            Self::Unavailable => "service_unavailable",
            Self::Incompatible => "incompatible_protocol",
            Self::TooLarge => "result_too_large",
        }
    }
}

#[derive(Default)]
pub struct HostClient {
    #[cfg(target_os = "linux")]
    channel: Option<tokio::sync::Mutex<Option<std::os::unix::net::UnixStream>>>,
}

impl HostClient {
    /// Initialize before starting the async runtime. There is no client option for a role.
    pub fn from_launcher() -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        if std::env::var_os("ZTERMINAL_CHANNEL").is_some() {
            let mut sockets = crate::controlled::inherited(1)?;
            return Ok(Self {
                channel: Some(tokio::sync::Mutex::new(sockets.pop())),
            });
        }
        Ok(Self::default())
    }

    pub async fn list(&self) -> Result<HostList, HostError> {
        let result = timeout(DEADLINE, self.request())
            .await
            .map_err(|_| HostError::Unavailable)?
            .map_err(|e| match e.kind() {
                io::ErrorKind::PermissionDenied => HostError::Denied,
                io::ErrorKind::InvalidData => HostError::Incompatible,
                _ => HostError::Unavailable,
            })?;
        match result {
            Response::Hosts(hosts) => Ok(HostList { hosts }),
            Response::Denied => Err(HostError::Denied),
            Response::TooLarge => Err(HostError::TooLarge),
            _ => Err(HostError::Incompatible),
        }
    }

    async fn request(&self) -> io::Result<Response> {
        #[cfg(target_os = "linux")]
        if let Some(channel) = &self.channel {
            let mut guard = channel.lock().await;
            // On cancellation, timeout or framing error, discard the stream. The next
            // request must never consume the abandoned call's response.
            let socket = guard.take().ok_or(io::ErrorKind::NotConnected)?;
            let mut stream = tokio::net::UnixStream::from_std(socket)?;
            let reply = crate::round_trip(&mut stream, Operation::ListHosts).await?;
            *guard = Some(stream.into_std()?);
            return Ok(reply);
        }
        // The public endpoint only serves status. Never accept host data from it.
        match exchange(Operation::ListHosts).await? {
            Response::Denied => Ok(Response::Denied),
            _ => Err(crate::invalid_frame()),
        }
    }
}
