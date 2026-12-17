//! Linux supervision. SSH verification is an opt-in, separate controller channel.
mod authentication;
use authentication::{Controller, State};
use serde::Deserialize;
use std::{
    io,
    os::unix::net::UnixStream,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use zterminal_core::{Host, valid_id};
use zterminal_ipc::controlled::{inherited, serve_async, serve_channel};
use zterminal_protocol::{Permission, Request, Response};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Provision {
    PutHost {
        host: Host,
    },
    SetGrant {
        principal: String,
        host_id: String,
        permissions: Vec<Permission>,
        expires_at: u64,
    },
    PinHost {
        host_id: String,
        fingerprint: String,
    },
    Unlock,
    Lock,
    Store {
        host_id: String,
        method: crate::adapters::vault::Method,
        length: usize,
    },
}

pub struct Launch {
    control: UnixStream,
    ssh: Option<(String, UnixStream, UnixStream)>,
    clients: Vec<(String, UnixStream)>,
}

impl Launch {
    pub fn load(roles: Vec<String>, probe: Option<String>) -> io::Result<Self> {
        if roles.is_empty() || roles.len() > 32 || roles.iter().chain(&probe).any(|r| !valid_id(r))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected 1 to 32 client bindings",
            ));
        }
        let count = if probe.is_some() { 3 } else { 1 };
        let mut sockets = inherited(roles.len() + count)?.into_iter();
        Ok(Self {
            control: sockets.next().expect("validated count"),
            ssh: probe.map(|name| {
                (
                    name,
                    sockets.next().expect("validated count"),
                    sockets.next().expect("validated count"),
                )
            }),
            clients: roles.into_iter().zip(sockets).collect(),
        })
    }

    pub async fn run(self) -> io::Result<()> {
        let policy = Arc::new(Mutex::new(State::default()));
        let mut clients = tokio::task::JoinSet::new();
        for (principal, socket) in self.clients {
            let policy = policy.clone();
            clients.spawn(async move {
                let result = serve_channel(socket, |request: Request| {
                    let reply = match (SystemTime::now().duration_since(UNIX_EPOCH), policy.lock())
                    {
                        (Ok(now), Ok(state)) => {
                            state.inventory.dispatch(request, &principal, now.as_secs())
                        }
                        _ => Response::Denied,
                    };
                    let reply = zterminal_ipc::bounded(reply);
                    match &reply {
                        Response::Hosts(hosts) => eprintln!(
                            "discovery caller={principal} result=allowed count={}",
                            hosts.len()
                        ),
                        Response::Status(_) => {}
                        _ => eprintln!("discovery caller={principal} result=rejected"),
                    }
                    reply
                })
                .await;
                if result.is_err() {
                    eprintln!("discovery caller={principal} result=channel_error")
                }
            });
        }
        // Losing the supervisor closes all private channels. There is no admin operation
        // on service.sock, on a client socket, or in the MCP tool set.
        let (secret, probe) = match self.ssh {
            Some((principal, secret, probe)) => (Some(secret), Some((principal, probe))),
            None => (None, None),
        };
        let controller = Controller::new(policy, secret)?;
        let admin = serve_async(self.control, |change: Provision| controller.apply(change));
        let Some((principal, socket)) = probe else {
            return admin.await;
        };
        tokio::select! {
            result=admin=>result,
            result=serve_async(socket, |request|controller.verify(&principal,request))=>result,
        }
    }
}
