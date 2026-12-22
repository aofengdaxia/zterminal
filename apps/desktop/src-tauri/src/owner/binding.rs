//! Pin the service identity from native input only. A live desktop must not
//! silently switch the endpoint of any outstanding grant, terminal or approval.
//! An explicit launcher configuration always wins, including invalid values.
use crate::{packaged, terminal::quick::native, vault::Vault};
use std::{io::Read, path::Path, sync::Mutex, time::Duration};
use tauri::{Manager, WebviewWindow};
use zterminal_ipc::owner::OwnerClient;
use zterminal_protocol::owner::{OwnerReply, OwnerRequest};

type Result<T> = std::result::Result<T, &'static str>;
const IO: &str = "storage_unavailable";
const INVALID: &str = "invalid_service_account";
const CHANGED: &str = "service_profile_changed";
const DIRECTORY: &str = "owner-service-v1";
const FILE: &str = "identity.json";

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    #[cfg(unix)]
    service: u32,
    #[cfg(windows)]
    service: String,
    #[cfg(windows)]
    assistant: String,
}

impl Profile {
    fn client(&self) -> Result<OwnerClient> {
        #[cfg(unix)]
        let client = OwnerClient::pinned(self.service);
        #[cfg(windows)]
        let client = OwnerClient::pinned(self.service.clone(), self.assistant.clone());
        client.map_err(|_| INVALID)
    }

    fn description(&self) -> String {
        #[cfg(unix)]
        return format!("认证服务 UID  {}", self.service);
        #[cfg(windows)]
        return format!(
            "认证服务 SID  {}\n助手 SID  {}",
            self.service, self.assistant
        );
    }

    async fn prompt(window: &WebviewWindow) -> Result<Self> {
        #[cfg(unix)]
        {
            let uid = native::service_uid(window).await?;
            if !uid.bytes().all(|c| c.is_ascii_digit()) {
                return Err(INVALID);
            }
            Ok(Self {
                service: uid.parse().map_err(|_| INVALID)?,
            })
        }
        #[cfg(windows)]
        {
            super::native_dialog(window.clone(), move |_| {
                let service = native::visible_input(
                    "绑定本机认证服务",
                    "请在运行 zterminald 的独立账号中用 whoami /user 核对服务 SID。",
                    "下一步",
                    "服务账号 SID",
                )?;
                let assistant = native::visible_input(
                    "核对助手身份",
                    "输入服务启动时指定的独立助手账号 SID。请在助手账号中用 whoami /user 核对。",
                    "检查连接",
                    "助手账号 SID",
                )?;
                Ok(Self {
                    service: service.trim().into(),
                    assistant: assistant.trim().into(),
                })
            })
            .await
        }
    }

    fn read(vault: &Vault) -> Result<Option<Self>> {
        let Some(mut f) = vault.read(FILE)? else {
            return Ok(None);
        };
        if f.metadata().map_err(|_| IO)?.len() > 512 {
            return Err(INVALID);
        }
        let mut bytes = Vec::new();
        (&mut f).take(513).read_to_end(&mut bytes).map_err(|_| IO)?;
        if bytes.len() > 512 {
            return Err(INVALID);
        }
        let account: Self = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        account.client()?;
        Ok(Some(account))
    }
}

#[derive(Default)]
enum State {
    #[default]
    Unread,
    Active(Option<Profile>),
    Detached,
}

#[derive(Default)]
pub struct Binding(Mutex<State>);

impl Binding {
    fn current(&self, base: &Path) -> Result<Option<Profile>> {
        let mut state = self.0.lock().map_err(|_| IO)?;
        if matches!(*state, State::Unread) {
            *state = State::Active(Profile::read(&Vault::open_directory(base, DIRECTORY)?)?);
        }
        match &*state {
            State::Active(value) => Ok(value.clone()),
            _ => Err(CHANGED),
        }
    }
    fn update(&self, base: &Path, expected: Option<Profile>, new: Option<Profile>) -> Result<()> {
        let mut state = self.0.lock().map_err(|_| IO)?;
        if !matches!(&*state, State::Active(value) if *value==expected)
            || expected.is_some() == new.is_some()
        {
            return Err(CHANGED);
        }
        let vault = Vault::open_directory(base, DIRECTORY)?;
        if Profile::read(&vault)? != expected {
            return Err(CHANGED);
        }
        if let Some(profile) = new {
            profile.client()?;
            vault.replace(FILE, &serde_json::to_vec(&profile).map_err(|_| IO)?)?;
            *state = State::Active(Some(profile));
        } else {
            vault.remove(FILE)?;
            *state = State::Detached;
        }
        Ok(())
    }
}

fn launcher() -> bool {
    #[cfg(unix)]
    return std::env::var_os("ZTERMINAL_AUTH_UID").is_some();
    #[cfg(windows)]
    return std::env::var_os("ZTERMINAL_AUTH_SID").is_some()
        || std::env::var_os("ZTERMINAL_ASSISTANT_SID").is_some();
}
fn current(window: &WebviewWindow) -> Result<Option<Profile>> {
    window
        .state::<Binding>()
        .current(&window.path().app_local_data_dir().map_err(|_| IO)?)
}

pub(crate) fn client(window: &WebviewWindow) -> Result<OwnerClient> {
    if launcher() {
        return OwnerClient::configured().map_err(|_| "owner_disabled");
    }
    current(window)?.ok_or("owner_disabled")?.client()
}

pub(crate) fn source(window: &WebviewWindow) -> &'static str {
    if launcher() {
        return "launcher";
    }
    match current(window) {
        Ok(Some(_)) => "saved",
        Ok(None) => "none",
        Err(CHANGED) => "restart",
        Err(_) => "unavailable",
    }
}

#[tauri::command]
pub async fn bind_service(window: WebviewWindow, remove: bool) -> Result<()> {
    packaged(&window)?;
    if launcher() {
        return Err("service_launcher");
    }
    let old = current(&window)?;
    if remove != old.is_some() {
        return Err(CHANGED);
    }
    let new = if let Some(profile) = &old {
        native::confirm_action(&window,"解除本机绑定",format!(
            "{}\n\n只移除桌面保存的服务身份。不会停止服务、断开已打开的会话、删除主机或撤销助手授权。若需撤权，请先在主机授权中处理。重新绑定前请退出并重新打开软件。",
            profile.description()),"解除绑定").await?;
        None
    } else {
        let profile = Profile::prompt(&window).await?;
        let service = profile.client()?;
        native::confirm_action(&window,"信任本机认证服务",format!(
            "{}\n\n请核对这是你部署的服务。以后受管主机的登录凭据将交给该账号托管。验证成功后保存绑定，个人主机和模型密钥不受影响。", profile.description()),
            "核对并绑定").await?;
        packaged(&window)?;
        let probe = tokio::time::timeout(
            Duration::from_secs(6),
            service.call(OwnerRequest::List, &[]),
        )
        .await
        .map_err(|_| "owner_unavailable")?
        .map_err(|_| "owner_unavailable")?;
        match probe {
            OwnerReply::Hosts { .. } => (),
            OwnerReply::Error { code } if code == "credential_locked" => {
                return Err("credential_locked");
            }
            _ => return Err("owner_unavailable"),
        }
        Some(profile)
    };
    packaged(&window)?;
    let base = window.path().app_local_data_dir().map_err(|_| IO)?;
    window.state::<Binding>().update(&base, old, new)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_persists_without_rerouting_open_windows_or_overwriting_concurrent_changes() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("app");
        let session = Binding::default();
        let stale = Binding::default();
        assert!(session.current(&base).unwrap().is_none());
        assert!(stale.current(&base).unwrap().is_none());
        #[cfg(unix)]
        let profile = Profile {
            service: if rustix::process::geteuid().as_raw() == 12001 {
                12002
            } else {
                12001
            },
        };
        #[cfg(windows)]
        let profile = Profile {
            service: "S-1-5-21-1-2-3-12001".into(),
            assistant: "S-1-5-21-1-2-3-12002".into(),
        };
        session.update(&base, None, Some(profile.clone())).unwrap();
        assert_eq!(
            stale.update(&base, None, Some(profile.clone())),
            Err(CHANGED)
        );
        let reopened = Binding::default();
        assert!(reopened.current(&base).unwrap().as_ref() == Some(&profile));
        assert_eq!(
            session.update(&base, Some(profile.clone()), Some(profile.clone())),
            Err(CHANGED)
        );
        session.update(&base, Some(profile), None).unwrap();
        assert!(matches!(session.current(&base), Err(CHANGED)));
        assert!(Binding::default().current(&base).unwrap().is_none());
    }
}
