//! A bounded journal inside the authenticated catalog. No client text,
//! executable, path, request key, output, or credential enters an event.
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use zterminal_protocol::{
    audit::{Entry, Event, Page, Query},
    tasks::{Grant, Output, Task},
};

const RETENTION: u64 = 30 * 86400;
const LIMIT: usize = 1024;

#[derive(Default, Serialize, Deserialize)]
pub struct Journal {
    sequence: u64,
    entries: VecDeque<Entry>,
    // Entries displaced during the current transaction must be archived before
    // the new catalog is committed. This buffer never enters the snapshot.
    #[serde(skip)]
    displaced: Vec<Entry>,
}

impl Journal {
    fn push(&mut self, now: u64, event: Event, uid: u32) -> &mut Entry {
        self.prune(now);
        if self.entries.len() >= LIMIT
            && let Some(old) = self.entries.pop_front()
        {
            self.displaced.push(old);
        }
        self.sequence += 1;
        self.entries.push_back(Entry {
            sequence: self.sequence,
            timestamp: now,
            event,
            uid,
            host_id: None,
            grant_id: None,
            task_id: None,
            review_id: None,
            action: None,
            state: None,
            exit_code: None,
            bytes: None,
            elapsed_ms: None,
            reason: None,
        });
        self.entries
            .back_mut()
            .expect("just inserted an audit event")
    }

    pub fn prune(&mut self, now: u64) -> bool {
        let count = self.entries.len();
        self.entries.retain(|e| {
            if now.saturating_sub(e.timestamp) < RETENTION {
                return true;
            }
            self.displaced.push(e.clone());
            false
        });
        count != self.entries.len()
    }

    pub fn denied(&mut self, now: u64, uid: u32, reason: &'static str) {
        self.push(now, Event::Denied, uid).reason = Some(reason.into());
    }

    pub fn grant(&mut self, now: u64, event: Event, g: &Grant) {
        let entry = self.push(now, event, g.uid);
        entry.host_id = Some(g.host_id.clone());
        entry.grant_id = Some(g.id.clone());
        entry.action = Some(g.rule.action());
    }
    pub fn review(&mut self, now: u64, event: Event, review: &zterminal_protocol::runbook::Review) {
        let e = self.push(now, event, review.uid);
        e.host_id = Some(review.book.host_id.clone());
        e.review_id = Some(review.id.clone());
    }

    pub fn task(&mut self, now: u64, event: Event, uid: u32, grant_id: &str, task: &Task) {
        let entry = self.push(now, event, uid);
        entry.task_id = Some(task.id.clone());
        entry.host_id = Some(task.host_id.clone());
        entry.grant_id = Some(grant_id.into());
        entry.action = Some(task.action);
        entry.state = Some(task.state);
        entry.elapsed_ms = task.elapsed_ms;
        entry.reason = task.error.clone();
        entry.bytes = task.progress.map(|p| p.transferred_bytes);
        if let Some(Output::Check { exit_code, .. }) = &task.result {
            entry.exit_code = Some(*exit_code);
        }
    }

    pub fn for_archive(&self, through: u64, force: bool) -> Vec<Entry> {
        if !force
            && self.sequence.saturating_sub(through) < 256
            && !self.displaced.iter().any(|e| e.sequence > through)
        {
            return Vec::new();
        }
        let mut pending: Vec<_> = self
            .displaced
            .iter()
            .chain(&self.entries)
            .filter(|e| e.sequence > through)
            .cloned()
            .collect();
        pending.sort_by_key(|e| e.sequence);
        pending
    }

    pub fn page(&self, query: &Query, now: u64) -> Page {
        Self::select(
            self.entries
                .iter()
                .filter(|e| now.saturating_sub(e.timestamp) < RETENTION),
            query,
            self.sequence,
        )
    }

    pub fn select<'a>(
        mut entries: impl DoubleEndedIterator<Item = &'a Entry> + Clone,
        query: &Query,
        through: u64,
    ) -> Page {
        let oldest = entries.clone().next().map(|e| e.sequence);
        let mut backwards = entries.clone().rev();
        let ordered: &mut dyn Iterator<Item = &Entry> = if query.before.is_some() {
            &mut backwards
        } else {
            &mut entries
        };
        let mut found = ordered.filter(|e| {
            e.sequence > query.after
                && query.before.is_none_or(|before| e.sequence < before)
                && query.uid.is_none_or(|v| v == e.uid)
                && query
                    .host_id
                    .as_ref()
                    .is_none_or(|v| e.host_id.as_ref() == Some(v))
                && query
                    .task_id
                    .as_ref()
                    .is_none_or(|v| e.task_id.as_ref() == Some(v))
        });
        let entries: Vec<_> = found
            .by_ref()
            .take(query.limit.unwrap_or(50).clamp(1, 100))
            .cloned()
            .collect();
        let has_more = found.next().is_some();
        let next = if has_more || query.before.is_some() {
            entries.last().map_or(0, |e| e.sequence)
        } else {
            through.max(query.after)
        };
        Page {
            entries,
            next,
            has_more,
            oldest,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filtered_pages_have_no_gaps_and_retention_preserves_sequence() {
        let mut journal = Journal::default();
        for i in 0..LIMIT + 4 {
            journal.denied(10, (i % 2) as u32, "access_denied");
        }
        let mut q = Query {
            uid: Some(1),
            limit: Some(1),
            ..Default::default()
        };
        let first = journal.page(&q, 11);
        assert_eq!(first.oldest, Some(5));
        assert_eq!(first.next, 6);
        assert!(first.has_more);
        q.after = first.next;
        assert_eq!(journal.page(&q, 11).entries[0].sequence, 8);
        q.before = Some(11);
        let backwards = journal.page(&q, 11);
        assert!(backwards.has_more);
        assert_eq!(backwards.next, 10);
        q.before = Some(backwards.next);
        assert_eq!(journal.page(&q, 11).entries[0].sequence, 8);
        q.before = None;
        assert!(journal.page(&q, 10 + RETENTION).entries.is_empty());
        journal.denied(10 + RETENTION, 1, "access_denied");
        assert_eq!(
            journal.page(&q, 10 + RETENTION).entries[0].sequence,
            LIMIT as u64 + 5
        );
    }
}
