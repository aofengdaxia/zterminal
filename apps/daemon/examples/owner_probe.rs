//! Owner-side client for the disposable Linux test in tests/openssh/run.sh.
#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("Requires the Linux OpenSSH test fixture.");
}

#[cfg(target_os = "linux")]
#[tokio::main(flavor = "current_thread")]
async fn main() {
    use std::{fs, time::Duration};
    use zeroize::Zeroizing;
    use zterminal_ipc::owner::OwnerClient;
    use zterminal_protocol::owner::{Method, OwnerReply::*, OwnerRequest::*, Profile};

    let rpc = OwnerClient::configured().unwrap();
    let step = std::env::args().nth(1).unwrap();
    if step == "ready" {
        for _ in 0..80 {
            if matches!(rpc.call(List, &[]).await, Ok(Hosts { .. })) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("service failed to start")
    }
    if step == "denied" {
        assert!(rpc.call(List, &[]).await.is_err());
        assert!(
            rpc.call(zterminal_protocol::owner::OwnerRequest::Grants {}, &[])
                .await
                .is_err()
        );
        assert!(
            rpc.call(
                Revoke {
                    grant_id: "id".into()
                },
                &[]
            )
            .await
            .is_err()
        );
        assert!(rpc.call(Test { id: "h".into() }, &[]).await.is_err());
        println!("assistant UID denied");
        return;
    }
    let hosts = match rpc.call(List, &[]).await.unwrap() {
        Hosts { hosts } => hosts,
        Error { code } if code == step => {
            println!("closed on {step}");
            return;
        }
        Error { code } => panic!("list failed: {code}"),
        _ => panic!("unexpected reply"),
    };
    if step == "restored" {
        assert_eq!(hosts.len(), 1);
        let id = hosts[0].id.clone();
        assert!(hosts[0].profile.alias == "orders-integration");
        assert!(matches!(rpc.call(Test { id }, &[]).await, Ok(Verified)));
        println!("saved credential worked after restart");
        return;
    }
    if step == "delete" {
        let id = hosts[0].id.clone();
        assert!(matches!(
            rpc.call(Delete { id: id.clone() }, &[]).await,
            Ok(Deleted)
        ));
        assert!(matches!(rpc.call(Test{id},&[]).await,Ok(Error{code}) if code=="not_found"));
        return;
    }
    assert!(matches!(step.as_str(), "enroll" | "rotate" | "reject"));
    let (id, method, secret) = if step == "enroll" {
        assert!(hosts.is_empty());
        (
            None,
            Method::Ed25519,
            Zeroizing::new(fs::read("/home/desktop/identity").unwrap()),
        )
    } else {
        let mut password = Zeroizing::new(fs::read("/home/desktop/test-password").unwrap());
        assert!(password.pop() == Some(b'\n'));
        if step == "reject" {
            password[0] = b'!';
        }
        (Some(hosts[0].id.clone()), Method::Password, password)
    };
    let profile = Profile {
        alias: "orders-integration".into(),
        login: "sshtrial".into(),
        address: "ssh-target".into(),
        port: 22222,
        environment: "test".into(),
        method,
    };
    let expected = fs::read_to_string("/home/desktop/expected").unwrap();
    let Challenge { token, host } = rpc
        .call(
            Inspect {
                id: id.clone(),
                profile,
            },
            &[],
        )
        .await
        .unwrap()
    else {
        panic!("inspect failed")
    };
    assert!(host.fingerprint == expected.trim());
    let confirm = || Confirm {
        token: token.clone(),
        fingerprint: host.fingerprint.clone(),
        length: secret.len(),
    };
    let result = rpc.call(confirm(), &secret).await.unwrap();
    if step == "reject" {
        assert!(matches!(result,Error{code} if code=="authentication_failed"));
        assert!(
            matches!(rpc.call(confirm(), &secret).await,Ok(Error{code}) if code=="confirmation_expired")
        );
        println!("rejected replacement and consumed approval");
        return;
    }
    let Saved { id: saved } = result else {
        panic!("save failed")
    };
    assert!(id.is_none_or(|old| old == saved));
    if step == "rotate" {
        let approved = |revision: String| Grant {
            host_id: saved.clone(),
            if_revision: Some(revision),
            uid: 12003,
            scope: "owner-check".into(),
            ttl_seconds: 600,
            timeout_seconds: 30,
            rule: zterminal_protocol::tasks::Rule::Check {
                program: "/usr/local/bin/config-check".into(),
            },
        };
        assert_ne!(host.revision, hosts[0].revision);
        assert!(matches!(
            rpc.call(approved(hosts[0].revision.clone()), &[]).await,
            Ok(Error {code}) if code=="authorization_changed"
        ));
        let Ok(Granted { grant }) = rpc.call(approved(host.revision.clone()), &[]).await else {
            panic!("fresh host approval was rejected")
        };
        assert!(matches!(
            rpc.call(Revoke { grant_id: grant.id }, &[]).await,
            Ok(Revoked)
        ));
        println!("Stale approval refused after rotation, current grant and revoke passed");
    }
    assert!(
        matches!(rpc.call(confirm(),&secret).await,Ok(Error{code}) if code=="confirmation_expired")
    );
    assert!(matches!(
        rpc.call(Test { id: saved }, &[]).await,
        Ok(Verified)
    ));
    println!("{step} and verified login succeeded");
}
