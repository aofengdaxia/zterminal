//! SSH packets are not lines. Never publish a prefix before filtering its
//! entire logical line, including a marker split across packets.
use super::{Stream, Transcript, append, diagnostic};
use tokio::sync::watch;
use zeroize::{Zeroize, Zeroizing};

const MAX_LINE: usize = 8192;

pub(super) struct Capture {
    stream: Stream,
    live: watch::Sender<Transcript>,
    pending: Zeroizing<Vec<u8>>,
    summary: Vec<u8>,
    overflow: bool,
    truncated: bool,
    private_block: bool,
}

impl Capture {
    pub fn new(stream: Stream, live: watch::Sender<Transcript>) -> Self {
        Self {
            stream,
            live,
            pending: Zeroizing::new(Vec::new()),
            summary: Vec::new(),
            overflow: false,
            truncated: false,
            private_block: false,
        }
    }

    pub fn receive(&mut self, data: &[u8]) {
        for part in data.split_inclusive(|b| *b == b'\n') {
            if self.pending.len() + part.len() > MAX_LINE {
                self.overflow = true;
                self.truncated = true;
            }
            if !self.overflow {
                self.pending.extend_from_slice(part);
            }
            if part.ends_with(b"\n") {
                self.flush();
            }
        }
    }

    fn flush(&mut self) {
        let lower = Zeroizing::new(String::from_utf8_lossy(&self.pending).to_ascii_lowercase());
        if lower.contains("-----begin ") {
            self.private_block = true;
        }
        let mut text = if self.overflow || self.private_block || self.pending.contains(&0x1b) {
            "[redacted]".into()
        } else {
            diagnostic(&self.pending)
        };
        if lower.contains("-----end ") {
            self.private_block = false;
        }
        if text.len() > MAX_LINE {
            text = "[redacted]".into();
            self.truncated = true;
        }
        self.truncated |= append(&mut self.summary, text.as_bytes());
        if text == "[redacted]" {
            text.push('\n');
        }
        self.live
            .send_modify(|log| log.push(self.stream.clone(), text));
        self.pending.zeroize();
        self.overflow = false;
    }

    pub fn finish(mut self) -> (String, bool) {
        if self.overflow || !self.pending.is_empty() {
            self.flush();
        }
        (
            String::from_utf8_lossy(&self.summary).into_owned(),
            self.truncated,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fragments_are_joined_before_redaction_and_overflow_is_discarded() {
        let (tx, _) = watch::channel(Transcript::default());
        let mut capture = Capture::new(Stream::Stderr, tx);
        capture.receive(b"pass");
        assert!(capture.summary.is_empty());
        capture.receive(
            b"word=example\n-----BEGIN TEST BLOCK-----\nfixture\n-----END TEST BLOCK-----\n",
        );
        capture.receive(&[b'z'; MAX_LINE + 1]);
        capture.receive(b"never exposed\nready\n");
        let (text, truncated) = capture.finish();
        assert!(truncated);
        assert_eq!(text, format!("{}ready\n", "[redacted]".repeat(5)));
    }
}
