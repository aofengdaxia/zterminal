//! Manual policy. Only validated operation references can create a step.
//! A plan is a preview for human review, never execution authority.
use crate::history;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
type Result<T> = std::result::Result<T, &'static str>;
const MAX_STEPS: usize = 32;
pub const MAX_EDITIONS: usize = 200;
const BAD: &str = "invalid_manual";
const STALE: &str = "manual_changed";
const UNAVAILABLE: &str = "manual_target";
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub key: String,
    pub session: String,
    pub time: u64,
    pub kind: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub bytes: Option<u64>,
    pub sha256: Option<String>,
}

// Neither gaps, redacted placeholders, shell control commands nor a previous
// playback can turn into steps. Only immutable reference IDs come back on save.
pub fn reusable(cmd: &str) -> bool {
    !cmd.is_empty()
        && cmd == cmd.trim()
        && !cmd.contains("  ")
        && !cmd.contains('…')
        && !matches!(
            cmd,
            "exit" | "reset" | "clear" | "history" | "true" | "false" | "top"
        )
        && !cmd.starts_with("less ")
        && cmd != "less"
        && history::plain(cmd)
        && history::project(cmd) == cmd
        && !sensitive(cmd)
        && cmd
            .split(' ')
            .all(|w| !w.split('/').any(|part| part == ".."))
}

pub fn sensitive(s: &str) -> bool {
    let s = s.to_lowercase();
    [
        "/shadow",
        "/gshadow",
        "password",
        "passphrase",
        "pwd=",
        "access_key",
        "accesskey",
        "私密",
        "passwd",
        "secret",
        "token",
        "credential",
        "api_key",
        "apikey",
        "api-key",
        "authorization",
        ".env",
        ".ssh",
        ".aws",
        ".pem",
        "id_rsa",
        "id_ed25519",
        "private key",
        "cookie",
        "bearer",
        "sk-",
        "ghp_",
        "密码",
        "私钥",
        "口令",
        "密钥",
        "令牌",
        "验证码",
        "凭据",
        "://",
    ]
    .iter()
    .any(|v| s.contains(v))
        || s.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|s| s.len() > 32)
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub id: String,
    version: u32,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pick {
    key: String,
    purpose: String,
    verify: String,
    #[serde(default)]
    on_failure: String,
    parameter: Option<usize>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    source: Record,
    edit: Pick,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub parent: Option<Selection>,
    title: String,
    description: String,
    requirements: String,
    steps: Vec<Pick>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edition {
    pub id: String,
    version: u32,
    time: u64,
    host: Option<String>,
    scope: String,
    title: String,
    description: String,
    requirements: String,
    steps: Vec<Step>,
}

fn annotation(s: &str, max: usize) -> bool {
    s.chars().count() <= max && !sensitive(s) && s.chars().all(|c| {
        !c.is_control()
            && !matches!(c,'\u{200b}'..='\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
    })
}

// A parameter replaces exactly one existing absolute path or unsigned count.
// Reject options, traversals and syntax even when a UI validation is skipped.
fn valid_value(original: &str, value: &str) -> bool {
    if original.starts_with('/') {
        value.starts_with('/')
            && value.len() <= 240
            && history::plain(value)
            && !sensitive(value)
            && !value.contains([' ', '~'])
            && !value.contains("//")
            && !value.split('/').any(|part| matches!(part, "." | ".."))
    } else {
        [original, value]
            .iter()
            .all(|s| !s.is_empty() && s.len() <= 5 && s.bytes().all(|b| b.is_ascii_digit()))
    }
}

impl Step {
    fn render(&self, value: Option<&str>) -> Result<Option<String>> {
        let Some(i) = self.edit.parameter else {
            if value.is_some() {
                return Err(BAD);
            }
            return Ok(self.source.command.clone());
        };
        let mut words: Vec<_> = self
            .source
            .command
            .as_deref()
            .ok_or(BAD)?
            .split(' ')
            .collect();
        let original = *words.get(i).filter(|_| i != 0).ok_or(BAD)?;
        let replacement = value.ok_or("manual_parameter")?;
        if !valid_value(original, replacement) {
            return Err("manual_parameter");
        }
        words[i] = replacement;
        let cmd = words.join(" ");
        // df history only keeps a few well-known paths. A path supplied by
        // the operator at review time can be private. Keep history redaction
        // unchanged. The original argument is already an approved path.
        let runtime_df_path = words[0] == "df"
            && original.starts_with('/')
            && history::plain(&cmd)
            && !sensitive(&cmd);
        if !runtime_df_path && !reusable(&cmd) {
            return Err("manual_parameter");
        }
        Ok(Some(cmd))
    }
    fn valid(&self) -> bool {
        let source = &self.source;
        let p = &self.edit;
        if source.key != p.key
            || !annotation(&p.purpose, 100)
            || !annotation(&p.verify, 100)
            || !annotation(&p.on_failure, 100)
        {
            return false;
        }
        match source.command.as_deref() {
            Some(cmd) => {
                matches!(source.kind.as_str(), "manual" | "assistant")
                    && reusable(cmd)
                    && self
                        .render(p.parameter.and_then(|i| cmd.split(' ').nth(i)))
                        .is_ok()
            }
            None => {
                matches!(
                    source.kind.as_str(),
                    "upload" | "download" | "run_check" | "read_logs"
                ) && p.parameter.is_none()
            }
        }
    }
}

impl Edition {
    pub fn valid(&self) -> bool {
        self.id.len() == 32
            && self.id.bytes().all(|b| b.is_ascii_hexdigit())
            && self.scope.len() == 64
            && self.version > 0
            && !self.title.trim().is_empty()
            && annotation(&self.title, 48)
            && annotation(&self.description, 200)
            && annotation(&self.requirements, 200)
            && (1..=MAX_STEPS).contains(&self.steps.len())
            && self.steps.iter().all(Step::valid)
    }
}

pub fn latest<'a>(books: &'a [Edition], book: &Selection) -> Result<&'a Edition> {
    books
        .iter()
        .rev()
        .find(|b| b.id == book.id)
        .filter(|b| b.version == book.version)
        .ok_or(STALE)
}

pub fn save(
    books: &mut Vec<Edition>,
    draft: Draft,
    host: Option<String>,
    scope: String,
    candidates: &[Record],
    new_id: String,
    time: u64,
) -> Result<()> {
    if books.len() >= MAX_EDITIONS {
        return Err("manual_capacity");
    }
    let parent = draft
        .parent
        .as_ref()
        .map(|s| latest(books, s))
        .transpose()?;
    let mut used = BTreeSet::new();
    let mut steps = vec![];
    if draft.steps.len() > MAX_STEPS {
        return Err(BAD);
    }
    for edit in draft.steps {
        if !used.insert(edit.key.clone()) {
            return Err(BAD);
        }
        let source = match parent {
            Some(p) => p
                .steps
                .iter()
                .map(|s| &s.source)
                .find(|s| s.key == edit.key),
            None => candidates.iter().find(|s| s.key == edit.key),
        }
        .ok_or("manual_source_changed")?
        .clone();
        steps.push(Step { source, edit });
    }
    let (id, version, host, scope) = match parent {
        Some(p) => (p.id.clone(), p.version + 1, p.host.clone(), p.scope.clone()),
        None => (new_id, 1, host, scope),
    };
    let book = Edition {
        id,
        version,
        host,
        scope,
        time,
        title: draft.title.trim().to_owned(),
        description: draft.description,
        requirements: draft.requirements,
        steps,
    };
    if !book.valid() || (book.version == 1 && books.iter().any(|b| b.id == book.id)) {
        return Err(BAD);
    }
    books.push(book);
    Ok(())
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Plan {
    pub changed: bool,
    pub commands: Vec<Option<String>>,
}

pub fn plan(
    books: &[Edition],
    book: &Selection,
    scope: &str,
    host: Option<&str>,
    values: &[Option<String>],
) -> Result<Plan> {
    let b = latest(books, book)?;
    if b.host.is_some() != host.is_some() || (b.host.as_deref() == host && b.scope != scope) {
        return Err(UNAVAILABLE);
    }
    if b.steps.len() != values.len() {
        return Err(BAD);
    }
    let commands: Vec<_> = b
        .steps
        .iter()
        .zip(values)
        .map(|(s, v)| s.render(v.as_deref()))
        .collect::<Result<_>>()?;
    Ok(Plan {
        changed: b.scope != scope,
        commands,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn steps() -> Vec<Record> {
        [
            ("assistant", Some("df -h /")),
            ("manual", Some("uptime")),
            ("upload", None),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, (kind, cmd))| Record {
            key: format!("operation-{i}"),
            session: "fixture".into(),
            time: i as u64,
            kind: kind.into(),
            command: cmd.map(str::to_owned),
            cwd: None,
            bytes: None,
            sha256: None,
        })
        .collect()
    }
    fn draft(rows: &[Record]) -> Draft {
        Draft {
            title: "检查磁盘".into(),
            description: "部署前检查".into(),
            requirements: "确认文件系统".into(),
            parent: None,
            steps: rows
                .iter()
                .map(|row| Pick {
                    key: row.key.clone(),
                    parameter: None,
                    purpose: "".into(),
                    verify: "".into(),
                    on_failure: "".into(),
                })
                .collect(),
        }
    }

    #[test]
    fn drafts_cannot_forge_success_commands_or_retain_private_notes() {
        let rows = steps();
        let mut books = vec![];
        let commit =
            |b: &mut Vec<Edition>, d| save(b, d, None, "b".repeat(64), &rows, "a".repeat(32), 1);
        for text in [
            "password=unsafe",
            "passphrase=value",
            "access_key=unsafe",
            "我的密钥",
            "a\nb",
            "https://example.invalid",
            "sk-demo",
            "cat ~/.env",
            "a\u{202e}b",
        ] {
            let mut d = draft(&rows);
            d.steps[0].purpose = text.into();
            assert_eq!(commit(&mut books, d), Err(BAD));
        }
        let mut d = draft(&rows);
        d.steps[0].key = "different".into();
        assert_eq!(commit(&mut books, d), Err("manual_source_changed"));
        let mut d = draft(&rows);
        d.steps[0].parameter = Some(0);
        assert_eq!(commit(&mut books, d), Err(BAD));
        assert!(
            serde_json::from_value::<Pick>(
                json!({"key":"k","command":"true","purpose":"","verify":""})
            )
            .is_err()
        );
        assert!(books.is_empty());
    }

    #[test]
    fn plan_binds_version_target_and_one_typed_argument() {
        let rows = steps();
        let mut d = draft(&rows);
        d.steps[0].parameter = Some(2);
        let mut books = vec![];
        let scope = "d".repeat(64);
        save(
            &mut books,
            d,
            Some("origin".into()),
            scope.clone(),
            &rows,
            "a".repeat(32),
            1,
        )
        .unwrap();
        let book = Selection {
            id: books[0].id.clone(),
            version: 1,
        };
        let render = |s: &str, h: Option<&str>, v: &str| {
            plan(&books, &book, s, h, &[Some(v.into()), None, None])
        };
        let p = render(&scope, Some("origin"), "/var").unwrap();
        assert_eq!(
            p.commands,
            [
                Some("df -h /var".to_string()),
                Some("uptime".to_string()),
                None
            ]
        );
        assert_eq!(
            render(&scope, Some("origin"), "/srv/app").unwrap().commands[0].as_deref(),
            Some("df -h /srv/app")
        );
        assert_eq!(history::project("df -h /srv/app"), "df …");
        assert!(!p.changed);
        assert!(render("other", Some("new"), "/").unwrap().changed);
        assert_eq!(render("other", Some("origin"), "/"), Err(UNAVAILABLE));
        assert_eq!(render("other", None, "/"), Err(UNAVAILABLE));
        for bad in [
            "",
            "tmp",
            "-a",
            "/etc/../x",
            "/tmp a",
            "/tmp\nuname",
            "/tmp;id",
            "/$(date)",
            "/tmp/.ssh",
            "/home/.env",
        ] {
            assert_eq!(render(&scope, Some("origin"), bad), Err("manual_parameter"));
        }
        let mut edit = draft(&rows);
        edit.parent = Some(book.clone());
        edit.steps.reverse();
        save(&mut books, edit, None, String::new(), &[], String::new(), 2).unwrap();
        assert_eq!(books[0].steps[0].source.kind, "assistant");
        assert_eq!(books[1].steps[0].source.kind, "upload");
        assert_eq!(books[1].scope, scope);
        assert_eq!(plan(&books, &book, &scope, Some("origin"), &[]), Err(STALE));
        let mut stale = draft(&rows);
        stale.parent = Some(book);
        assert_eq!(
            save(
                &mut books,
                stale,
                None,
                String::new(),
                &[],
                String::new(),
                2
            ),
            Err(STALE)
        );
    }

    #[test]
    fn counts_are_single_arguments_and_revisions_are_bound_to_their_source() {
        let mut rows = steps();
        rows[0].command = Some("sleep 3".into());
        let mut d = draft(&rows);
        d.steps[0].parameter = Some(1);
        let scope = "a".repeat(64);
        let mut books = vec![];
        save(&mut books, d, None, scope.clone(), &rows, "a".repeat(32), 1).unwrap();
        let key = Selection {
            id: books[0].id.clone(),
            version: 1,
        };
        for value in ["", "-1", "100000", "1;pwd", "1 4", "/etc"] {
            assert_eq!(
                plan(
                    &books,
                    &key,
                    &scope,
                    None,
                    &[Some(value.into()), None, None]
                ),
                Err("manual_parameter")
            );
        }
        let p = plan(&books, &key, &scope, None, &[Some("10".into()), None, None]).unwrap();
        assert_eq!(p.commands[0].as_deref(), Some("sleep 10"));
        let mut forged = draft(&rows);
        forged.parent = Some(key);
        forged.steps[0].key = "unrelated".into();
        assert_eq!(
            save(&mut books, forged, None, scope, &rows, String::new(), 2),
            Err("manual_source_changed")
        );
    }
}
