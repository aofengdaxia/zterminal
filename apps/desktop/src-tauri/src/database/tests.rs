use super::*;
use driver::Row;
use tables::{Cell, Edit, Page, Table};
fn fixture(engine: Engine) -> (Profile, Credentials) {
    let source = std::path::PathBuf::from(
        std::env::var_os("ZT_DB_FIXTURES").expect("use isolated test containers"),
    );
    let port = if engine.pg() { "pg-port" } else { "my-port" };
    let profile = Profile {
        environment: None,
        name: "测试".into(),
        engine,
        host: "127.0.0.1".into(),
        port: std::fs::read_to_string(source.join(port))
            .unwrap()
            .trim()
            .parse()
            .unwrap(),
        user: "ztuser".into(),
        database: "ztlab".into(),
        tls: false,
        custom_ca: false,
        tunnel: None,
    };
    let password = std::fs::read_to_string(source.join("fixture"))
        .unwrap()
        .trim()
        .to_owned();
    (
        profile,
        Credentials {
            password,
            ca_pem: None,
        },
    )
}
fn cell(index: usize, v: &str) -> Cell {
    Cell {
        index,
        value: Some(v.into()),
    }
}
fn change(before: &Row, value: &str) -> Edit {
    Edit {
        before: Some(before.clone()),
        values: Some(vec![cell(1, value)]),
    }
}

async fn verified(
    profile: &Profile,
    password: &Credentials,
    backup: bool,
) -> (Profile, Credentials) {
    let mut secure = profile.clone();
    secure.tls = true;
    let error = Db::open(&secure, password)
        .await
        .err()
        .expect("private CA must be unknown");
    assert_eq!(error, "tls_unknown_issuer");

    let fixtures = std::path::PathBuf::from(std::env::var_os("ZT_DB_FIXTURES").unwrap());
    let ca = files::read_ca(&fixtures.join("ca.pem")).unwrap();
    let mixed = fixtures.join("mixed.pem");
    std::fs::write(&mixed, format!("{ca}\n-----BEGIN PRIVATE KEY-----\n")).unwrap();
    assert!(files::read_ca(&mixed).is_err());
    secure.custom_ca = true;
    let mut credentials = password.clone();
    credentials.ca_pem = Some(ca);
    let mut mismatched = secure.clone();
    mismatched.host = "localhost".into();
    let error = Db::open(&mismatched, &credentials)
        .await
        .err()
        .expect("SAN covers only 127.0.0.1");
    assert!(error.contains("服务器地址不匹配"), "{error}");
    let mut db = Db::open(&secure, &credentials).await.unwrap();
    let version = db.server_version().await.unwrap();
    for tool in tools::inspect(profile.engine, &version).await {
        if backup {
            assert_eq!(tool.state, "detected", "{tool:?}");
            assert!(tool.version.is_some());
        } else if tools::tool(tool.name).is_err() {
            // A fresh Windows install may have only the embedded SQL drivers.
            assert_eq!(tool.state, "missing");
            assert!(tool.version.is_none());
        }
    }
    assert!(version.starts_with(if profile.engine.pg() { "17." } else { "8.4." }));
    let mut missing = secure.clone();
    missing.database = "zt_missing_connection_test".into();
    let failure = Db::open(&missing, &credentials)
        .await
        .err()
        .expect("reject unknown database");
    assert!(failure.contains("数据库不存在"), "{failure}");
    if !secure.engine.pg() {
        missing.database = "zt_forbidden".into();
        let failure = Db::open(&missing, &credentials)
            .await
            .err()
            .expect("reject unauthorized database");
        assert!(failure.contains("没有访问该库的权限"), "{failure}");
    }
    let mut wrong = credentials.clone();
    wrong.password = profiles::id().unwrap();
    let failure = Db::open(&secure, &wrong)
        .await
        .err()
        .expect("reject wrong password");
    assert!(
        failure.contains("认证失败") && !failure.contains(&wrong.password),
        "{failure}"
    );
    let sql = if profile.engine.pg() {
        "SELECT ssl::text FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
    } else {
        "SHOW SESSION STATUS LIKE 'Ssl_cipher'"
    };
    let grid = db.rows(sql, 1).await.unwrap();
    let value = grid.rows[0].last().unwrap().as_deref().unwrap();
    if profile.engine.pg() {
        assert_eq!(value, "true");
    } else {
        assert!(!value.is_empty());
    }
    (secure, credentials)
}

#[tokio::test]
#[ignore = "requires disposable MySQL 8 and PostgreSQL 17 databases"]
async fn real_databases() {
    exercise_database(true).await
}

// Probe the embedded drivers in a fresh Windows installation without
// PostgreSQL or MySQL client packages. Keep the full restore test separate.
#[cfg(windows)]
#[tokio::test]
#[ignore = "requires the disposable databases from tests/desktop-databases.sh"]
async fn real_database_drivers() {
    exercise_database(false).await
}

async fn exercise_database(backup: bool) {
    let engine = match std::env::var("ZT_DB_ENGINE").as_deref() {
        Ok("pg") => Engine::Postgres,
        Ok("my") => Engine::Mysql,
        _ => panic!("use tests/desktop-databases.sh"),
    };
    {
        let (profile, pass) = fixture(engine);
        println!("Testing {engine:?}");
        let (secure, credentials) = verified(&profile, &pass, backup).await;
        let open = || Db::open(&profile, &pass);
        let mut db = open().await.unwrap();
        let table = Table {
            schema: if engine.pg() { "public" } else { "ztlab" }.into(),
            name: "zt_rows".into(),
        };
        db.execute("DROP TABLE IF EXISTS zt_unkeyed").await.unwrap();
        db.execute("DROP TABLE IF EXISTS zt_rows").await.unwrap();
        db.console("CREATE TABLE zt_rows (id BIGINT PRIMARY KEY, title VARCHAR(180), amount DECIMAL(23,6))",true).await.unwrap();
        assert!(
            tables::catalog(&mut db)
                .await
                .unwrap()
                .relations
                .iter()
                .any(|r| r.table == table)
        );
        #[cfg(any(target_os = "linux", windows))]
        {
            let (local, task) =
                crate::terminal::quick::database_tunnel_for_test(profile.port).await;
            let mut routed = profile.clone();
            routed.port = local;
            let mut client = Db::open(&routed, &pass).await.unwrap();
            let result = client
                .console("SELECT COUNT(*) FROM zt_rows", false)
                .await
                .unwrap();
            assert_eq!(result.rows[0][0].as_deref(), Some("0"));
            task.abort();
            let _ = task.await;
            assert!(Db::open(&routed, &pass).await.is_err());
        }
        let mut readonly = open().await.unwrap();
        readonly.read_only().await.unwrap();
        assert!(readonly.execute("DELETE FROM zt_rows").await.is_err());
        {
            let mut reader = profile.clone();
            reader.user = "ztreader".into();
            let mut other = Db::open(&reader, &pass).await.unwrap();
            other.execute("SELECT * FROM zt_rows").await.unwrap();
            assert!(other.console("DELETE FROM zt_rows", true).await.is_err());
        }
        let mut sleepy = open().await.unwrap();
        let pid = sleepy.server_id().await.unwrap();
        let slow = if engine.pg() {
            "SELECT pg_sleep(15)"
        } else {
            "SELECT SLEEP(15), 1"
        };
        let begin = std::time::Instant::now();
        let (res, ()) = tokio::join!(sleepy.console(slow, false), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            driver::cancel(&secure, &credentials, pid).await.unwrap();
        });
        assert!(
            // MySQL SLEEP can return 1 on interruption instead of failing the statement.
            (res.is_err()
                || (!engine.pg()
                    && res
                        .as_ref()
                        .is_ok_and(|g| g.rows[0][0].as_deref() == Some("1"))))
                && begin.elapsed() < Duration::from_secs(8),
            "cancel timed out or returned unexpected rows"
        );
        db.execute("CREATE TABLE zt_unkeyed (name VARCHAR(10))")
            .await
            .unwrap();
        let mut unkeyed = table.clone();
        unkeyed.name = "zt_unkeyed".into();
        let no_key = tables::describe(&mut db, &unkeyed).await.unwrap();
        assert!(!no_key.editable && no_key.insertable);
        assert_eq!(
            tables::edit(
                &mut db,
                &unkeyed,
                &no_key.fields,
                &[Edit {
                    before: None,
                    values: Some(vec![cell(0, "test")])
                }]
            )
            .await
            .unwrap(),
            1
        );
        assert!(
            tables::edit(
                &mut db,
                &unkeyed,
                &no_key.fields,
                &[Edit {
                    before: Some(vec![Some("test".into())]),
                    values: None
                }]
            )
            .await
            .is_err()
        );
        db.execute("DROP TABLE zt_unkeyed").await.unwrap();
        let schema = tables::describe(&mut db, &table).await.unwrap();
        assert!(schema.editable, "{schema:?}");
        let names = schema.fields.clone();
        let text = "中文, ' \n😀 \\N '; DROP TABLE zt_rows; --";
        let create = Edit {
            before: None,
            values: Some(vec![
                cell(0, "9007199254740993"),
                cell(1, text),
                cell(2, "987654321012345.123456"),
            ]),
        };
        assert_eq!(
            tables::edit(&mut db, &table, &names, &[create])
                .await
                .unwrap(),
            1
        );
        let page = Page {
            offset: 0,
            limit: 20,
            filter: "中文".into(),
            sort: Some(0),
            descending: false,
        };
        let first = db
            .rows(&schema.page(engine, &page).unwrap(), 20)
            .await
            .unwrap();
        assert_eq!(
            first.rows[0],
            vec![
                Some("9007199254740993".into()),
                Some(text.into()),
                Some("987654321012345.123456".into())
            ]
        );
        let old = &first.rows[0];
        let mut other = open().await.unwrap();
        assert!(other.console("DELETE FROM zt_rows", false).await.is_err());
        other
            .execute("INSERT INTO zt_rows (id,title) VALUES (2,'second')")
            .await
            .unwrap();
        let second = other
            .rows("SELECT * FROM zt_rows WHERE id=2", 1)
            .await
            .unwrap()
            .rows
            .remove(0);
        assert!(second[2].is_none());
        other
            .execute("UPDATE zt_rows SET title='changed' WHERE id=2")
            .await
            .unwrap();
        assert!(
            tables::edit(
                &mut db,
                &table,
                &names,
                &[change(old, "first"), change(&second, "bad")]
            )
            .await
            .unwrap_err()
            .contains("中止")
        );
        assert_eq!(
            db.rows("SELECT title FROM zt_rows WHERE id<>2", 1)
                .await
                .unwrap()
                .rows[0][0]
                .as_deref(),
            Some(text)
        );
        assert_eq!(
            tables::edit(&mut db, &table, &names, &[change(old, "saved")])
                .await
                .unwrap(),
            1
        );
        let saved = db
            .rows("SELECT * FROM zt_rows WHERE id<>2", 1)
            .await
            .unwrap()
            .rows
            .remove(0);
        assert_eq!(
            tables::edit(
                &mut db,
                &table,
                &names,
                &[Edit {
                    before: Some(saved),
                    values: None
                }]
            )
            .await
            .unwrap(),
            1
        );
        let mut csv = tempfile::NamedTempFile::new().unwrap();
        let example = Edit {
            before: None,
            values: Some(vec![cell(0, "123"), cell(1, text)]),
        };
        tables::edit(&mut db, &table, &names, &[example])
            .await
            .unwrap();
        db.execute("INSERT INTO zt_rows (id,title) VALUES (3,NULL),(4,'')")
            .await
            .unwrap();
        let before = db
            .rows("SELECT * FROM zt_rows ORDER BY id", 10)
            .await
            .unwrap()
            .rows;
        assert_eq!(
            files::csv_out(&mut db, &schema, csv.as_file_mut())
                .await
                .unwrap(),
            4
        );
        let csv_rows = files::decode_csv(csv.reopen().unwrap(), &schema).unwrap();
        db.execute("DELETE FROM zt_rows").await.unwrap();
        assert_eq!(
            files::append(&mut db, &table, &schema, &csv_rows)
                .await
                .unwrap(),
            4
        );
        assert_eq!(
            before,
            db.rows("SELECT * FROM zt_rows ORDER BY id", 10)
                .await
                .unwrap()
                .rows
        );
        assert!(
            files::append(&mut db, &table, &schema, &csv_rows)
                .await
                .is_err()
        );
        table_actions(&mut db, &table, &secure, &credentials, backup).await;
        if !backup {
            db.execute("DROP TABLE zt_rows").await.unwrap();
            return;
        }
        let dump = tempfile::NamedTempFile::new().unwrap();
        files::transfer(&secure, &credentials, false, dump.reopen().unwrap())
            .await
            .unwrap();
        assert!(dump.as_file().metadata().unwrap().len() > 0);
        db.execute("DROP TABLE zt_rows").await.unwrap();
        assert!(tables::catalog(&mut db).await.unwrap().relations.is_empty());
        files::transfer(&secure, &credentials, true, dump.reopen().unwrap())
            .await
            .unwrap();
        assert_eq!(
            before,
            db.rows("SELECT * FROM zt_rows ORDER BY id", 10)
                .await
                .unwrap()
                .rows
        );
        assert_eq!(
            schema.fields,
            tables::describe(&mut db, &table).await.unwrap().fields
        );
        let count = db
            .console("SELECT count(*) FROM zt_rows;", false)
            .await
            .unwrap();
        assert_eq!(count.rows[0][0].as_deref(), Some("4"));
    }
}

async fn table_actions(
    db: &mut Db,
    table: &Table,
    secure: &Profile,
    auth: &Credentials,
    backup: bool,
) {
    use structure::Change;
    let clone = Table {
        schema: table.schema.clone(),
        name: "zt_copy".into(),
    };
    let source = tables::describe(db, table).await.unwrap();
    let stmt = structure::plan(
        db,
        table,
        &source.fields,
        &Change::Clone {
            name: clone.name.clone(),
        },
    )
    .await
    .unwrap();
    db.execute(&stmt).await.unwrap();
    let schema = tables::describe(db, &clone).await.unwrap();
    assert_eq!(schema.fields, source.fields);
    assert!(
        db.rows(&schema.select(db.engine()), 1)
            .await
            .unwrap()
            .rows
            .is_empty()
    );
    let ddl = structure::definition(db, &clone).await.unwrap();
    assert!(ddl.contains("PRIMARY KEY") && ddl.contains("180") && ddl.contains("23,6"));
    db.execute("DROP TABLE zt_copy").await.unwrap();
    db.execute(&ddl).await.unwrap();
    for change in [
        Change::Add {
            name: "备注".into(),
            datatype: "VARCHAR(32)".into(),
            nullable: true,
        },
        Change::Rename {
            column: "备注".into(),
            name: "memo".into(),
        },
        Change::Modify {
            column: "memo".into(),
            datatype: Some("VARCHAR(64)".into()),
            nullable: false,
        },
        Change::Drop {
            column: "memo".into(),
        },
    ] {
        let prior = tables::describe(db, &clone).await.unwrap();
        let sql = structure::plan(db, &clone, &prior.fields, &change)
            .await
            .unwrap();
        db.execute(&sql).await.unwrap();
        assert!(
            structure::plan(db, &clone, &prior.fields, &change)
                .await
                .is_err()
        );
    }
    assert!(
        structure::plan(
            db,
            &clone,
            &schema.fields,
            &Change::Drop {
                column: "id".into()
            }
        )
        .await
        .is_err()
    );
    if db.engine().pg() {
        db.execute("ALTER TABLE zt_copy ADD COLUMN precise numeric")
            .await
            .unwrap();
        let fields = tables::describe(db, &clone).await.unwrap().fields;
        let change = Change::Modify {
            column: "precise".into(),
            datatype: None,
            nullable: false,
        };
        let sql = structure::plan(db, &clone, &fields, &change).await.unwrap();
        assert!(!sql.contains(" TYPE "));
        db.execute(&sql).await.unwrap();
        let next = tables::describe(db, &clone).await.unwrap().fields;
        assert_eq!(next.last().unwrap().kind, "numeric");
        assert!(!next.last().unwrap().nullable);
        db.execute("ALTER TABLE zt_copy DROP COLUMN precise")
            .await
            .unwrap();
    } else {
        db.execute("ALTER TABLE zt_copy ADD COLUMN flagged INTEGER DEFAULT 10 COMMENT 'important'")
            .await
            .unwrap();
        let fields = tables::describe(db, &clone).await.unwrap().fields;
        let change = Change::Modify {
            column: "flagged".into(),
            datatype: Some("INTEGER".into()),
            nullable: false,
        };
        assert!(structure::plan(db, &clone, &fields, &change).await.is_err());
        db.execute("ALTER TABLE zt_copy DROP COLUMN flagged")
            .await
            .unwrap();
    }
    db.execute("INSERT INTO zt_copy (id,title) VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d')")
        .await
        .unwrap();
    let rows = db
        .rows("SELECT * FROM zt_copy ORDER BY id", 10)
        .await
        .unwrap()
        .rows;
    let batch = [
        change(&rows[0], "both"),
        change(&rows[1], "both"),
        Edit {
            before: Some(rows[2].clone()),
            values: None,
        },
        Edit {
            before: Some(rows[3].clone()),
            values: None,
        },
        Edit {
            before: None,
            values: Some(vec![cell(0, "5"), cell(1, "new")]),
        },
    ];
    assert_eq!(
        tables::edit(db, &clone, &schema.fields, &batch)
            .await
            .unwrap(),
        5
    );
    let select = "SELECT id,title FROM zt_copy ORDER BY id";
    let after = db.rows(select, 10).await.unwrap().rows;
    assert_eq!(after.len(), 3);
    assert_eq!(after[0][1].as_deref(), Some("both"));
    assert_eq!(after[1][1].as_deref(), Some("both"));
    assert_eq!(after[2][1].as_deref(), Some("new"));
    if backup {
        let dump = tempfile::NamedTempFile::new().unwrap();
        files::transfer_scope(secure, auth, false, Some(&clone), dump.reopen().unwrap())
            .await
            .unwrap();
        db.execute("DROP TABLE zt_copy").await.unwrap();
        // The unrelated zt_rows still exists. Restoring a full dump here would conflict.
        files::transfer(secure, auth, true, dump.reopen().unwrap())
            .await
            .unwrap();
        assert_eq!(db.rows(select, 10).await.unwrap().rows, after);
    }
    let rename = Change::RenameTable {
        name: "zt_renamed".into(),
    };
    let sql = structure::plan(db, &clone, &schema.fields, &rename)
        .await
        .unwrap();
    db.execute(&sql).await.unwrap();
    assert_eq!(
        db.rows("SELECT id,title FROM zt_renamed ORDER BY id", 10)
            .await
            .unwrap()
            .rows,
        after
    );
    db.execute("DROP TABLE zt_renamed").await.unwrap();
}

pub(super) fn sample_profile() -> Profile {
    Profile {
        environment: None,
        engine: Engine::Postgres,
        host: "localhost".into(),
        name: "测试连接".into(),
        port: 5432,
        database: "demo".into(),
        user: "tester".into(),
        tls: true,
        custom_ca: false,
        tunnel: None,
    }
}

#[tokio::test]
async fn tls_refusal_does_not_send_login_or_fall_back_to_plaintext() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for engine in [Engine::Postgres, Engine::Mysql] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut profile = sample_profile();
        profile.engine = engine;
        profile.host = "127.0.0.1".into();
        profile.port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            if engine.pg() {
                let mut request = [0; 8];
                stream.read_exact(&mut request).await.unwrap();
                assert_eq!(request, [0, 0, 0, 8, 4, 210, 22, 47]);
                stream.write_all(b"N").await.unwrap();
            } else {
                // MySQL protocol 10 greeting without CLIENT_SSL.
                let mut greeting = b"\x0a8.4.0\0\x01\0\0\0abcdefgh\0\x01\x02\x21".to_vec();
                greeting.extend([0; 15]);
                stream
                    .write_all(&(greeting.len() as u32).to_le_bytes())
                    .await
                    .unwrap();
                stream.write_all(&greeting).await.unwrap();
            }
            assert_eq!(stream.read(&mut [0; 8]).await.unwrap(), 0);
            assert!(
                timeout(Duration::from_millis(100), listener.accept())
                    .await
                    .is_err()
            );
        });
        let auth = Credentials {
            password: "fake".into(),
            ca_pem: None,
        };
        let result = timeout(Duration::from_secs(3), Db::open(&profile, &auth))
            .await
            .unwrap();
        let error = result.err().expect("must stop before authentication");
        assert_eq!(error, "tls_unavailable", "{engine:?}");
        timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
    }
}

#[test]
fn ca_is_native_only_and_legacy_profiles_keep_their_settings() {
    let original = json!({"saved":{"id":"old","profile":sample_profile()},"password":"example"});
    assert!(original["saved"]["profile"].get("custom_ca").is_none());
    let mut record: Record = serde_json::from_value(original.clone()).unwrap();
    assert_eq!(json!(record), original);
    let profile = &mut record.saved.profile;
    assert!(profile.tls && !profile.custom_ca);
    profile.custom_ca = true;
    assert!(record.credentials.check(profile).is_err());
    profile.tls = false;
    assert!(profile.validate().is_err());
    profile.tls = true;
    record.credentials.ca_pem = Some("native-only".into());
    assert!(record.credentials.check(profile).is_ok());
    let mut request = json!({"op":"connect","profile":profile,"save":true});
    assert!(serde_json::from_value::<Request>(request.clone()).is_ok());
    request["profile"]["ca_pem"] = json!("untrusted");
    assert!(serde_json::from_value::<Request>(request).is_err());
    assert!(!json!(record.saved).to_string().contains("native-only"));
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::load(dir.path()).unwrap();
    store.records.push(record);
    store.persist().unwrap();
    drop(store);
    let store = Store::load(dir.path()).unwrap();
    let saved = store.get("old").unwrap();
    assert!(saved.saved.profile.custom_ca);
    assert_eq!(saved.credentials.ca_pem.as_deref(), Some("native-only"));
}

#[test]
fn reject_mixed_malformed_or_oversized_ca_input() {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    for input in [
        "",
        "ca.pem",
        "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
        "-----BEGIN CERTIFICATE-----\nZm9v\n-----END CERTIFICATE-----",
    ] {
        std::fs::write(tmp.path(), input).unwrap();
        let error = files::read_ca(tmp.path()).unwrap_err();
        assert!(!error.contains("secret") && !error.contains("ca.pem"));
    }
    tmp.as_file().set_len(256 * 1024 + 1).unwrap();
    assert!(files::read_ca(tmp.path()).unwrap_err().contains("256 KiB"));
}

#[test]
fn saved_login_is_native_and_missing_key_preserves_ciphertext() {
    let dir = tempfile::tempdir().unwrap();
    let secret = profiles::id().unwrap();
    {
        let mut store = Store::load(dir.path()).unwrap();
        store.records.push(Record {
            saved: Saved {
                id: "example".into(),
                profile: sample_profile(),
            },
            credentials: Credentials {
                password: secret.clone(),
                ca_pem: None,
            },
        });
        store.persist().unwrap();
    }
    let path = dir.path().join(crate::vault::DIRECTORY);
    let file = path.join("connections.v1");
    let cipher = std::fs::read(&file).unwrap();
    assert!(!cipher.windows(secret.len()).any(|w| w == secret.as_bytes()));
    {
        let store = Store::load(dir.path()).unwrap();
        let record = store.get("example").unwrap();
        assert!(secret == record.credentials.password);
        assert!(!json!(record.saved).to_string().contains(&secret));
    }
    let key = path.join(crate::vault::KEY);
    std::fs::remove_file(&key).unwrap();
    assert!(Store::load(dir.path()).is_err());
    assert!(!key.exists());
    assert!(std::fs::read(&file).unwrap() == cipher);
}

#[test]
fn reject_invalid_endpoints_and_webview_secrets() {
    let mut p = sample_profile();
    assert!(p.validate().is_ok());
    assert!(json!(p).get("environment").is_none());
    p.environment = Some(profiles::Environment::Production);
    assert!(p.display().starts_with("【生产】"));
    assert_eq!(json!(p)["environment"], "production");
    for db in ["", "-f", "dbname=x", "postgres://other", "dev\nprod"] {
        p.database = db.into();
        assert!(p.validate().is_err());
    }
    p = sample_profile();
    for host in ["", "-h", "/tmp/path", "user@host", "a\nb"] {
        p.host = host.into();
        assert!(p.validate().is_err());
    }
    let mut request = json!({"op":"connect","profile":sample_profile(),"save":false});
    assert!(serde_json::from_value::<Request>(request.clone()).is_ok());
    request["profile"]["password"] = json!("not-allowed");
    assert!(serde_json::from_value::<Request>(request).is_err());
    for request in [
        json!({"op":"test","source":{"kind":"saved","key":"a","profile":sample_profile()}}),
        json!({"op":"enter","ticket":"test","profile":sample_profile(),"save":true}),
        json!({"op":"test","source":{"kind":"draft","profile":sample_profile(),"password":"x"}}),
    ] {
        assert!(serde_json::from_value::<Request>(request).is_err());
    }
    let write = json!({"kind":"sql","text":"DELETE FROM example","write":true});
    assert!(serde_json::from_value::<Job>(write).unwrap().writes());
    let job = json!({"kind":"apply","table":{"schema":"public","name":"orders"},
                   "fields":[{"name":"id","kind":"integer","primary":true,"nullable":false,"generated":false,"default":null}],"edits":[{"before":["1"],"values":null}]});
    assert!(serde_json::from_value::<Job>(job.clone()).unwrap().writes());
    let mut alter = json!({"kind":"alter","table":job["table"], "fields":job["fields"], "change":{"op":"add","name":"memo","datatype":"TEXT","nullable":true}});
    assert!(
        serde_json::from_value::<Job>(alter.clone())
            .unwrap()
            .writes()
    );
    alter["change"]["sql"] = json!("unexpected");
    assert!(serde_json::from_value::<Job>(alter).is_err());
    assert!(
        serde_json::from_value::<Job>(
            json!({"kind":"backup_table","table":job["table"],"path":"a"})
        )
        .is_err()
    );
    assert!(serde_json::from_value::<Job>(json!({"kind":"backup","path":"a"})).is_err());
}

#[test]
fn csv_null_empty_escape_and_invalid_headers() {
    let field = |name: &str| tables::Field {
        name: name.into(),
        kind: "text".into(),
        nullable: true,
        primary: false,
        generated: false,
        default: None,
    };
    let schema = tables::Schema {
        editable: true,
        insertable: true,
        qualified: "test".into(),
        fields: vec![field("id"), field("title")],
    };
    let parse = |text: &str| {
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), text).unwrap();
        files::decode_csv(file.reopen().unwrap(), &schema)
    };
    let rows = parse("title,id\n\\N,1\n,2\n\\\\N,3\n").unwrap();
    assert_eq!(rows[0][0].index, 1);
    assert_eq!(rows[0][0].value, None);
    assert_eq!(rows[1][0].value.as_deref(), Some(""));
    assert_eq!(rows[2][0].value.as_deref(), Some("\\N"));
    for bad in [
        "id,id\n1,2\n",
        "title,bad\nabc,1\n",
        "id,title\n",
        "id,title\n1\n",
    ] {
        assert!(parse(bad).is_err());
    }
}

#[test]
fn sql_console_guards_and_literal_escaping() {
    for safe in [
        "select 1;",
        "SHOW CREATE TABLE items",
        "SELECT 'delete; update' AS note",
        "WITH s AS (SELECT 1) SELECT * FROM s",
    ] {
        assert!(driver::statement(safe, false).is_ok());
    }
    for write in [
        "WITH n AS (DELETE FROM items RETURNING *) SELECT * FROM n",
        "SELECT * INTO new_table FROM old_table",
        "SELECT 1 /*! INTO OUTFILE 'tmp' */",
    ] {
        assert!(driver::statement(write, false).is_err());
    }
    for multiple in [
        "SELECT 1; DROP TABLE t",
        "SELECT 'a;';SELECT 2",
        "SELECT 1 /* ' */; SELECT 2 -- '",
    ] {
        assert!(driver::statement(multiple, true).is_err());
    }
    assert_eq!(Engine::Postgres.ident("a\"b"), "\"a\"\"b\"");
    assert_eq!(Engine::Mysql.ident("a\x60b"), "\x60a\x60\x60b\x60");
    assert_eq!(Engine::Postgres.literal("a'b").unwrap(), "E'a''b'");
    assert_eq!(
        Engine::Mysql.literal("a'b").unwrap(),
        "CONVERT(X'612762' USING utf8mb4)"
    );
}
