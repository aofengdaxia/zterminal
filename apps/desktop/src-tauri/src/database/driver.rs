//! Short-lived connections and the text protocol preserve decimals, dates and BIGINTs.
use super::{Credentials, Engine, Result, profiles::Profile};
use futures_util::TryStreamExt;
use serde::Serialize;
use sqlx::{
    Column as _, ConnectOptions, Either, Executor, Row as _, ValueRef,
    mysql::{MySqlConnectOptions, MySqlConnection, MySqlSslMode},
    postgres::{PgConnectOptions, PgConnection, PgSslMode},
};
use std::time::Duration;
use tokio::time::timeout;

pub type Row = Vec<Option<String>>;
pub const MAX_BYTES: usize = 4 * 1024 * 1024;
#[derive(Serialize, Default, Debug)]
pub struct Grid {
    pub columns: Vec<String>,
    pub rows: Vec<Row>,
    pub affected: u64,
    pub more: bool,
    pub binary: bool,
}
pub enum Db {
    Pg(Box<PgConnection>),
    My(Box<MySqlConnection>),
}

// SQLx reports an explicit refusal as Tls, but a rustls handshake error
// usually arrives inside Io. Never expose raw alerts, addresses or PEM data.
fn tls_hint(error: &sqlx::Error) -> Option<&'static str> {
    use rustls::{AlertDescription, CertificateError as Cert, Error as Tls};

    const HANDSHAKE: &str = "TLS 握手失败。请核对数据库端口、服务器支持的 TLS 版本和证书配置。";
    let tls = match error {
        sqlx::Error::Tls(e) => {
            // Both drivers use this exact static error when the server rejects TLS.
            if e.to_string() == "server does not support TLS" {
                return Some("tls_unavailable");
            }
            if e.is::<rustls::pki_types::InvalidDnsNameError>() {
                return Some("TLS 主机名无效。请使用数据库域名或 IP，端口请单独填写。");
            }
            match e.downcast_ref::<Tls>() {
                Some(error) => error,
                None => return Some(HANDSHAKE),
            }
        }
        sqlx::Error::Io(e) => e.get_ref()?.downcast_ref::<Tls>()?,
        _ => return None,
    };
    Some(match tls {
        Tls::InvalidCertificate(cert) => match cert {
            Cert::UnknownIssuer => "tls_unknown_issuer",
            Cert::NotValidForName | Cert::NotValidForNameContext { .. } => {
                "TLS 证书与服务器地址不匹配。请填写证书覆盖的数据库域名，使用 IP 时证书须包含该 IP。"
            }
            Cert::Expired | Cert::ExpiredContext { .. } => {
                "TLS 证书已过期。请核对本机时间，并联系管理员更新证书。"
            }
            Cert::NotValidYet | Cert::NotValidYetContext { .. } => {
                "TLS 证书尚未生效。请核对本机时间和证书有效期。"
            }
            Cert::Revoked => "TLS 证书已被吊销，请联系管理员更换证书。",
            _ => "TLS 证书无效。请检查服务器证书链、证书用途及签名。",
        },
        Tls::AlertReceived(AlertDescription::CertificateRequired) => {
            "TLS 服务器要求客户端证书。当前仅支持验证服务器证书，暂不支持双向 TLS。"
        }
        Tls::AlertReceived(AlertDescription::ProtocolVersion) => {
            "TLS 协议版本不兼容。请确认服务器支持 TLS 1.2 或 1.3。"
        }
        _ => HANDSHAKE,
    })
}

fn db_error(err: sqlx::Error) -> String {
    if let sqlx::Error::Database(e) = err {
        if let Some(my) = e.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>() {
            match my.number() {
                1049 => return "数据库不存在，请检查库名或留空后重试。".into(),
                1044 => return "当前账号没有访问该库的权限，请核对库名与授权。".into(),
                1045 => return "认证失败，请核对账号、密码和来源地址授权。".into(),
                1130 => return "数据库未授权当前来源地址，请核对来源地址授权。".into(),
                1040 => return "数据库连接数已满，请稍后重试。".into(),
                _ => (),
            }
        }
        let code = e.code().unwrap_or_default();
        let hint = match code.as_ref() {
            "28P01" | "28000" => "认证失败，请检查账号、密码和来源地址授权",
            "3D000" => "数据库不存在",
            "23505" => "唯一键冲突",
            "23503" => "外键约束冲突",
            "23502" => "必填字段不能为空",
            "23000" => "违反唯一键、非空或外键约束",
            "42501" => "账号无权执行该操作",
            "25006" => "数据库处于只读模式",
            "40001" | "40P01" => "发生并发冲突，请刷新后重试",
            "57014" => "查询已停止或超时",
            "42P01" | "42S02" => "表不存在，请刷新对象树",
            "42601" | "42000" => "SQL 语法错误或权限不足",
            "42703" | "42S22" => "字段不存在",
            _ => "执行失败，请检查库名、字段类型、权限和约束",
        };
        let position = e
            .try_downcast_ref::<sqlx::postgres::PgDatabaseError>()
            .and_then(|pg| match pg.position() {
                Some(sqlx::postgres::PgErrorPosition::Original(i)) => {
                    Some(format!(" · 第 {i} 个字符"))
                }
                _ => None,
            })
            .unwrap_or_default();
        return format!("{hint} · SQLSTATE {code}{position}");
    }
    if let Some(hint) = tls_hint(&err) {
        return hint.into();
    }
    if let sqlx::Error::Io(ref io) = err {
        use std::io::ErrorKind;
        match io.kind() {
            ErrorKind::ConnectionRefused => {
                return "目标端口拒绝连接，请核对端口和数据库监听地址。".into();
            }
            ErrorKind::TimedOut => return "连接超时，请检查网络、端口与来源 IP 白名单。".into(),
            ErrorKind::NetworkUnreachable | ErrorKind::HostUnreachable => {
                return "无法到达数据库，请检查网络或 SSH 隧道。".into();
            }
            _ => (),
        }
    }
    "无法连接数据库或读取结果，请检查地址、端口、白名单与 TLS。若执行了写入，请先核对结果。".into()
}

pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}
impl Engine {
    pub fn pg(self) -> bool {
        matches!(self, Self::Postgres)
    }
    pub fn ident(self, value: &str) -> String {
        let mark = if self.pg() { '"' } else { '\x60' };
        format!(
            "{mark}{}{mark}",
            value.replace(mark, &format!("{mark}{mark}"))
        )
    }
    // Explicit escape strings on Postgres; hex on MySQL, independent of sql_mode.
    pub fn literal(self, value: &str) -> Result<String> {
        if value.contains('\0') || value.len() > MAX_BYTES {
            return Err("不支持含零字节或超过 4 MiB 的字段。".into());
        }
        if self.pg() {
            Ok(format!(
                "E'{}'",
                value.replace('\\', "\\\\").replace('\'', "''")
            ))
        } else {
            Ok(format!(
                "CONVERT(X'{}' USING utf8mb4)",
                hex(value.as_bytes())
            ))
        }
    }
}
fn pg_bytes(row: &sqlx::postgres::PgRow, i: usize) -> Result<&[u8]> {
    row.try_get_raw(i)
        .map_err(db_error)?
        .as_bytes()
        .map_err(|_| "字段读取失败。".into())
}
fn my_bytes(row: &sqlx::mysql::MySqlRow, i: usize) -> Result<&[u8]> {
    row.try_get_unchecked(i).map_err(db_error)
}

impl Db {
    pub async fn open(p: &Profile, credentials: &Credentials) -> Result<Self> {
        credentials.check(p)?;
        let password = &credentials.password;
        let open = async {
            if p.engine.pg() {
                let mut options = PgConnectOptions::new_without_pgpass();
                if let Some(ca) = &credentials.ca_pem {
                    options = options.ssl_root_cert_from_pem(ca.as_bytes().to_vec());
                }
                options
                    .host(&p.host)
                    .port(p.port)
                    .username(&p.user)
                    .password(password)
                    .database(&p.database)
                    .ssl_mode(if p.tls {
                        PgSslMode::VerifyFull
                    } else {
                        PgSslMode::Disable
                    })
                    .application_name("zterminal")
                    .disable_statement_logging()
                    .connect()
                    .await
                    .map(|c| Self::Pg(Box::new(c)))
            } else {
                let mut options = MySqlConnectOptions::new();
                if let Some(ca) = &credentials.ca_pem {
                    options = options.ssl_ca_from_pem(ca.as_bytes().to_vec());
                }
                options
                    .host(&p.host)
                    .port(p.port)
                    .username(&p.user)
                    .password(password)
                    .database(&p.database)
                    .ssl_mode(if p.tls {
                        MySqlSslMode::VerifyIdentity
                    } else {
                        MySqlSslMode::Disabled
                    })
                    .charset("utf8mb4")
                    .pipes_as_concat(false)
                    .timezone(None)
                    .disable_statement_logging()
                    .connect()
                    .await
                    .map(|c| Self::My(Box::new(c)))
            }
        };
        timeout(Duration::from_secs(15), open)
            .await
            .map_err(|_| "数据库连接超时，请检查网络和端口。")?
            .map_err(db_error)
    }
    pub async fn server_version(&mut self) -> Result<String> {
        let sql = if self.engine().pg() {
            "SHOW server_version"
        } else {
            "SELECT VERSION()"
        };
        let result = self.rows(sql, 1).await?;
        let version = result
            .rows
            .first()
            .and_then(|r| r.first())
            .and_then(Option::as_deref)
            .ok_or("没有收到数据库版本信息。")?;
        // Do not relay arbitrary server banners or OS build details.
        Ok(version
            .chars()
            .take(24)
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect())
    }
    pub fn engine(&self) -> Engine {
        match self {
            Self::Pg(_) => Engine::Postgres,
            Self::My(_) => Engine::Mysql,
        }
    }

    pub async fn stream(
        &mut self,
        sql: &str,
        mut visit: impl FnMut(&[String], Row, bool) -> Result<bool> + Send,
    ) -> Result<u64> {
        let mut affected = 0;
        macro_rules! fetch {
            ($conn:expr,$bytes:ident) => {{
                let mut columns: Vec<String> = vec![];
                let mut stream = (&mut **$conn).fetch_many(sql);
                while let Some(reply) = stream.try_next().await.map_err(db_error)? {
                    match reply {
                        Either::Left(done) => affected += done.rows_affected(),
                        Either::Right(row) => {
                            if row.len() > 512 {
                                return Err("结果超过 512 列，请缩小查询范围。".into());
                            }
                            if columns.is_empty() {
                                columns = row.columns().iter().map(|c| c.name().to_owned()).collect();
                            }
                            let mut values = Vec::with_capacity(row.len());
                            let mut binary = false;
                            for i in 0..row.len() {
                                if row.try_get_raw(i).map_err(db_error)?.is_null() {
                                    values.push(None);
                                    continue;
                                }
                                let bytes = $bytes(&row, i)?;
                                if bytes.len() > MAX_BYTES {
                                    return Err("单个字段超过 4 MiB，请改用备份。".into());
                                }
                                let value = match std::str::from_utf8(bytes) {
                                    Ok(s) if !s.contains('\0') => s.to_owned(),
                                    _ => {
                                        binary = true;
                                        format!("0x{}", hex(bytes))
                                    }
                                };
                                values.push(Some(value));
                            }
                            if !visit(&columns, values, binary)? {
                                break;
                            }
                        }
                    }
                }
            }}
        }
        match self {
            Self::Pg(c) => fetch!(c, pg_bytes),
            Self::My(c) => fetch!(c, my_bytes),
        }
        Ok(affected)
    }
    pub async fn rows(&mut self, sql: &str, limit: usize) -> Result<Grid> {
        let mut grid = Grid::default();
        let mut bytes = 0;
        grid.affected = self
            .stream(sql, |columns, row, binary| {
                if grid.columns.is_empty() {
                    grid.columns = columns.to_vec();
                }
                bytes += row
                    .iter()
                    .map(|v| v.as_ref().map_or(4, String::len) + 4)
                    .sum::<usize>();
                if grid.rows.len() >= limit || bytes > MAX_BYTES {
                    if grid.rows.is_empty() {
                        return Err("单行超过 4 MiB，请缩小查询范围。".into());
                    }
                    grid.more = true;
                    return Ok(false);
                }
                grid.binary |= binary;
                grid.rows.push(row);
                Ok(true)
            })
            .await?;
        Ok(grid)
    }
    pub async fn execute(&mut self, sql: &str) -> Result<u64> {
        self.stream(sql, |_, _, _| Ok(true)).await
    }
    pub async fn server_id(&mut self) -> Result<u64> {
        let sql = if self.engine().pg() {
            "SELECT pg_backend_pid()"
        } else {
            "SELECT CONNECTION_ID()"
        };
        self.rows(sql, 1)
            .await?
            .rows
            .first()
            .and_then(|r| r.first()?.as_ref()?.parse().ok())
            .ok_or_else(|| "无法确认数据库会话。".into())
    }
    pub async fn read_only(&mut self) -> Result<()> {
        self.execute("START TRANSACTION READ ONLY").await?;
        Ok(())
    }
    pub async fn console(&mut self, sql: &str, write: bool) -> Result<Grid> {
        let command = statement(sql, write)?;
        if !write {
            self.read_only().await?;
        }
        self.rows(command, 500).await
    }
}

pub async fn cancel(p: &Profile, credentials: &Credentials, pid: u64) -> Result<()> {
    let sql = if p.engine.pg() {
        format!("SELECT pg_cancel_backend({pid})")
    } else {
        format!("KILL QUERY {pid}")
    };
    Db::open(p, credentials).await?.execute(&sql).await?;
    Ok(())
}

// The prefix check improves feedback. Read-only queries also run inside a
// server-side read-only transaction, using the supplied database role.
pub fn statement(sql: &str, write: bool) -> Result<&str> {
    let command = sql
        .trim()
        .strip_suffix(';')
        .unwrap_or_else(|| sql.trim())
        .trim();
    // Accept embedded semicolons only inside simple single-quoted strings.
    // Ambiguous quoting (escapes, comments, dollar quotes) cannot be used
    // to hide a second statement in either engine's text protocol.
    let simple = !command.contains(['\\', '"', '$', '#', '\x60'])
        && !command.contains("--")
        && !command.contains("/*");
    let unquoted = if simple {
        command.split('\'').step_by(2).collect::<Vec<_>>().join(" ")
    } else {
        command.to_owned()
    };
    if command.is_empty()
        || command.len() > 131072
        || unquoted.contains(';')
        || command.contains('\0')
    {
        return Err(
            "请选中一条 SQL 执行，最多 128 KiB。含注释或特殊引号时请去掉内部的分号。".into(),
        );
    }
    if !write {
        let tokens: Vec<_> = unquoted
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_uppercase)
            .collect();
        if !matches!(
            tokens.first().map(String::as_str),
            Some("SELECT" | "WITH" | "EXPLAIN" | "SHOW" | "DESCRIBE" | "DESC" | "VALUES")
        ) || command.contains("/*!")
            || command.contains("/*M!")
            || tokens.iter().enumerate().any(|(i, s)| {
                if i == 1 && tokens[0] == "SHOW" && s == "CREATE" {
                    return false;
                }
                matches!(
                    s.as_str(),
                    "INTO"
                        | "OUTFILE"
                        | "DUMPFILE"
                        | "PROCEDURE"
                        | "CALL"
                        | "LOAD_FILE"
                        | "ANALYZE"
                        | "UPDATE"
                        | "DELETE"
                        | "INSERT"
                        | "CREATE"
                        | "ALTER"
                        | "DROP"
                        | "TRUNCATE"
                        | "REPLACE"
                        | "MERGE"
                        | "COPY"
                        | "SET"
                        | "COMMIT"
                        | "ROLLBACK"
                )
            })
        {
            return Err("只读模式只允许单条查询。变更数据或结构请先开启写入。".into());
        }
    }
    Ok(command)
}
