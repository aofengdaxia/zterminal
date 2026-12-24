//! Only change the named server. A Claude user file can also contain unrelated
//! account data. Never deserialize and re-serialize the entire JSON document.
use super::{Action, Entry, State};
use jsonc_parser::{
    CollectOptions, ParseOptions, ast::Object, common::Ranged, parse_to_ast, tokens::Token,
};
use serde_json::{Value, json};
use toml_edit::{DocumentMut, Item, Table, value};

const KEY: &str = "zterminal";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Format {
    Codex,
    Claude,
    Json,
    Jsonc,
    VsCode,
}

type Edit = Result<(State, Option<String>), State>;

impl Entry {
    fn json(&self, format: Format) -> Value {
        let mut spec = json!({"command": self.command});
        if matches!(format, Format::Claude | Format::VsCode) {
            spec["type"] = json!("stdio");
        } else {
            spec["args"] = json!([]);
        }
        if !self.env.is_empty() {
            spec["env"] = json!(self.env);
        }
        spec
    }

    fn toml(&self) -> Table {
        let mut spec = Table::new();
        spec["command"] = value(self.command);
        if !self.env.is_empty() {
            let mut env = Table::new();
            for (key, val) in &self.env {
                env[key] = value(val);
            }
            spec["env"] = Item::Table(env);
        }
        spec
    }

    fn same_toml(&self, item: &Item) -> bool {
        let Some(table) = item.as_table_like() else {
            return false;
        };
        if table.get("command").and_then(Item::as_str) != Some(self.command) {
            return false;
        }
        // Codex can materialize defaults or save a timeout when its settings
        // UI edits an entry. Keep them byte-for-byte. Never accept extra
        // launch arguments, environment sources, disabled or redirected tools.
        let personal = self
            .env
            .get(zterminal_protocol::desktop::CLIENT_ENV)
            .is_some_and(|id| id == "codex");
        for (key, item) in table.iter() {
            let matches = match key {
                "command" => true,
                "env" => !self.env.is_empty(),
                "args" if personal => item.as_array().is_some_and(|args| args.is_empty()),
                "enabled" if personal => item.as_bool() == Some(true),
                "required" if personal => item.is_bool(),
                "startup_timeout_sec" | "tool_timeout_sec" if personal => {
                    item.as_integer().is_some_and(|s| s > 0)
                        || item.as_float().is_some_and(|s| s.is_finite() && s > 0.)
                }
                _ => false,
            };
            if !matches {
                return false;
            }
        }
        self.env.is_empty()
            || table
                .get("env")
                .and_then(Item::as_table_like)
                .is_some_and(|env| {
                    env.len() == self.env.len()
                        && self
                            .env
                            .iter()
                            .all(|(k, v)| env.get(k).and_then(Item::as_str) == Some(v.as_str()))
                })
    }

    pub(super) fn snippet(&self, format: Format) -> String {
        if format == Format::Codex {
            return self.edit(format, "", Action::Install).unwrap().1.unwrap();
        }
        let group = if format == Format::VsCode {
            "servers"
        } else {
            "mcpServers"
        };
        serde_json::to_string_pretty(&json!({(group):{(KEY):self.json(format)}})).unwrap()
    }

    pub(super) fn edit(&self, format: Format, input: &str, action: Action) -> Edit {
        let result = self.exact(format, input, action);
        // A previous desktop build wrote the same verified command with no
        // environment. Upgrade only that exact public entry, in one publish.
        // Never replace a managed, paired, custom or ambiguous entry.
        if matches!(result, Err(State::Conflict))
            && self
                .env
                .contains_key(zterminal_protocol::desktop::CLIENT_ENV)
            && action != Action::Remove
        {
            let public = Entry {
                command: self.command,
                env: Default::default(),
            };
            if let Ok((State::Removed, Some(clean))) = public.exact(format, input, Action::Remove) {
                if action == Action::Scan {
                    return Ok((State::Upgrade, None));
                }
                return self.exact(format, &clean, Action::Install);
            }
        }
        result
    }

    fn exact(&self, format: Format, input: &str, action: Action) -> Edit {
        if format == Format::Codex {
            return self.edit_toml(input, action);
        }
        let text = if input.trim().is_empty() { "{}" } else { input };
        let comments = matches!(format, Format::Jsonc | Format::VsCode);
        let doc = parse_to_ast(
            text,
            &CollectOptions {
                tokens: action == Action::Remove,
                ..Default::default()
            },
            &ParseOptions {
                allow_comments: comments,
                allow_trailing_commas: comments,
                allow_loose_object_property_names: false,
                allow_missing_commas: false,
                allow_single_quoted_strings: false,
                allow_hexadecimal_numbers: false,
                allow_unary_plus_numbers: false,
                allow_bare_decimal_point_numbers: false,
                allow_non_finite_numbers: false,
                allow_extended_string_escapes: false,
            },
        )
        .map_err(|_| State::Invalid)?;
        let root = doc
            .value
            .as_ref()
            .and_then(|v| v.as_object())
            .ok_or(State::Invalid)?;
        let group = if format == Format::VsCode {
            "servers"
        } else {
            "mcpServers"
        };
        let spec = self.json(format);
        let (parent, name, addition) = if let Some(index) = lookup(root, group)? {
            let servers = root.properties[index]
                .value
                .as_object()
                .ok_or(State::Invalid)?;
            if let Some(i) = lookup(servers, KEY)? {
                let prop = &servers.properties[i];
                let existing = prop.value.as_object().ok_or(State::Conflict)?;
                let parsed: Value =
                    serde_json::from_str(prop.value.text(text)).map_err(|_| State::Conflict)?;
                // Also reject duplicate keys hidden by a JSON map, even in env.
                if parsed != spec
                    || existing.properties.len() != spec.as_object().unwrap().len()
                    || existing
                        .get_object("env")
                        .is_some_and(|env| env.properties.len() != self.env.len())
                {
                    return Err(State::Conflict);
                }
                if action != Action::Remove {
                    return Ok((State::Registered, None));
                }
                let mut out = text.to_owned();
                // Drop only the property and its separator, preserving adjacent comments.
                let following = servers
                    .properties
                    .get(i + 1)
                    .map_or(servers.end(), |p| p.start());
                let comma = |start, end| {
                    doc.tokens
                        .as_ref()?
                        .iter()
                        .find(|t| t.start() >= start && t.end() <= end && t.token == Token::Comma)
                        .map(|t| t.start())
                };
                if let Some(next) = comma(prop.end(), following) {
                    out.remove(next);
                    out.replace_range(prop.start()..prop.end(), "");
                } else {
                    out.replace_range(prop.start()..prop.end(), "");
                    if i > 0 {
                        out.remove(
                            comma(servers.properties[i - 1].end(), prop.start())
                                .ok_or(State::Invalid)?,
                        );
                    }
                }
                return Ok((State::Removed, Some(out)));
            }
            (servers, KEY, spec)
        } else {
            (root, group, json!({(KEY):spec}))
        };
        if action != Action::Install {
            return Ok((State::Available, None));
        }
        let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
        let indent = if name == KEY { "    " } else { "  " };
        let mut data = serde_json::to_string_pretty(&addition)
            .map_err(|_| State::Invalid)?
            .replace('\n', &format!("{nl}{indent}"));
        if !parent.properties.is_empty() {
            data.push(',');
        } else {
            data.push_str(nl);
            data.push_str(&indent[2..]);
        }
        let mut out = text.to_owned();
        out.insert_str(
            parent.start() + 1,
            &format!("{nl}{indent}\"{name}\": {data}"),
        );
        Ok((State::Added, Some(out)))
    }

    fn edit_toml(&self, input: &str, action: Action) -> Edit {
        let mut doc = input.parse::<DocumentMut>().map_err(|_| State::Invalid)?;
        let group = "mcp_servers";
        if let Some(section) = doc.get_mut(group) {
            let servers = section.as_table_like_mut().ok_or(State::Invalid)?;
            if let Some(old) = servers.get(KEY) {
                if !self.same_toml(old) {
                    return Err(State::Conflict);
                }
                if action != Action::Remove {
                    return Ok((State::Registered, None));
                }
                servers.remove(KEY);
                return Ok((State::Removed, Some(doc.to_string())));
            }
        }
        if action != Action::Install {
            return Ok((State::Available, None));
        }
        if !doc.contains_key(group) {
            let mut table = Table::new();
            table.set_implicit(true);
            doc[group] = Item::Table(table);
        }
        doc[group]
            .as_table_like_mut()
            .ok_or(State::Invalid)?
            .insert(KEY, Item::Table(self.toml()));
        Ok((State::Added, Some(doc.to_string())))
    }
}

fn lookup(object: &Object<'_>, key: &str) -> Result<Option<usize>, State> {
    let mut matches = object
        .properties
        .iter()
        .enumerate()
        .filter(|(_, p)| p.name.as_str() == key);
    let first = matches.next().map(|(i, _)| i);
    if matches.next().is_some() {
        Err(State::Invalid)
    } else {
        Ok(first)
    }
}
