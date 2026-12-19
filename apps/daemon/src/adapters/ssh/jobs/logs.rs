//! Fixed diagnostic file only. Read a snapshot, never follow a growing log or run a shell.
use super::{Connection, Failed, Outcome, diagnostic, download};
use std::io::SeekFrom;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use zeroize::Zeroizing;
use zterminal_protocol::tasks::Output;

const WINDOW: u64 = 32 * 1024;
const BUDGET: usize = 8192;

pub(super) async fn run(connection: &Connection, source: &str, max: u16) -> Outcome {
    let (_sftp, mut file, size) = download::open_source(connection, source).await?;
    let offset = size.saturating_sub(WINDOW);
    let mut bytes = Zeroizing::new(vec![0; (size - offset) as usize]);
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|_| Failed("log_unavailable"))?;
    file.read_exact(&mut bytes)
        .await
        .map_err(|_| Failed("log_changed"))?;
    snapshot(&bytes, offset != 0, max)
}

fn snapshot(bytes: &[u8], clipped: bool, max: u16) -> Outcome {
    // Only complete records. Neither a split UTF-8 character nor the first part
    // of a sensitive record may be passed through the line filter on its own.
    let start = if clipped {
        bytes
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |i| i + 1)
    } else {
        0
    };
    let end = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
    let text =
        std::str::from_utf8(&bytes[start.min(end)..end]).map_err(|_| Failed("unsafe_log"))?;
    if bytes.contains(&0) || text.contains("-----BEGIN") || text.contains("-----END") {
        return Err(Failed("unsafe_log"));
    }
    let mut truncated = clipped || end < bytes.len();
    let mut lines = Vec::new();
    let mut remaining = BUDGET;
    for raw in text.lines().rev() {
        if lines.len() >= max as usize {
            truncated = true;
            break;
        }
        let line = filter(raw);
        let Some(left) = remaining.checked_sub(line.len() + 1) else {
            truncated = true;
            break;
        };
        remaining = left;
        lines.push(line);
    }
    lines.reverse();
    Ok(Output::Logs { lines, truncated })
}

// Defense in depth. Only pre-sanitized diagnostic streams may be approved.
fn filter(raw: &str) -> String {
    let lower = Zeroizing::new(raw.to_ascii_lowercase());
    if raw.len() > 1024 || raw.chars().any(|c| {
        (c.is_control() && c != '\t')
            || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200b}'..='\u{200f}')
    })
        || [
            "authorization",
            "cookie",
            "session",
            "api key",
            "apikey",
            "credential",
            "passwd",
            "pwd=",
            "sk-",
            "ssh-",
            "x-auth",
            "signature=",
        ]
        .iter()
        .any(|s| lower.contains(s))
        || raw
            .split(|c: char| !c.is_ascii_alphanumeric() && !"+/_-=".contains(c))
            .any(|s| s.len() >= 32)
    {
        return "[redacted]".into();
    }
    diagnostic(raw.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skips_partial_edges_and_redacts_whole_records() {
        let Ok(Output::Logs { lines, truncated }) = snapshot(
            b"\x80cut\nold\nready\r\nPASSWORD=hide\n\x1b[31mall\nCookie: abc\npartial",
            true,
            4,
        ) else {
            panic!()
        };
        assert!(truncated);
        assert_eq!(lines, ["ready", "[redacted]", "[redacted]", "[redacted]"]);
        assert_eq!(filter(&"A".repeat(64)), "[redacted]");
        assert_eq!(filter("你好"), "你好");
        assert_eq!(filter("unknown\u{202e}text"), "[redacted]");
    }
    #[test]
    fn refuses_binary_and_key_blocks_and_limits_total_utf8_bytes() {
        for data in [
            b"\xff\n".as_slice(),
            b"\0\n",
            b"-----BEGIN TEST-----\nvalue\n",
            b"value\n-----END TEST-----\n",
        ] {
            assert!(matches!(
                snapshot(data, false, 5),
                Err(Failed("unsafe_log"))
            ));
        }
        let msg = format!("{}\n", "状态 ".repeat(100)).repeat(30);
        let Ok(Output::Logs { lines, truncated }) = snapshot(msg.as_bytes(), false, 100) else {
            panic!()
        };
        assert!(truncated && !lines.is_empty() && lines.join("\n").len() < BUDGET);
    }
}
