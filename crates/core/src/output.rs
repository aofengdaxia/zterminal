//! Bounded, sanitized command output. Cursors are per task, across both streams.
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use zterminal_protocol::tasks::{Line, OutputPage, Stream, Task};

const MAX_BYTES: usize = 16 * 1024;
const MAX_LINES: usize = 128;

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct Transcript {
    end: u64,
    bytes: usize,
    lines: VecDeque<Line>,
}

impl Transcript {
    pub fn push(&mut self, stream: Stream, text: String) {
        if text.is_empty() {
            return;
        }
        self.end += 1;
        self.bytes += text.len();
        self.lines.push_back(Line {
            sequence: self.end,
            stream,
            text,
        });
        while self.lines.len() > MAX_LINES || self.bytes > MAX_BYTES {
            self.bytes -= self
                .lines
                .pop_front()
                .expect("buffer exceeds capacity")
                .text
                .len();
        }
    }

    pub fn page(&self, task: &Task, after: u64) -> OutputPage {
        let start = self
            .lines
            .front()
            .map_or(self.end, |line| line.sequence - 1);
        let lost = after < start || after > self.end;
        let mut next = after.clamp(start, self.end);
        let mut lines = Vec::new();
        let mut bytes = 0;
        for line in self
            .lines
            .iter()
            .filter(|line| line.sequence > after.min(self.end))
        {
            if !lines.is_empty() && (bytes + line.text.len() > 8192 || lines.len() >= 32) {
                break;
            }
            bytes += line.text.len();
            next = line.sequence;
            lines.push(line.clone());
        }
        OutputPage {
            task_id: task.id.clone(),
            state: task.state,
            lines,
            next,
            lost,
            has_more: next < self.end,
            exit_code: task.exit_code(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zterminal_protocol::{Action, tasks::State};
    #[test]
    fn cursors_preserve_order_and_report_eviction() {
        let mut t = Transcript::default();
        let task = Task {
            id: "test".into(),
            request_id: "r".into(),
            host_id: "h".into(),
            scope: "s".into(),
            action: Action::RunCheck,
            created_at: 1,
            state: State::Running,
            progress: None,
            elapsed_ms: None,
            result: None,
            error: None,
        };
        for _ in 0..150 {
            t.push(Stream::Stdout, "ok\n".into())
        }
        let first = t.page(&task, 0);
        assert!(first.lost && first.has_more);
        assert_eq!(first.lines[0].sequence, 23);
        let second = t.page(&task, first.next);
        assert_eq!(second.lines[0].sequence, first.next + 1);
        assert!(!second.lost);
        t.push(Stream::Stderr, "x".repeat(8192));
        t.push(Stream::Stdout, "y".repeat(8192));
        assert!(t.page(&task, second.next).lost);
        assert_eq!(t.page(&task, 151).next, 152);
        assert!(t.page(&task, 152).lines.is_empty());
    }
}
