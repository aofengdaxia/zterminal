//! Private, one-request pipe between the bundled MCP adapter and the native
//! desktop executable. Never accepted on a public, managed or paired channel.
use serde::{Deserialize, Serialize};

pub const CLIENT_ENV: &str = "ZTERMINAL_DESKTOP_CLIENT";
pub const WORKER: &str = "--zterminal-personal-request";
pub const VERSION: u8 = 1;
pub const MAX_INPUT: u64 = 64 * 1024;
pub const MAX_OUTPUT: u64 = 256 * 1024;
pub const MAX_COMMAND: usize = 8192;

/// Personal registration and host discovery are local checks. None of these
/// states attests to a network connection or a successful SSH login.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Readiness {
    Available,
    NoHosts,
    VerifyHost,
    LegacyScope,
    ClientDisabled,
    RegistrationMissing,
    ProfileConflict,
    ProfileUnavailable,
    HelperUnavailable,
    StorageBusy,
    StorageUnavailable,
}

impl Readiness {
    pub fn enabled(self) -> bool {
        matches!(
            self,
            Self::Available | Self::NoHosts | Self::VerifyHost | Self::LegacyScope
        )
    }

    pub fn guidance(self) -> &'static str {
        match self {
            Self::Available => {
                "MCP 已就绪。先用 zterminal_list_hosts 选择主机。尚未尝试 SSH 登录，可用 zterminal_connect 验证或直接执行 zterminal_check 巡检。"
            }
            Self::NoHosts => {
                "MCP 已就绪，尚未添加个人主机。请在「＋ → 远程主机」保存并连接一次，然后重新列出主机。"
            }
            Self::VerifyHost => {
                "MCP 已就绪，暂无通过身份校验的主机。请在 zterminal 连接主机并核对 SSH 指纹，然后重新列出主机。"
            }
            Self::LegacyScope => {
                "MCP 已就绪，旧版授权范围内没有可用主机。请在「设置 → MCP 接入」核对原授权和升级范围。"
            }
            Self::ClientDisabled => {
                "个人接入尚未启用或已停用。请在「设置 → MCP 接入」核对客户端，授权后重载 IDE 的 MCP。"
            }
            Self::RegistrationMissing => {
                "未找到当前账号的个人登记。请在「设置 → MCP 接入」登记此客户端，确认使用相同的系统账号和 IDE 配置后重载。"
            }
            Self::ProfileConflict => {
                "当前 IDE 配置与此应用的登记不一致。请核对是否停用、移动了应用或使用了另一份同名配置。"
            }
            Self::ProfileUnavailable => {
                "无法核对 IDE 配置。请在「设置 → MCP 接入」重新检测，检查配置格式和所属账号。"
            }
            Self::HelperUnavailable => {
                "未能验证内置组件。请从完整安装的 zterminal 打开「设置 → MCP 接入」重新检测。"
            }
            Self::StorageBusy => "本机主机配置正忙。请稍后重新检查状态。",
            Self::StorageUnavailable => {
                "无法读取个人接入数据。请检查 zterminal 与 IDE 是否使用相同的系统账号和数据目录。"
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub version: u8,
    pub client: String,
    pub operation: Operation,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Status {},
    List {},
    Connect {
        host_id: String,
    },
    Check {
        host_id: String,
        check: String,
    },
    Exec {
        host_id: String,
        command: String,
    },
    Upload {
        host_id: String,
        file: String,
        directory: String,
    },
    Download {
        host_id: String,
        path: String,
    },
}

impl Operation {
    pub fn target(&self) -> Option<&str> {
        match self {
            Self::Status {} | Self::List {} => None,
            Self::Connect { host_id }
            | Self::Check { host_id, .. }
            | Self::Exec { host_id, .. }
            | Self::Upload { host_id, .. }
            | Self::Download { host_id, .. } => Some(host_id),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn personal_requests_cannot_supply_connection_or_identity_overrides() {
        let request =
            json!({"client":"codex","version":1,"operation":{"op":"connect","host_id":"demo"}});
        assert!(from_value::<Request>(request.clone()).is_ok());
        for field in [
            "uid", "sid", "home", "username", "address", "key", "password", "pin", "command",
            "revision",
        ] {
            let mut attack = request.clone();
            attack["operation"][field] = json!("override");
            assert!(from_value::<Request>(attack).is_err());
            let mut attack = request.clone();
            attack[field] = json!("override");
            assert!(from_value::<Request>(attack).is_err());
        }
    }
}
