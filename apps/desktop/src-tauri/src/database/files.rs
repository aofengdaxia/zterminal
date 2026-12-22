//! Files stay in the native process. Exports are published without replacing
//! existing files; CSV import appends in a single transaction.
use super::{
    Credentials, Db, Engine, Profile, Result, native,
    tables::{self, Cell, Schema, Table},
};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
};
use tauri::WebviewWindow;
use tempfile::NamedTempFile;
use zeroize::Zeroizing;

const IO: &str = "文件读写失败，请检查权限、空间和文件类型。";
const CSV: &str = "无法解析 CSV。请使用带字段名的 UTF-8 文件，各行列数须一致。";
fn source(path: &Path) -> Result<File> {
    let file = crate::local_fs::read_file(path).map_err(|_| IO)?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(IO.into());
    }
    Ok(file)
}
// Reject mixed PEM files (especially client private keys). Only the selected
// certificates, never their original filename, go into the encrypted store.
pub(super) fn read_ca(path: &Path) -> Result<String> {
    use rustls::{
        RootCertStore,
        pki_types::{CertificateDer, pem::PemObject},
    };
    const INVALID: &str = "请选择只含 CA 证书的 PEM 文件，不要选择私钥、客户端密钥包或其他文件。";
    const LIMIT: u64 = 256 * 1024;
    let mut bytes = Zeroizing::new(Vec::new());
    source(path)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| IO)?;
    if bytes.len() as u64 > LIMIT {
        return Err("CA 证书文件不能超过 256 KiB。".into());
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| INVALID)?;
    let mut inside = false;
    let mut count = 0;
    for line in text.lines() {
        match (inside, line) {
            (false, "-----BEGIN CERTIFICATE-----") => inside = true,
            (true, "-----END CERTIFICATE-----") => {
                inside = false;
                count += 1;
            }
            (_, "") => (),
            (true, data)
                if data
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)) => {}
            _ => return Err(INVALID.into()),
        }
    }
    if inside || count == 0 {
        return Err(INVALID.into());
    }
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_slice_iter(&bytes) {
        roots.add(cert.map_err(|_| INVALID)?).map_err(|_| INVALID)?;
    }
    if roots.len() != count {
        return Err(INVALID.into());
    }
    Ok(text.to_owned())
}

fn dest(dir: &Path) -> Result<NamedTempFile> {
    if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Err(IO.into());
    }
    NamedTempFile::new_in(dir).map_err(|_| IO.into())
}
fn publish(tmp: NamedTempFile, dir: &Path, label: &str, ext: &str) -> Result<String> {
    let stem: String = label
        .chars()
        .take(40)
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| IO)?
        .as_secs();
    let name = format!("{stem}-{now}.{ext}");
    tmp.as_file().sync_all().map_err(|_| IO)?;
    tmp.persist_noclobber(dir.join(&name))
        .map_err(|_| "无法保存，请检查目录权限或是否已有同名文件。")?;
    Ok(name)
}
fn csv_value(value: &Option<String>) -> String {
    match value {
        None => "\\N".into(),
        Some(v) if v.starts_with('\\') => format!("\\{v}"),
        Some(v) => v.clone(),
    }
}
pub async fn csv_out(db: &mut Db, schema: &Schema, output: &mut File) -> Result<usize> {
    let mut writer = csv::Writer::from_writer(output);
    writer
        .write_record(schema.fields.iter().map(|f| &f.name))
        .map_err(|_| IO)?;
    let mut count = 0;
    db.stream(&schema.select(db.engine()), |_, row, binary| {
        if binary {
            return Err("表中包含二进制数据，请改用数据库备份。".into());
        }
        writer
            .write_record(row.iter().map(csv_value))
            .map_err(|_| IO)?;
        count += 1;
        Ok(true)
    })
    .await?;
    writer.flush().map_err(|_| IO)?;
    Ok(count)
}
pub async fn export_result(w: &WebviewWindow, grid: &super::driver::Grid) -> Result<Value> {
    if grid.binary || grid.rows.is_empty() {
        return Err("空结果或二进制数据无法导出为 CSV。".into());
    }
    let dir = native::choose(
        w,
        format!(
            "导出已返回的 {} 行查询结果到 CSV，选择保存目录",
            grid.rows.len()
        ),
        true,
    )
    .await?;
    let mut tmp = dest(&dir)?;
    {
        let mut writer = csv::Writer::from_writer(tmp.as_file_mut());
        writer.write_record(&grid.columns).map_err(|_| IO)?;
        for row in &grid.rows {
            writer
                .write_record(row.iter().map(csv_value))
                .map_err(|_| IO)?;
        }
        writer.flush().map_err(|_| IO)?;
    }
    let name = publish(tmp, &dir, "query", "csv")?;
    Ok(json!({"message":format!("已导出 {} 行 · {name}",grid.rows.len())}))
}
pub async fn export(w: &WebviewWindow, db: &mut Db, table: &Table) -> Result<Value> {
    let dir = native::choose(
        w,
        format!(
            "导出 {}.{} 全部数据到 CSV，选择保存目录",
            table.schema, table.name
        ),
        true,
    )
    .await?;
    db.read_only().await?;
    let schema = tables::describe(db, table).await?;
    let mut tmp = dest(&dir)?;
    let n = csv_out(db, &schema, tmp.as_file_mut()).await?;
    let name = publish(tmp, &dir, &table.name, "csv")?;
    Ok(json!({"message":format!("已导出 {n} 行 · {name}")}))
}

pub fn decode_csv(file: File, schema: &Schema) -> Result<Vec<Vec<Cell>>> {
    if !schema.editable {
        return Err("请在有主键、可安全编辑的表中导入。".into());
    }
    const MAX: u64 = 32 * 1024 * 1024;
    let mut bytes = Vec::new();
    file.take(MAX + 1).read_to_end(&mut bytes).map_err(|_| IO)?;
    if bytes.len() as u64 > MAX {
        return Err("CSV 最大 32 MiB，请分批导入。".into());
    }
    let mut reader = csv::Reader::from_reader(bytes.as_slice());
    let mut indices = Vec::new();
    for name in reader.headers().map_err(|_| CSV)? {
        let index = schema
            .fields
            .iter()
            .position(|f| f.name == name)
            .ok_or("CSV 表头包含不存在的字段，请核对列名。")?;
        if indices.contains(&index) {
            return Err("CSV 表头包含重复列。".into());
        }
        indices.push(index);
    }
    let mut rows = vec![];
    for record in reader.records() {
        if rows.len() >= 50000 || (rows.len() + 1) * indices.len() > 500000 {
            return Err("单次导入最多 5 万行、50 万个单元格。".into());
        }
        let record = record.map_err(|_| CSV)?;
        let row = indices
            .iter()
            .zip(&record)
            .filter(|(i, _)| !schema.fields[**i].generated)
            .map(|(&index, v)| Cell {
                index,
                value: if v == "\\N" {
                    None
                } else {
                    Some(if v.starts_with("\\\\") { &v[1..] } else { v }.to_owned())
                },
            })
            .collect::<Vec<_>>();
        if row.is_empty() {
            return Err(CSV.into());
        }
        rows.push(row);
    }
    if rows.is_empty() {
        return Err("CSV 没有数据行。".into());
    }
    Ok(rows)
}
pub async fn append(
    db: &mut Db,
    table: &Table,
    schema: &Schema,
    rows: &[Vec<Cell>],
) -> Result<usize> {
    db.execute("START TRANSACTION").await?;
    let result = async {
        let current = tables::describe(db, table).await?;
        if !current.editable || current.fields != schema.fields {
            return Err("表结构已变更，请重新导入。".into());
        }
        for (i, row) in rows.iter().enumerate() {
            let stmt = current.insert(db.engine(), row)?;
            if db
                .execute(&stmt)
                .await
                .map_err(|e| format!("第 {} 条记录导入失败，已中止。{e}", i + 1))?
                != 1
            {
                return Err("导入影响行数异常。".into());
            }
        }
        Ok(rows.len())
    }
    .await;
    tables::finish(db, result).await
}
pub async fn import(w: &WebviewWindow, db: &mut Db, table: &Table, details: &str) -> Result<Value> {
    let path = native::choose(w, "选择带字段名的 UTF-8 CSV 文件".into(), false).await?;
    let schema = tables::describe(db, table).await?;
    let rows = decode_csv(source(&path)?, &schema)?;
    native::confirm(
        w,
        "追加导入 CSV？",
        format!(
            "{details}\n{}\n目标表 {}\n共 {} 行。按表头匹配，跳过生成列，遇到冲突整批回滚。",
            path.display(),
            schema.qualified,
            rows.len()
        ),
        "确认导入",
    )
    .await?;
    let n = append(db, table, &schema, &rows).await?;
    Ok(json!({"message":format!("已导入 {n} 行。")}))
}

// Only trusted, absolute install locations. Do not invoke a shell or look up
// user-supplied executables in the working directory or PATH.
pub(super) fn tool(name: &str) -> Result<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(test)]
    if let Some(path) = std::env::var_os("ZT_DB_FIXTURES") {
        roots.push(PathBuf::from(path).join("dbtools"));
    }
    #[cfg(unix)]
    for prefix in ["/opt/homebrew", "/usr/local"] {
        for location in [
            "opt/libpq/bin",
            "opt/mysql-client/bin",
            "opt/mysql/bin",
            "mysql/bin",
            "bin",
        ] {
            roots.push(Path::new(prefix).join(location));
        }
        for n in (13..=19).rev() {
            roots.push(Path::new(prefix).join(format!("opt/postgresql@{n}/bin")));
        }
    }
    #[cfg(unix)]
    roots.push("/usr/bin".into());
    #[cfg(windows)]
    {
        // Only the official installation roots. Do not use the Shell PATH,
        // alternate command extensions, the workspace or the current directory.
        if let Some(base) = std::env::var_os("ProgramFiles").map(PathBuf::from)
            && base.is_absolute()
        {
            for version in (13..=19).rev() {
                roots.push(
                    base.join("PostgreSQL")
                        .join(version.to_string())
                        .join("bin"),
                );
            }
            for version in [
                "9.7", "9.6", "9.5", "9.4", "9.3", "9.2", "9.1", "9.0", "8.4", "8.0", "5.7",
            ] {
                roots.push(
                    base.join("MySQL")
                        .join(format!("MySQL Server {version}"))
                        .join("bin"),
                );
            }
        }
    }
    roots
        .into_iter()
        .map(|dir| {
            if cfg!(windows) {
                dir.join(format!("{name}.exe"))
            } else {
                dir.join(name)
            }
        })
        .find(|path| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                path.metadata()
                    .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            }
            #[cfg(windows)]
            {
                crate::local_fs::checked_path(path).is_ok_and(|p| p.is_file())
            }
        })
        .ok_or_else(|| {
            let package = if name.starts_with("pg_") {
                "libpq"
            } else {
                "mysql-client"
            };
            format!("未找到 {name}。请安装与服务器版本兼容的 {package} 客户端工具。")
        })
}
pub async fn transfer(
    p: &Profile,
    credentials: &Credentials,
    restore: bool,
    file: File,
) -> Result<()> {
    transfer_scope(p, credentials, restore, None, file).await
}

pub(super) async fn transfer_scope(
    p: &Profile,
    credentials: &Credentials,
    restore: bool,
    table: Option<&Table>,
    file: File,
) -> Result<()> {
    if let Some(t) = table
        && (restore
            || !super::profiles::valid_label(&t.name)
            || !super::profiles::valid_label(&t.schema)
            || (!p.engine.pg() && (t.schema != p.database || t.name.starts_with('-'))))
    {
        return Err("请核对当前数据库和单表备份名称。".into());
    }
    credentials.check(p)?;
    let password = &credentials.password;
    let pg = p.engine == Engine::Postgres;
    let bin = match (pg, restore) {
        (true, false) => "pg_dump",
        (true, true) => "pg_restore",
        (false, true) => "mysql",
        (false, false) => "mysqldump",
    };
    let program = tool(bin)?;
    let mut cmd = tokio::process::Command::new(&program);
    let private = tempfile::tempdir().map_err(|_| IO)?;
    cmd.kill_on_drop(true)
        .env_clear()
        .env("LC_ALL", "C")
        .current_dir(private.path())
        .env("HOME", private.path());
    #[cfg(unix)]
    cmd.env("PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or(IO)?;
        let path = std::env::join_paths([program.parent().ok_or(IO)?, &root.join("System32")])
            .map_err(|_| IO)?;
        cmd.creation_flags(0x08000000)
            .env("PATH", path)
            .env("SystemRoot", root);
        for key in ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP"] {
            cmd.env(key, private.path());
        }
    }
    let mut auth = NamedTempFile::new_in(private.path()).map_err(|_| IO)?;
    // The tools run with an isolated HOME and cannot rely on the user's
    // ~/.postgresql/root.crt, ~/.my.cnf or any implicit authentication state.
    #[cfg(windows)]
    let ca: Option<PathBuf> = None;
    #[cfg(unix)]
    let ca = [
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/ssl/cert.pem",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/opt/homebrew/etc/ca-certificates/cert.pem",
        "/usr/local/etc/ca-certificates/cert.pem",
    ]
    .into_iter()
    .find(|path| Path::new(path).is_file())
    .map(PathBuf::from);
    // Give each official client the same additional CA as the SQL session.
    // The private temporary directory lives until the child process exits.
    let ca = if let Some(pem) = &credentials.ca_pem {
        let bundle = private.path().join("roots.pem");
        let mut file = File::create_new(&bundle).map_err(|_| IO)?;
        if let Some(path) = ca {
            let mut system = File::open(path).map_err(|_| IO)?;
            std::io::copy(&mut system, &mut file).map_err(|_| IO)?;
        }
        writeln!(file, "\n{pem}").map_err(|_| IO)?;
        Some(bundle)
    } else {
        ca
    };
    if pg {
        if p.tls {
            cmd.env(
                "PGSSLROOTCERT",
                ca.unwrap_or_else(|| PathBuf::from("system")),
            );
        }
        let pass = Zeroizing::new(format!(
            "*:*:*:*:{}\n",
            password.replace('\\', "\\\\").replace(':', "\\:")
        ));
        auth.write_all(pass.as_bytes()).map_err(|_| IO)?;
        cmd.env("PGPASSFILE", auth.path())
            .env("PGSSLMODE", if p.tls { "verify-full" } else { "disable" })
            .env("PGCONNECT_TIMEOUT", "15")
            .arg("--no-password")
            .arg(format!("--host={}", p.host))
            .arg(format!("--port={}", p.port))
            .arg(format!("--username={}", p.user))
            .arg(format!("--dbname={}", p.database));
        if restore {
            cmd.args([
                "--single-transaction",
                "--exit-on-error",
                "--no-owner",
                "--no-privileges",
            ]);
        } else {
            cmd.args(["--format=custom", "--no-owner", "--no-privileges"]);
            if let Some(t) = table {
                // pg_dump interprets -t as a pattern. Quote each component for a literal match.
                cmd.arg("--strict-names").arg(format!(
                    "--table={}.{}",
                    p.engine.ident(&t.schema),
                    p.engine.ident(&t.name)
                ));
            }
        }
    } else {
        let pass = Zeroizing::new(format!(
            "[client]\npassword=\"{}\"\n",
            password.replace('\\', "\\\\").replace('"', "\\\"")
        ));
        auth.write_all(pass.as_bytes()).map_err(|_| IO)?;
        cmd.arg(format!("--defaults-file={}", auth.path().display()))
            .args(["--protocol=TCP", "--default-character-set=utf8mb4"])
            .arg(if p.tls {
                "--ssl-mode=VERIFY_IDENTITY"
            } else {
                "--ssl-mode=DISABLED"
            })
            .arg(format!("--host={}", p.host))
            .arg(format!("--port={}", p.port))
            .arg(format!("--user={}", p.user));
        if p.tls
            && let Some(path) = ca
        {
            let mut flag = std::ffi::OsString::from("--ssl-ca=");
            flag.push(path);
            cmd.arg(flag);
        }
        if restore {
            cmd.args(["--binary-mode", "--local-infile=0", "--batch"]);
        } else {
            cmd.args([
                "--single-transaction",
                "--quick",
                "--no-tablespaces",
                "--hex-blob",
                "--triggers",
                "--set-gtid-purged=OFF",
                "--skip-add-drop-table",
            ]);
            if table.is_none() {
                cmd.args(["--routines", "--events"]);
            }
        }
        cmd.arg(&p.database);
        if let Some(t) = table {
            cmd.arg(&t.name);
        }
    }
    if restore {
        cmd.stdin(file).stdout(Stdio::null());
    } else {
        cmd.stdin(Stdio::null()).stdout(file);
    }
    let status = cmd
        .stderr(Stdio::null())
        .status()
        .await
        .map_err(|_| format!("无法启动 {bin}，请检查安装和执行权限。"))?;
    if !status.success() {
        return Err(format!(
            "{bin} 未完成，请检查客户端版本、TLS、账号权限及文件格式。{}",
            if restore && !pg {
                "MySQL 可能已部分写入，请检查目标库。"
            } else {
                ""
            }
        ));
    }
    Ok(())
}

pub async fn archive(
    w: &WebviewWindow,
    p: &Profile,
    credentials: &Credentials,
    details: &str,
    restore: bool,
    table: Option<&Table>,
) -> Result<Value> {
    let ext = if p.engine.pg() { "dump" } else { "sql" };
    if restore {
        let path = native::choose(w, format!("选择可信的 .{ext} 数据库备份"), false).await?;
        let file = source(&path)?;
        if !file.metadata().is_ok_and(|m| m.len() > 0) {
            return Err("备份文件为空。".into());
        }
        let detail = if p.engine.pg() {
            "使用 pg_restore，恢复失败将回滚。"
        } else {
            "MySQL 结构变更不能整体回滚。失败时可能已部分写入。"
        };
        native::confirm(
            w,
            "恢复备份到空数据库？",
            format!(
                "{details}\n{}\n备份可能包含任意 SQL，只能恢复自己信任的文件。{detail}",
                path.display()
            ),
            "恢复到此库",
        )
        .await?;
        let mut db = Db::open(p, credentials).await?;
        if !tables::catalog(&mut db).await?.relations.is_empty() {
            return Err("该数据库已有表或视图。请新建空库并切换后再恢复。".into());
        }
        transfer(p, credentials, true, file).await?;
        Ok(json!({"message":"恢复完成，请刷新核对表结构与数据。"}))
    } else {
        let label = table.map_or_else(
            || "数据库".to_owned(),
            |t| format!("单表 {}.{}", t.schema, t.name),
        );
        let dir = native::choose(w, format!("{details}\n选择{label}备份的保存目录"), true).await?;
        let tmp = dest(&dir)?;
        transfer_scope(p, credentials, false, table, tmp.reopen().map_err(|_| IO)?).await?;
        if !tmp.as_file().metadata().is_ok_and(|m| m.len() > 0) {
            return Err("备份未产生数据，未发布。".into());
        }
        let stem = table.map_or_else(
            || p.database.clone(),
            |t| format!("{}-{}-{}", p.database, t.schema, t.name),
        );
        let name = publish(tmp, &dir, &stem, ext)?;
        Ok(json!({"message":format!("{label}备份已保存 · {name}")}))
    }
}
