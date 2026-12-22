//! Only for the disposable owner_probe test account.
use super::saved;
use std::{fs, path::Path, time::Duration};
use zterminal_ipc::{
    owner::OwnerClient,
    tasks::{Client, review_file},
};
use zterminal_protocol::{
    owner::{DirectoryCursor, OwnerReply, OwnerRequest, SavedHost},
    tasks::{Reply, Request, Rule, State, Submission},
};

async fn wait(files: &Client, reply: Reply) -> String {
    let Reply::Task { mut task } = reply else {
        panic!("expected transfer task")
    };
    while task.state.active() {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let Reply::Task { task: next } = files
            .call(Request::Get {
                task_id: task.id.clone(),
            })
            .await
            .unwrap()
        else {
            panic!()
        };
        task = next;
    }
    assert_eq!(task.state, State::Succeeded);
    task.id
}

pub async fn exercise(rpc: OwnerClient, host: &SavedHost) {
    let call = async |r| rpc.call(r, &[]).await.unwrap();
    let home = Path::new("/home/desktop");
    let files = rpc.files(home);
    let directory = |path| OwnerRequest::Directory {
        target: saved(host),
        path,
        after: None,
    };
    assert!(
        matches!(call(directory(None)).await,OwnerReply::Directory{path,..} if path=="/home/sshtrial/inbox")
    );
    for path in ["/home/sshtrial/../sshtrial", "/home/sshtrial/linked.log"] {
        assert!(
            matches!(call(directory(Some(path.into()))).await,OwnerReply::Error{code} if code=="directory_unavailable")
        );
    }
    let page = |after| OwnerRequest::Directory {
        target: saved(host),
        path: Some("/home/sshtrial/pages".into()),
        after,
    };
    let mut cursor = None;
    let mut names = Vec::new();
    for count in [96, 96, 3] {
        let OwnerReply::Directory {
            entries,
            next,
            truncated,
            ..
        } = call(page(cursor)).await
        else {
            panic!("missing directory page")
        };
        assert_eq!(entries.len(), count);
        assert!(!truncated);
        names.extend(entries.into_iter().map(|e| e.name));
        cursor = next;
    }
    assert!(cursor.is_none());
    assert_eq!(names.remove(0), "zz-folder");
    assert_eq!(
        names,
        (0..194).map(|i| format!("file-{i:03}")).collect::<Vec<_>>()
    );
    assert!(
        matches!(call(page(Some(DirectoryCursor{file:true,name:"../bad".into()}))).await,OwnerReply::Error{code} if code=="directory_unavailable")
    );

    let local = "desktop-source.txt";
    fs::write(home.join(local), "verified owner file\n").unwrap();
    let (bytes, sha256) = review_file(&home.join(local)).unwrap();
    let name = "/home/sshtrial/桌面 文件.txt";
    let upload = Rule::Upload {
        destination: name.into(),
        bytes,
        sha256: sha256.clone(),
    };
    let mut stale = saved(host);
    stale.revision = "wrong".into();
    assert!(
        matches!(call(OwnerRequest::PrepareTransfer{target:stale,rule:upload.clone()}).await,OwnerReply::Error{code} if code=="authorization_changed")
    );
    let prepare = |rule| OwnerRequest::PrepareTransfer {
        target: saved(host),
        rule,
    };
    assert!(
        matches!(call(prepare(Rule::Check {args:Vec::new(),cwd:None,program:"/usr/bin/id".into()})).await,OwnerReply::Error{code} if code=="invalid_grant")
    );
    let job = async |rule| {
        let OwnerReply::Granted { grant } = call(prepare(rule)).await else {
            panic!()
        };
        Submission {
            host_id: host.id.clone(),
            scope: grant.scope.clone(),
            request_id: grant.scope,
        }
    };
    let upload = job(upload).await;
    let mut other = upload.clone();
    other.request_id = "forged".into();
    assert!(files.upload(other, local).await.is_err());
    let id = wait(&files, files.upload(upload.clone(), local).await.unwrap()).await;
    assert_eq!(
        id,
        wait(&files, files.upload(upload, local).await.unwrap()).await
    );
    assert!(matches!(
        call(OwnerRequest::TransferRule {
            task_id: id.clone()
        })
        .await,
        OwnerReply::Granted { .. }
    ));
    let OwnerReply::Directory { entries, .. } =
        call(directory(Some("/home/sshtrial".into()))).await
    else {
        panic!()
    };
    assert!(
        entries
            .iter()
            .any(|e| e.name == "桌面 文件.txt" && e.bytes == Some(bytes as u64))
    );
    let job = job(Rule::Download {
        source: name.into(),
        bytes,
        sha256,
    })
    .await;
    let task_id = wait(&files, files.call(Request::Download { job }).await.unwrap()).await;
    assert!(
        matches!(files.fetch(task_id.clone(),local).await,Err(code) if code=="destination_exists")
    );
    assert!(
        matches!(call(OwnerRequest::Tasks{}).await,OwnerReply::Tasks{tasks,..} if tasks.iter().any(|t|t.id==task_id && t.download_available))
    );
    files.fetch(task_id, "desktop-copy.txt").await.unwrap();
    assert_eq!(
        fs::read(home.join(local)).unwrap(),
        fs::read(home.join("desktop-copy.txt")).unwrap()
    );
    assert!(
        matches!(call(OwnerRequest::Grants{}).await,OwnerReply::Grants{grants} if grants.is_empty())
    );
    assert!(
        matches!(call(OwnerRequest::Tasks{}).await,OwnerReply::Tasks{tasks,..} if tasks.len()==2 && tasks.iter().all(|t|t.desktop && !t.download_available))
    );
    println!(
        "Owner SFTP directory, version, single-use authorization and verified upload/download passed"
    );
}
