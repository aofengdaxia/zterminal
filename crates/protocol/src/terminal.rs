//! Private terminal stream. One open per connection, with no attach, replay or exec operation.
use serde::{Deserialize, Serialize};

pub const CHUNK: usize = 8192;

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
}
impl Size {
    pub fn valid(self) -> bool {
        (2..=1000).contains(&self.cols) && (1..=500).contains(&self.rows)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub host_id: String,
    pub revision: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Open {
    pub target: Target,
    pub size: Size,
    /// Omit for the original login shell. Only fixed-size tag bytes are accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bash: Option<[u8; 16]>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Input {
    Data { bytes: Vec<u8> },
    Resize { size: Size },
}
impl Input {
    pub fn valid(&self) -> bool {
        match self {
            Self::Data { bytes } => (1..=CHUNK).contains(&bytes.len()),
            Self::Resize { size } => size.valid(),
        }
    }
}

/// Desktop-only startup progress. The Linux owner stream still starts with
/// Ready or Error. No phase authorizes terminal input.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectStage {
    CheckingHost,
    Confirming,
    Connecting,
    Authenticating,
    StartingShell,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Event {
    Connecting { stage: ConnectStage },
    Ready,
    Data { bytes: Vec<u8> },
    Exit { code: Option<u32> },
    Error { code: String },
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn startup_only_reports_a_known_phase_and_never_requests_input() {
        let phase = Event::Connecting {
            stage: ConnectStage::CheckingHost,
        };
        assert_eq!(
            serde_json::to_value(phase).unwrap(),
            serde_json::json!({"kind":"connecting","stage":"checking_host"})
        );
        for invalid in [
            serde_json::json!({"kind":"connecting","stage":"ready"}),
            serde_json::json!({"kind":"connecting","stage":"confirming","text":"untrusted"}),
        ] {
            assert!(serde_json::from_value::<Event>(invalid).is_err());
        }
    }

    #[test]
    fn shell_launch_accepts_only_an_optional_fixed_tag() {
        let raw = r#"{"target":{"host_id":"h","revision":"r"},"size":{"cols":80,"rows":24}}"#;
        let mut open: Open = serde_json::from_str(raw).unwrap();
        assert!(open.bash.is_none());
        assert_eq!(serde_json::to_string(&open).unwrap(), raw);
        open.bash = Some([1; 16]);
        let mut value = serde_json::to_value(open).unwrap();
        assert_eq!(
            serde_json::from_value::<Open>(value.clone()).unwrap().bash,
            Some([1; 16])
        );
        for invalid in [serde_json::json!([1, 2]), serde_json::json!("command")] {
            value["bash"] = invalid;
            assert!(serde_json::from_value::<Open>(value.clone()).is_err());
        }
    }

    #[test]
    fn reject_arbitrary_commands_login_fields_and_out_of_range_frames() {
        assert!(serde_json::from_str::<Open>(r#"{"target":{"host_id":"h","revision":"r","address":"other"},"size":{"cols":80,"rows":24}}"#).is_err());
        assert!(serde_json::from_str::<Input>(r#"{"op":"exec","command":"id"}"#).is_err());
        assert!(
            !Input::Data {
                bytes: vec![0; CHUNK + 1]
            }
            .valid()
        );
        assert!(
            !Input::Resize {
                size: Size { cols: 0, rows: 24 }
            }
            .valid()
        );
        assert!(
            Input::Data {
                bytes: vec![0, 3, 27, 255]
            }
            .valid()
        );
    }
}
