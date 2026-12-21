//! The renderer sends a structured change. Only this module formats executable DDL.
use super::{
    Db, Engine, Result,
    profiles::valid_label,
    tables::{self, Field, Table},
};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Add {
        name: String,
        datatype: String,
        nullable: bool,
    },
    Rename {
        column: String,
        name: String,
    },
    Modify {
        column: String,
        datatype: Option<String>,
        nullable: bool,
    },
    Drop {
        column: String,
    },
    Clone {
        name: String,
    },
    RenameTable {
        name: String,
    },
}

fn new_name(engine: Engine, name: &str) -> Result<String> {
    if !valid_label(name)
        || name.trim() != name
        || if engine.pg() {
            name.len() > 63
        } else {
            name.chars().count() > 64
        }
    {
        return Err("请检查名称长度、首尾空格及控制字符。".into());
    }
    Ok(engine.ident(name))
}

// No unparsed type suffixes, expressions or default clauses from the webview.
fn column_type(engine: Engine, value: &str) -> Result<String> {
    let invalid = "请选择支持的类型，VARCHAR 长度为 1–16383，DECIMAL 精度为 1–65，小数位为 0–30 且不能大于精度。";
    if matches!(
        value,
        "INTEGER" | "BIGINT" | "SMALLINT" | "TEXT" | "DATE" | "TIMESTAMP" | "BOOLEAN" | "JSON"
    ) || matches!(
        (engine, value),
        (Engine::Mysql, "DATETIME") | (Engine::Postgres, "UUID" | "JSONB" | "TIMESTAMPTZ")
    ) {
        return Ok(value.into());
    }
    if let Some(len) = value
        .strip_prefix("VARCHAR(")
        .and_then(|s| s.strip_suffix(')'))
        .and_then(|n| n.parse::<u16>().ok())
        && (1..=16383).contains(&len)
    {
        return Ok(format!("VARCHAR({len})"));
    }
    if let Some((p, s)) = value
        .strip_prefix("DECIMAL(")
        .and_then(|s| s.strip_suffix(')'))
        .and_then(|s| s.split_once(','))
        && let (Ok(p), Ok(s)) = (p.parse::<u8>(), s.parse::<u8>())
        && (1..=65).contains(&p)
        && s <= 30
        && s <= p
    {
        return Ok(format!("DECIMAL({p},{s})"));
    }
    Err(invalid.into())
}

// A plain pg_dump -t of a partitioned parent would silently omit its child rows.
pub async fn ordinary(db: &mut Db, table: &Table) -> Result<()> {
    let e = db.engine();
    if !valid_label(&table.schema) || !valid_label(&table.name) {
        return Err("对象名称无效。".into());
    }
    let s = e.literal(&table.schema)?;
    let t = e.literal(&table.name)?;
    let query = if e.pg() {
        format!("SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname={s} AND c.relname={t} AND c.relkind='r'
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent=c.oid)")
    } else {
        format!(
            "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_SCHEMA={s} AND TABLE_NAME={t} AND TABLE_TYPE='BASE TABLE'"
        )
    };
    if db.rows(&query, 2).await?.rows.len() != 1 {
        return Err("请选择可访问的普通表。视图或分区父表请使用 SQL 或整库备份。".into());
    }
    Ok(())
}

pub async fn plan(
    db: &mut Db,
    table: &Table,
    expected: &[Field],
    change: &Change,
) -> Result<String> {
    ordinary(db, table).await?;
    let schema = tables::describe(db, table).await?;
    if schema.fields != expected {
        return Err("字段定义已变化，请重新打开表结构再试。".into());
    }
    let e = db.engine();
    let q = &schema.qualified;
    let field = |name: &str| {
        schema
            .fields
            .iter()
            .find(|f| f.name == name)
            .ok_or("字段已不存在，请刷新。")
    };
    let null = |nullable: bool| if nullable { "NULL" } else { "NOT NULL" };
    let clause = match change {
        Change::Clone { name } => {
            let target = format!("{}.{}", e.ident(&table.schema), new_name(e, name)?);
            return Ok(if e.pg() {
                format!("CREATE TABLE {target} (LIKE {q} INCLUDING ALL)")
            } else {
                format!("CREATE TABLE {target} LIKE {q}")
            });
        }
        Change::RenameTable { name } => format!(
            "RENAME TO {}",
            if e.pg() {
                new_name(e, name)?
            } else {
                format!("{}.{}", e.ident(&table.schema), new_name(e, name)?)
            }
        ),
        Change::Add {
            name,
            datatype,
            nullable,
        } => format!(
            "ADD COLUMN {} {} {}",
            new_name(e, name)?,
            column_type(e, datatype)?,
            null(*nullable)
        ),
        Change::Rename { column, name } => {
            field(column)?;
            format!(
                "RENAME COLUMN {} TO {}",
                e.ident(column),
                new_name(e, name)?
            )
        }
        Change::Drop { column } => {
            let f = field(column)?;
            if f.primary || schema.fields.len() == 1 {
                return Err("主键或最后一个字段不能在此删除。".into());
            }
            format!("DROP COLUMN {}", e.ident(column))
        }
        Change::Modify {
            column,
            datatype,
            nullable,
        } => {
            let f = field(column)?;
            if f.primary || f.generated {
                return Err("主键和生成列请使用 SQL 单独处理。".into());
            }
            let name = e.ident(column);
            if e.pg() {
                // Nullability alone must not rewrite an unconstrained numeric or
                // discard a timestamp's precision, time zone or user-defined type.
                let mut clauses = Vec::new();
                if let Some(datatype) = datatype {
                    let kind = column_type(e, datatype)?;
                    clauses.push(format!("ALTER COLUMN {name} TYPE {kind}"));
                }
                if *nullable != f.nullable {
                    let action = if *nullable { "DROP" } else { "SET" };
                    clauses.push(format!("ALTER COLUMN {name} {action} NOT NULL"));
                }
                if clauses.is_empty() {
                    return Err("没有需要执行的字段变更。".into());
                }
                clauses.join(", ")
            } else {
                let kind = column_type(
                    e,
                    datatype
                        .as_deref()
                        .ok_or("MySQL 必须指定完整的字段类型。")?,
                )?;
                // MODIFY replaces the whole definition in MySQL. Refuse to silently
                // discard comments, defaults, attributes or non-default collations.
                let query=format!("SELECT 1 FROM information_schema.COLUMNS c
                    JOIN information_schema.TABLES t USING(TABLE_SCHEMA,TABLE_NAME)
                    WHERE c.TABLE_SCHEMA=DATABASE() AND c.TABLE_NAME={} AND c.COLUMN_NAME={}
                    AND c.EXTRA='' AND c.COLUMN_DEFAULT IS NULL AND c.COLUMN_COMMENT=''
                    AND (c.COLLATION_NAME IS NULL OR c.COLLATION_NAME=t.TABLE_COLLATION)
                    AND c.COLUMN_TYPE NOT LIKE '%unsigned%' AND c.COLUMN_TYPE NOT LIKE '%zerofill%'",
                    e.literal(&table.name)?,e.literal(column)?);
                if db.rows(&query, 1).await?.rows.is_empty() {
                    return Err("该列有额外属性。为保留默认值、注释或排序规则，请复制建表 SQL 后在控制台修改。".into());
                }
                format!("MODIFY COLUMN {name} {kind} {}", null(*nullable))
            }
        }
    };
    Ok(format!("ALTER TABLE {q} {clause}"))
}

pub async fn definition(db: &mut Db, table: &Table) -> Result<String> {
    ordinary(db, table).await?;
    let schema = tables::describe(db, table).await?;
    let q = &schema.qualified;
    if !db.engine().pg() {
        let grid = db.rows(&format!("SHOW CREATE TABLE {q}"), 1).await?;
        return grid
            .rows
            .first()
            .and_then(|row| row.get(1)?.as_ref())
            .map(|sql| format!("{sql};"))
            .ok_or_else(|| "未能读取建表 SQL。".into());
    }
    // PostgreSQL has no SHOW CREATE TABLE. Read server-rendered expressions,
    // exact type modifiers, constraints and independent indexes without a dump client.
    let rel = format!("{}::pg_catalog.regclass", db.engine().literal(q)?);
    let sql=format!("SELECT pg_catalog.quote_ident(a.attname)||' '||
        pg_catalog.format_type(a.atttypid,a.atttypmod)||
        CASE WHEN a.attcollation<>t.typcollation THEN ' COLLATE '||a.attcollation::regcollation::text ELSE '' END||
        CASE WHEN a.attidentity='a' THEN ' GENERATED ALWAYS AS IDENTITY'
             WHEN a.attidentity='d' THEN ' GENERATED BY DEFAULT AS IDENTITY'
             WHEN a.attgenerated='s' THEN ' GENERATED ALWAYS AS ('||pg_catalog.pg_get_expr(d.adbin,d.adrelid)||') STORED'
             WHEN d.adbin IS NOT NULL THEN ' DEFAULT '||pg_catalog.pg_get_expr(d.adbin,d.adrelid) ELSE '' END||
        CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
        LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE a.attrelid={rel} AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum");
    let mut lines = ddl_parts(db, &sql).await?;
    if lines.len() != schema.fields.len() {
        return Err("无法读取全部字段，已停止复制。".into());
    }
    lines.extend(ddl_parts(db,&format!("SELECT 'CONSTRAINT '||pg_catalog.quote_ident(conname)||' '||pg_catalog.pg_get_constraintdef(oid)
        FROM pg_catalog.pg_constraint WHERE conrelid={rel} AND contype IN ('p','u','c','f','x') ORDER BY conname")).await?);
    let mut text = format!("CREATE TABLE {q} (\n  {}\n);", lines.join(",\n  "));
    for index in ddl_parts(db,&format!("SELECT pg_catalog.pg_get_indexdef(i.indexrelid) FROM pg_catalog.pg_index i
        WHERE i.indrelid={rel} AND NOT EXISTS(SELECT FROM pg_catalog.pg_constraint c WHERE c.conindid=i.indexrelid AND c.conrelid=i.indrelid AND c.contype IN ('p','u','x'))
        ORDER BY i.indexrelid")).await?{
        text.push_str(&format!("\n{index};"));
    }
    Ok(text)
}

async fn ddl_parts(db: &mut Db, sql: &str) -> Result<Vec<String>> {
    let grid = db.rows(sql, 1024).await?;
    if grid.more || grid.binary {
        return Err("定义过大或包含二进制信息，请使用表备份。".into());
    }
    grid.rows
        .into_iter()
        .map(|row| {
            row.into_iter()
                .next()
                .flatten()
                .ok_or_else(|| "读取结构失败。".into())
        })
        .collect()
}

#[test]
fn only_literal_types_and_valid_names() {
    for engine in [Engine::Postgres, Engine::Mysql] {
        for invalid in [
            "TEXT DEFAULT 1",
            "VARCHAR(0)",
            "DECIMAL(2,3)",
            "INTEGER;",
            "VARCHAR(12) NOT NULL",
        ] {
            assert!(column_type(engine, invalid).is_err());
        }
        assert_eq!(
            column_type(engine, "DECIMAL(20,5)").unwrap(),
            "DECIMAL(20,5)"
        );
        assert!(new_name(engine, "title\n").is_err());
    }
    assert!(new_name(Engine::Postgres, &"中".repeat(22)).is_err());
}
