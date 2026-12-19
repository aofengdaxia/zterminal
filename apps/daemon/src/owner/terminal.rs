//! Only the UID-checked desktop transport reaches this handler. Never hold the
//! catalog lock during a session. Host deletion and rotation drop the watch sender.
use super::{Manager, target};
use crate::adapters::{Failure, ssh, vault::Vault};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{Mutex, watch},
    time::timeout,
};
use zterminal_core::TrustedHost;
use zterminal_ipc::terminal::{Reader, Writer};
use zterminal_protocol::terminal::{Event, Input, Open, Target};

impl Manager {
    pub(super) async fn session_target(
        &mut self,
        requested: &Target,
    ) -> Result<(TrustedHost, Vault, watch::Receiver<()>), Failure> {
        let data = self.storage.load(false).await?.data;
        let entry = super::matching_host(&data, requested)?;
        let host = target(entry)?;
        data.vault.ready(&entry.id)?;
        let changed = self
            .sessions
            .entry(entry.id.clone())
            .or_insert_with(|| watch::channel(()).0)
            .subscribe();
        Ok((host, data.vault, changed))
    }
}

pub(super) async fn handle(
    manager: Arc<Mutex<Manager>>,
    open: Open,
    input: Reader<Input>,
    mut output: Writer<Event>,
) {
    let begin = async {
        let (target, vault, mut changed) = manager
            .lock()
            .await
            .session_target(&open.target)
            .await
            .map_err(Failure::code)?;
        let shell = tokio::select! {
            biased;
            _ = changed.changed() => return Err(Failure::AuthorizationChanged.code()),
            result=ssh::terminal::start(target,vault,open.size,open.bash) => result?,
        };
        Ok((shell, changed))
    };
    let (shell, mut changed) = match timeout(Duration::from_secs(15), begin)
        .await
        .unwrap_or_else(|_| Err(Failure::Timeout.code()))
    {
        Ok(session) => session,
        Err(code) => {
            let _ = output.write(&Event::Error { code }).await;
            return;
        }
    };
    // On revocation drop the entire stream (even a partially written frame).
    tokio::select! {
        biased;
        _ = changed.changed() => {},
        _ = shell.forward(Keys(input), Screen(output)) => {},
    }
}

struct Keys(Reader<Input>);
impl zterminal_ssh::Keys for Keys {
    async fn next(&mut self) -> Option<Input> {
        self.0.read().await.ok()
    }
}

struct Screen(Writer<Event>);
impl zterminal_ssh::Screen for Screen {
    async fn write(&mut self, event: Event) -> std::io::Result<()> {
        self.0.write(&event).await
    }
}
