//! Convert the shell's private directory OSC into a per-session index before
//! PTY output reaches the webview. A marker is a hint, never file access.
use std::{collections::VecDeque, path::PathBuf};

const LIMIT: usize = 4096;
const KEEP: usize = 256;
pub(super) struct Directories {
    prefix: Vec<u8>,
    pending: Vec<u8>,
    entries: VecDeque<String>,
    index: u64,
    current: Option<u64>,
}

impl Directories {
    pub(super) fn new(tag: &str) -> Self {
        Self {
            prefix: format!("\x1b]634;{tag};").into_bytes(),
            pending: Vec::new(),
            entries: VecDeque::new(),
            index: 0,
            current: None,
        }
    }

    fn remember(&mut self, bytes: &[u8]) -> u64 {
        let Ok(dir) = std::str::from_utf8(bytes) else {
            return 0;
        };
        let absolute = dir.starts_with('/')
            || cfg!(windows)
                && matches!(dir.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', b'\\', ..]);
        if !absolute || dir.len() > LIMIT || dir.chars().any(char::is_control) {
            return 0;
        }
        if self.entries.back().is_none_or(|last| last != dir) {
            if self.entries.len() == KEEP {
                self.entries.pop_front();
            }
            self.entries.push_back(dir.to_owned());
            self.index += 1;
        }
        self.index
    }

    pub(super) fn latest(&self) -> Option<(u64, &str)> {
        Some((self.current?, self.entries.back()?))
    }

    pub(super) fn resolve(&self, index: u64, name: &str) -> Option<PathBuf> {
        if name.contains('\\') || name.split('/').any(|part| matches!(part, "" | "." | "..")) {
            return None;
        }
        let offset = usize::try_from(self.index.checked_sub(index)?).ok()?;
        let start = self.entries.len().checked_sub(offset + 1)?;
        Some(PathBuf::from(format!(
            "{}/{}",
            self.entries.get(start)?.trim_end_matches('/'),
            name
        )))
    }

    pub(super) fn filter(&mut self, bytes: &mut Vec<u8>) {
        if self.pending.is_empty() && !bytes.contains(&0x1b) {
            return;
        }
        let mut input = std::mem::take(&mut self.pending);
        input.append(bytes);
        let mut rest = &input[..];
        while let Some(start) = rest.iter().position(|b| *b == 0x1b) {
            bytes.extend_from_slice(&rest[..start]);
            rest = &rest[start..];
            if let Some(data) = rest.strip_prefix(self.prefix.as_slice()) {
                // The prefix, UTF-8 code points and BEL can fall in different reads.
                let end = data.iter().position(|b| matches!(b, 7 | 0x1b));
                if end.is_none() && data.len() <= LIMIT {
                    self.pending.extend_from_slice(rest);
                    return;
                }
                let n = end.unwrap_or(data.len());
                let valid = data.get(n) == Some(&7);
                let key = if valid { self.remember(&data[..n]) } else { 0 };
                self.current = (key != 0).then_some(key);
                bytes.extend_from_slice(&self.prefix);
                bytes.extend_from_slice(key.to_string().as_bytes());
                bytes.push(7);
                rest = &data[n + usize::from(valid)..];
            } else if self.prefix.starts_with(rest) {
                self.pending.extend_from_slice(rest);
                return;
            } else {
                bytes.push(0x1b);
                rest = &rest[1..];
            }
        }
        bytes.extend_from_slice(rest);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_ansi_and_resolves_the_original_directory_across_frame_boundaries() {
        let text = "\x1b[1m\x1b]634;tag;/srv/旧 目录\x07ls\r\nx.md\r\n\x1b]634;tag;/new\x07$ ";
        for cut in 0..=text.len() {
            let mut dirs = Directories::new("tag");
            let (a, b) = text.as_bytes().split_at(cut);
            let mut out = Vec::new();
            for mut part in [a.to_vec(), b.to_vec()] {
                dirs.filter(&mut part);
                out.extend(part);
            }
            assert_eq!(
                out,
                b"\x1b[1m\x1b]634;tag;1\x07ls\r\nx.md\r\n\x1b]634;tag;2\x07$ "
            );
            assert_eq!(dirs.resolve(1, "x.md"), Some("/srv/旧 目录/x.md".into()));
            assert_eq!(dirs.latest(), Some((2, "/new")));
            assert_eq!(dirs.resolve(2, "sub/x.md"), Some("/new/sub/x.md".into()));
            for path in ["", "/x.md", "../x.md", "x/../x.md", "./x.md", "x//x.md"] {
                assert!(dirs.resolve(1, path).is_none());
            }
            assert!(dirs.resolve(0, "x.md").is_none());
            assert!(dirs.resolve(3, "x.md").is_none());
        }
    }

    #[test]
    fn stale_or_invalid_directories_never_point_into_a_new_directory() {
        let mut dirs = Directories::new("abc");
        for n in 1..=KEEP + 1 {
            let mut data = format!("\x1b]634;abc;/{n}\x07").into_bytes();
            dirs.filter(&mut data);
            assert_eq!(data, format!("\x1b]634;abc;{n}\x07").as_bytes());
        }
        assert!(dirs.resolve(1, "a.md").is_none());
        let mut invalid = b"\x1b]634;abc;\x07\x1b]634;abc;/\xff\x07".to_vec();
        dirs.filter(&mut invalid);
        assert_eq!(dirs.latest(), None);
        assert_eq!(invalid, b"\x1b]634;abc;0\x07\x1b]634;abc;0\x07");
    }
}
