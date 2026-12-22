//! Owner-side client for the disposable Linux test in tests/openssh/run.sh.
#[cfg(target_os = "linux")]
#[path = "owner_probe/files.rs"]
mod files;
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
        let bogus = zterminal_protocol::terminal::Target {
            host_id: "bogus".into(),
            revision: "unknown".into(),
        };
        if let Ok((mut output, _input)) = rpc.terminal(&open(bogus)).await {
            assert!(output.read().await.is_err());
        }
        assert!(
            rpc.files(std::path::Path::new("/home/assistant"))
                .call(zterminal_protocol::tasks::Request::Get {
                    task_id: "nope".into()
                })
                .await
                .is_err()
        );
        println!("assistant UID denied, including terminal and desktop transfers");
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
    if step == "files" {
        tokio::time::timeout(Duration::from_secs(16), files::exercise(rpc, &hosts[0]))
            .await
            .unwrap();
        return;
    }
    if step == "terminal" {
        tokio::time::timeout(Duration::from_secs(10), test_terminal(rpc, &hosts[0]))
            .await
            .unwrap();
        return;
    }
    if step == "delete" {
        let (mut events, _input) = rpc.terminal(&open(saved(&hosts[0]))).await.unwrap();
        assert!(matches!(
            events.read().await.unwrap(),
            zterminal_protocol::terminal::Event::Ready
        ));
        let id = hosts[0].id.clone();
        assert!(matches!(
            rpc.call(
                Delete {
                    id: id.clone(),
                    if_revision: Some(hosts[0].revision.clone())
                },
                &[]
            )
            .await,
            Ok(Deleted)
        ));
        assert!(matches!(rpc.call(Test{id},&[]).await,Ok(Error{code}) if code=="not_found"));
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Ok(event) = events.read().await {
                assert!(matches!(
                    event,
                    zterminal_protocol::terminal::Event::Data { .. }
                ));
            }
        })
        .await
        .unwrap();
        println!("host deletion closed the terminal");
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
    let Challenge { token, host, .. } = rpc
        .call(
            Inspect {
                id: id.clone(),
                profile,
                if_revision: hosts.first().map(|h| h.revision.clone()),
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
            review_required: false,
            timeout_seconds: 30,
            rule: zterminal_protocol::tasks::Rule::Check {
                args: Vec::new(),
                cwd: None,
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
#[cfg(target_os = "linux")]
use zterminal_protocol::terminal::{Event, Input, Open, Size, Target};
#[cfg(target_os = "linux")]
fn saved(host: &zterminal_protocol::owner::SavedHost) -> Target {
    Target {
        host_id: host.id.clone(),
        revision: host.revision.clone(),
    }
}
#[cfg(target_os = "linux")]
fn open(target: Target) -> Open {
    Open {
        target,
        size: Size { cols: 80, rows: 24 },
        bash: None,
    }
}
#[cfg(target_os = "linux")]
async fn test_terminal(
    rpc: zterminal_ipc::owner::OwnerClient,
    host: &zterminal_protocol::owner::SavedHost,
) {
    let mut stale = saved(host);
    stale.revision = "old".into();
    let (mut events, _) = rpc.terminal(&open(stale)).await.unwrap();
    assert!(
        matches!(events.read().await.unwrap(), Event::Error{code} if code=="authorization_changed")
    );

    let (mut events, mut input) = rpc.terminal(&open(saved(host))).await.unwrap();
    assert!(matches!(events.read().await.unwrap(), Event::Ready));
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"ready\r\n") {
        let Event::Data { bytes: chunk } = events.read().await.unwrap() else {
            panic!("PTY unavailable")
        };
        bytes.extend(chunk);
    }
    input
        .write(&Input::Resize {
            size: Size {
                cols: 112,
                rows: 38,
            },
        })
        .await
        .unwrap();
    input
        .write(&Input::Data {
            bytes: "size\r状态\rfinish\r".as_bytes().to_vec(),
        })
        .await
        .unwrap();
    loop {
        match events.read().await.unwrap() {
            Event::Data { bytes: chunk } => bytes.extend(chunk),
            Event::Exit { code: Some(7) } => break,
            _ => panic!("unexpected terminal event"),
        }
    }
    assert_eq!(
        String::from_utf8(bytes).unwrap(),
        "fixture ready\r\n38 112\r\nreceived 状态\r\nfixture finished\r\n"
    );
    // The restricted fixture permits PTY shell requests only. Selecting the
    // fixed Bash launcher must not retry a login shell after a server refusal.
    let mut integrated = open(saved(host));
    integrated.bash = Some([0x42; 16]);
    let (mut events, _input) = rpc.terminal(&integrated).await.unwrap();
    assert!(matches!(events.read().await.unwrap(), Event::Ready));
    assert!(matches!(
        events.read().await.unwrap(),
        Event::Exit { code: Some(126) }
    ));
    println!("Owner SSH PTY, revision, resize, UTF-8, exit 7 and no fallback on refusal passed");
}
