//! Optional, single-run owner decisions. A request contains only references
//! to pre-approved rules. It never starts a job or widens a permission.
use super::{Event, Ledger, valid_id};
use zterminal_protocol::runbook::{Book, Plan, Review, ReviewState};

type Result<T> = std::result::Result<T, &'static str>;
const REVIEW_SECONDS: u64 = 900;
// Keep even 32-step plans with maximal identifiers inside one 64 KiB owner frame.
const MAX_OPEN: usize = 12;
const MAX_PER_CALLER: usize = 6;
const MAX_HISTORY: usize = 48;

impl Ledger {
    pub(super) fn review_state(
        &self,
        uid: u32,
        book: &Book,
        plan_id: &str,
        until: &mut u64,
        now: u64,
    ) -> Result<ReviewState> {
        let Some(row) = self
            .reviews
            .iter()
            .find(|r| r.uid == uid && r.book.run_id == book.run_id)
        else {
            return Ok(ReviewState::Required);
        };
        if row.plan_id != plan_id || row.book != *book {
            return Err("request_conflict");
        }
        *until = (*until).min(row.expires_at);
        Ok(if row.expires_at <= now {
            ReviewState::Expired
        } else {
            row.state
        })
    }

    pub fn request_review(
        &mut self,
        uid: u32,
        book: &Book,
        expected: &str,
        id: String,
        now: u64,
    ) -> Result<Plan> {
        let plan = self.preview(uid, book, now)?;
        if plan.plan_id != expected {
            return Err("plan_changed");
        }
        let state = plan.review.ok_or("review_not_required")?;
        if state != ReviewState::Required {
            // A lost response can be recovered. Never extend or replace a decision.
            return Ok(plan);
        }
        if !valid_id(&id) || self.reviews.iter().any(|r| r.id == id) || plan.next != Some(1) {
            return Err("invalid_request");
        }
        self.expire_reviews(now);
        let pending = || {
            self.reviews
                .iter()
                .filter(|r| r.state == ReviewState::Pending)
        };
        if pending().count() >= MAX_OPEN
            || pending().filter(|r| r.uid == uid).count() >= MAX_PER_CALLER
        {
            return Err("review_queue_full");
        }
        if self.reviews.len() >= MAX_HISTORY {
            let pos = self
                .reviews
                .iter()
                .position(|r| matches!(r.state, ReviewState::Expired | ReviewState::Rejected))
                .ok_or("review_queue_full")?;
            self.reviews.remove(pos);
        }
        let row = Review {
            id,
            uid,
            book: book.clone(),
            plan_id: plan.plan_id,
            expires_at: plan.expires_at.min(now.saturating_add(REVIEW_SECONDS)),
            state: ReviewState::Pending,
        };
        self.audit.review(now, Event::ReviewRequested, &row);
        self.reviews.push(row);
        self.preview(uid, book, now)
    }

    /// Called only by the authenticated owner service. A revoked/replaced
    /// grant changes the plan digest and invalidates any earlier decision.
    pub fn pending_reviews(&self, now: u64) -> Vec<Review> {
        self.reviews
            .iter()
            .filter(|r| {
                r.state == ReviewState::Pending
                    && r.expires_at > now
                    && self
                        .preview(r.uid, &r.book, now)
                        .is_ok_and(|p| p.plan_id == r.plan_id && p.next == Some(1))
            })
            .cloned()
            .collect()
    }

    pub fn decide_review(
        &mut self,
        id: &str,
        plan_id: &str,
        approve: bool,
        now: u64,
    ) -> Result<()> {
        let pos = self
            .reviews
            .iter()
            .position(|r| {
                r.id == id
                    && r.plan_id == plan_id
                    && r.state == ReviewState::Pending
                    && r.expires_at > now
            })
            .ok_or("review_unavailable")?;
        let row = &self.reviews[pos];
        let plan = self.preview(row.uid, &row.book, now)?;
        if plan.plan_id != plan_id
            || plan.next != Some(1)
            || plan.review != Some(ReviewState::Pending)
        {
            return Err("plan_changed");
        }
        let row = &mut self.reviews[pos];
        row.state = if approve {
            ReviewState::Approved
        } else {
            ReviewState::Rejected
        };
        self.audit.review(
            now,
            if approve {
                Event::ReviewApproved
            } else {
                Event::ReviewRejected
            },
            row,
        );
        Ok(())
    }

    pub(super) fn check_resumed_review(&self, uid: u32, task: &str, now: u64) -> Result<()> {
        let record = self
            .records
            .iter()
            .find(|r| r.uid == uid && r.task.id == task)
            .ok_or("access_denied")?;
        if let Some(review_id) = &record.review_id {
            let row = self
                .reviews
                .iter()
                .find(|r| {
                    r.uid == uid
                        && r.id == *review_id
                        && r.state == ReviewState::Approved
                        && r.expires_at > now
                        && record.plan_id.as_ref() == Some(&r.plan_id)
                })
                .ok_or("review_expired")?;
            self.preview(uid, &row.book, now)?
                .review
                .ok_or("review_expired")?
                .permitted()?;
        }
        Ok(())
    }

    pub(super) fn expire_reviews(&mut self, now: u64) -> bool {
        let mut changed = false;
        for row in &mut self.reviews {
            if row.expires_at <= now
                && matches!(row.state, ReviewState::Pending | ReviewState::Approved)
            {
                if row.state == ReviewState::Pending {
                    self.audit.review(now, Event::ReviewExpired, row);
                }
                row.state = ReviewState::Expired;
                changed = true;
            }
        }
        let len = self.reviews.len();
        self.reviews
            .retain(|row| row.expires_at.saturating_add(3600) > now);
        changed || len != self.reviews.len()
    }
}
