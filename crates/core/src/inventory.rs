//! In-memory host and grant policy. Clients cannot provision targets or trust.
use serde::Deserialize;
use std::collections::BTreeMap;
use zterminal_protocol::{Operation, PROTOCOL_VERSION, Permission, Request, Response, VisibleHost};

pub fn valid_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
}

fn label(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 96 && !value.chars().any(char::is_control)
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Host {
    pub id: String,
    pub alias: String,
    pub environment: String,
    pub address: String,
    pub port: u16,
    pub login: String,
}

struct Grant {
    permissions: Vec<Permission>,
    expires_at: u64,
}

struct Entry {
    host: Host,
    fingerprint: Option<[u8; 32]>,
    grants: BTreeMap<String, Grant>,
}

/// Backend-only connection snapshot. Deliberately has no serialization or Debug.
pub struct TrustedHost {
    pub host: Host,
    pub fingerprint: [u8; 32],
}

#[derive(Debug, PartialEq)]
pub enum AccessError {
    Denied,
    Untrusted,
}

#[derive(Default)]
pub struct Inventory(BTreeMap<String, Entry>);

impl Inventory {
    /// A target change revokes every grant, even if the old address is later restored.
    pub fn put(&mut self, host: Host) -> bool {
        if !valid_id(&host.id)
            || !label(&host.alias)
            || !label(&host.environment)
            || !valid_id(&host.login)
            || host.port == 0
            || host.address.is_empty()
            || host.address.len() > 253
            || !host
                .address
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-:".contains(&b))
        {
            return false;
        }
        if let Some(entry) = self.0.get_mut(&host.id) {
            let old = &entry.host;
            if old.address != host.address
                || old.port != host.port
                || old.login != host.login
                || old.environment != host.environment
            {
                entry.grants.clear();
                entry.fingerprint = None;
            }
            entry.host = host;
        } else {
            self.0.insert(
                host.id.clone(),
                Entry {
                    host,
                    fingerprint: None,
                    grants: BTreeMap::new(),
                },
            );
        }
        true
    }

    /// Only the trusted provisioning channel can supply a separately verified SHA-256 pin.
    pub fn pin(&mut self, id: &str, fingerprint: [u8; 32]) -> bool {
        let Some(entry) = self.0.get_mut(id) else {
            return false;
        };
        if entry.fingerprint.is_some_and(|old| old != fingerprint) {
            entry.grants.clear();
        }
        entry.fingerprint = Some(fingerprint);
        true
    }

    /// For trusted enrollment. Never return this projection to a discovery client.
    pub fn trusted_host(&self, id: &str) -> Option<TrustedHost> {
        let entry = self.0.get(id)?;
        Some(TrustedHost {
            fingerprint: entry.fingerprint?,
            host: entry.host.clone(),
        })
    }

    /// Check scope before trust so a denied caller cannot probe the trust state.
    pub fn authorize(
        &self,
        id: &str,
        principal: &str,
        permission: &Permission,
        now: u64,
    ) -> Result<(TrustedHost, u64), AccessError> {
        let grant = self
            .0
            .get(id)
            .and_then(|entry| entry.grants.get(principal))
            .filter(|grant| now < grant.expires_at && grant.permissions.contains(permission))
            .ok_or(AccessError::Denied)?;
        Ok((
            self.trusted_host(id).ok_or(AccessError::Untrusted)?,
            grant.expires_at,
        ))
    }

    /// Replace one caller's entire allow-list on this target. Empty removes access.
    pub fn set_grant(
        &mut self,
        id: &str,
        principal: String,
        mut permissions: Vec<Permission>,
        expires_at: u64,
    ) -> bool {
        let Some(entry) = self.0.get_mut(id) else {
            return false;
        };
        if !valid_id(&principal)
            || permissions.len() > 16
            || permissions.iter().any(|p| !valid_id(&p.scope))
        {
            return false;
        }
        if permissions.is_empty() {
            entry.grants.remove(&principal);
        } else {
            permissions.sort();
            permissions.dedup();
            entry.grants.insert(
                principal,
                Grant {
                    permissions,
                    expires_at,
                },
            );
        }
        true
    }

    /// The caller comes from the accepted channel, never from the request.
    pub fn dispatch(&self, request: Request, principal: &str, now: u64) -> Response {
        if request.protocol_version != PROTOCOL_VERSION || request.operation != Operation::ListHosts
        {
            return crate::handle(request);
        }
        if !valid_id(principal) {
            return Response::Denied;
        }
        let hosts = self
            .0
            .values()
            .filter_map(|entry| {
                let grant = entry.grants.get(principal)?;
                let h = &entry.host;
                (now < grant.expires_at).then(|| VisibleHost {
                    id: h.id.clone(),
                    alias: h.alias.clone(),
                    environment: h.environment.clone(),
                    permissions: grant.permissions.clone(),
                })
            })
            .collect();
        Response::Hosts(hosts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zterminal_protocol::Action;

    fn host() -> Host {
        Host {
            id: "h1".into(),
            alias: "orders-test".into(),
            environment: "test".into(),
            address: "orders.invalid".into(),
            port: 22,
            login: "deploy".into(),
        }
    }
    fn request() -> Request {
        Request {
            protocol_version: PROTOCOL_VERSION,
            operation: Operation::ListHosts,
        }
    }
    fn perm(action: Action) -> Permission {
        Permission {
            action,
            scope: "orders".into(),
        }
    }
    fn seeded() -> Inventory {
        let mut db = Inventory::default();
        assert!(db.put(host()));
        for (name, action) in [("upload", Action::Upload), ("read", Action::ReadLogs)] {
            assert!(db.set_grant("h1", name.to_owned(), vec![perm(action)], 100));
        }
        db
    }
    #[test]
    fn no_authority_on_public_channel_and_no_grants_on_new_channel() {
        assert_eq!(crate::handle(request()), Response::Denied);
        let db = seeded();
        assert_eq!(db.dispatch(request(), "", 0), Response::Denied);
        assert_eq!(
            db.dispatch(request(), "unassigned", 0),
            Response::Hosts(vec![])
        );
        assert_eq!(
            db.dispatch(
                Request {
                    protocol_version: 0,
                    ..request()
                },
                "read",
                0
            ),
            Response::UnsupportedVersion
        );
    }
    #[test]
    fn rename_keeps_id_and_grants_are_scoped_and_expire() {
        let mut db = seeded();
        assert!(db.put(Host {
            alias: "新名称".into(),
            ..host()
        }));
        let Response::Hosts(list) = db.dispatch(request(), "upload", 99) else {
            panic!()
        };
        assert_eq!(list[0].id, "h1");
        assert_eq!(list[0].alias, "新名称");
        assert_eq!(list[0].permissions, [perm(Action::Upload)]);
        assert_eq!(
            db.dispatch(request(), "upload", 100),
            Response::Hosts(vec![])
        );
        assert!(db.set_grant("h1", "upload".into(), vec![], 0));
        assert_eq!(
            db.dispatch(request(), "upload", 99),
            Response::Hosts(vec![])
        );
        let Response::Hosts(other) = db.dispatch(request(), "read", 99) else {
            panic!()
        };
        assert_eq!(other[0].permissions, [perm(Action::ReadLogs)]);
    }
    #[test]
    fn connection_requires_exact_grant_and_current_host_pin() {
        let mut db = seeded();
        let check =
            |db: &Inventory, action, now| db.authorize("h1", "upload", &perm(action), now).err();
        assert_eq!(check(&db, Action::RunCheck, 0), Some(AccessError::Denied));
        assert_eq!(check(&db, Action::Upload, 0), Some(AccessError::Untrusted));
        assert!(!db.pin("missing", [1; 32]));
        assert!(db.pin("h1", [1; 32]));
        assert_eq!(check(&db, Action::Upload, 99), None);
        assert_eq!(check(&db, Action::Upload, 100), Some(AccessError::Denied));
        let mut wrong = perm(Action::Upload);
        wrong.scope = "other".into();
        assert_eq!(
            db.authorize("h1", "upload", &wrong, 0).err(),
            Some(AccessError::Denied)
        );
        assert!(db.put(Host {
            alias: "renamed".into(),
            ..host()
        }));
        assert!(db.pin("h1", [1; 32]));
        assert_eq!(check(&db, Action::Upload, 1), None);
        assert!(db.pin("h1", [2; 32]));
        assert!(db.pin("h1", [1; 32]));
        assert_eq!(check(&db, Action::Upload, 1), Some(AccessError::Denied));
    }

    #[test]
    fn rebinding_invalidates_old_grants_even_after_restore() {
        for changed in [
            Host {
                address: "new.invalid".into(),
                ..host()
            },
            Host {
                login: "other".into(),
                ..host()
            },
            Host {
                port: 2222,
                ..host()
            },
            Host {
                environment: "production".into(),
                ..host()
            },
        ] {
            let mut db = seeded();
            assert!(db.pin("h1", [9; 32]));
            assert!(db.put(changed));
            assert!(db.put(host()));
            assert!(db.trusted_host("h1").is_none());
            for who in ["read", "upload"] {
                assert_eq!(db.dispatch(request(), who, 0), Response::Hosts(vec![]));
            }
        }
    }
    #[test]
    fn reject_untrusted_identifiers_and_unknown_targets() {
        let mut db = seeded();
        assert!(!db.put(Host {
            alias: "bad\nhost".into(),
            ..host()
        }));
        assert!(!db.put(Host {
            address: "me:pass@host".into(),
            ..host()
        }));
        assert!(!db.set_grant("h2", "upload".into(), vec![perm(Action::Upload)], 100));
        assert!(!db.set_grant(
            "h1",
            "upload".into(),
            vec![Permission {
                scope: "../".into(),
                ..perm(Action::Upload)
            }],
            100
        ));
    }
}
