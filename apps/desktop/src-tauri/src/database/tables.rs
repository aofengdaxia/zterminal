use super::{
    Engine, Result,
    driver::{Db, Row},
    profiles::valid_label,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Table {
    pub schema: String,
    pub name: String,
}
#[derive(Serialize)]
pub struct Relation {
    #[serde(flatten)]
    pub table: Table,
    pub view: bool,
}
#[derive(Serialize)]
pub struct Catalog {
    pub databases: Vec<String>,
    pub relations: Vec<Relation>,
    pub more: bool,
}
#[derive(Deserialize, Serialize, Debug, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
pub struct Field {
    pub name: String,
    pub kind: String,
    pub nullable: bool,
    pub primary: bool,
    pub generated: bool,
    pub default: Option<String>,
}
#[derive(Serialize, Debug)]
pub struct Schema {
    pub fields: Vec<Field>,
    pub editable: bool,
    pub insertable: bool,
    pub qualified: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Page {
    pub offset: u32,
    pub limit: u16,
    pub filter: String,
    pub sort: Option<usize>,
    pub descending: bool,
}
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Cell {
    pub index: usize,
    pub value: Option<String>,
}
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub before: Option<Row>,
    pub values: Option<Vec<Cell>>,
}

async fn list(db: &mut Db, query: &str) -> Result<Vec<String>> {
    let grid = db.rows(query, 1000).await?;
    Ok(grid
        .rows
        .into_iter()
        .filter_map(|r| r.into_iter().next().flatten())
        .filter(|s| valid_label(s))
        .collect())
}
pub async fn catalog(db: &mut Db) -> Result<Catalog> {
    let pg = db.engine().pg();
    let database_query = if pg {
        "SELECT datname FROM pg_catalog.pg_database WHERE datallowconn AND NOT datistemplate
         AND has_database_privilege(datname,'CONNECT') ORDER BY 1"
    } else {
        "SHOW DATABASES"
    };
    let databases = list(db, database_query).await?;
    let sql = if pg {
        "SELECT table_schema,table_name,table_type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_schema NOT LIKE 'pg_toast%' ORDER BY 1,2"
    } else {
        "SELECT TABLE_SCHEMA,TABLE_NAME,TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY 1,2"
    };
    let grid = db.rows(sql, 5000).await?;
    let mut relations = Vec::new();
    for row in grid.rows {
        if let [Some(schema), Some(name), Some(kind)] = row.as_slice()
            && valid_label(schema)
            && valid_label(name)
        {
            relations.push(Relation {
                table: Table {
                    schema: schema.clone(),
                    name: name.clone(),
                },
                view: kind != "BASE TABLE",
            });
        }
    }
    Ok(Catalog {
        databases,
        relations,
        more: grid.more,
    })
}

pub async fn describe(db: &mut Db, table: &Table) -> Result<Schema> {
    if !valid_label(&table.schema) || !valid_label(&table.name) {
        return Err("对象名称无效。".into());
    }
    let engine = db.engine();
    let s = engine.literal(&table.schema)?;
    let t = engine.literal(&table.name)?;
    let query = if engine.pg() {
        format!("SELECT c.column_name, pg_catalog.format_type(a.atttypid,a.atttypmod), c.is_nullable,
        CASE WHEN EXISTS(SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid=cl.oid AND i.indisprimary AND c.ordinal_position=ANY(i.indkey[0:i.indnkeyatts-1])) THEN 'Y' ELSE 'N' END,
        CASE WHEN c.is_generated='ALWAYS' OR c.identity_generation='ALWAYS' THEN 'Y' ELSE 'N' END, c.column_default,
        CASE WHEN cl.relkind IN ('r','p') THEN 'Y' ELSE 'N' END
        FROM information_schema.columns c JOIN pg_catalog.pg_namespace ns ON ns.nspname=c.table_schema
        JOIN pg_catalog.pg_class cl ON cl.relnamespace=ns.oid AND cl.relname=c.table_name
        JOIN pg_catalog.pg_attribute a ON a.attrelid=cl.oid AND a.attnum=c.ordinal_position AND NOT a.attisdropped
        WHERE c.table_schema={s} AND c.table_name={t} ORDER BY c.ordinal_position")
    } else {
        format!("SELECT c.COLUMN_NAME,c.COLUMN_TYPE,c.IS_NULLABLE,IF(c.COLUMN_KEY='PRI','Y','N'),
        IF(c.GENERATION_EXPRESSION IS NOT NULL AND c.GENERATION_EXPRESSION<>'','Y','N'),c.COLUMN_DEFAULT,
        IF(t.TABLE_TYPE='BASE TABLE' AND t.ENGINE='InnoDB','Y','N')
        FROM information_schema.COLUMNS c JOIN information_schema.TABLES t
        ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME
        WHERE c.TABLE_SCHEMA=DATABASE() AND c.TABLE_SCHEMA={s} AND c.TABLE_NAME={t} ORDER BY c.ORDINAL_POSITION")
    };
    let grid = db.rows(&query, 512).await?;
    if grid.rows.is_empty() || grid.more {
        return Err("对象不可见或字段过多，请刷新对象树。".into());
    }
    let mut fields = vec![];
    let mut editable = true;
    for r in grid.rows {
        let [
            Some(name),
            Some(kind),
            Some(nullable),
            Some(pk),
            Some(generated),
            default,
            Some(base),
        ] = r.as_slice()
        else {
            return Err("字段信息不完整。".into());
        };
        if !valid_label(name) {
            return Err("不支持包含控制字符的字段名。".into());
        }
        let ty = kind.split('(').next().unwrap_or("").to_lowercase();
        editable &= base == "Y"
            && !matches!(
                ty.as_str(),
                "bit"
                    | "binary"
                    | "varbinary"
                    | "blob"
                    | "longblob"
                    | "tinyblob"
                    | "mediumblob"
                    | "geometry"
                    | "bytea"
            );
        fields.push(Field {
            name: name.clone(),
            kind: kind.clone(),
            nullable: nullable == "YES",
            primary: pk == "Y",
            generated: generated == "Y",
            default: default.clone(),
        });
    }
    let insertable = editable;
    editable &= fields.iter().any(|f| f.primary);
    Ok(Schema {
        fields,
        editable,
        insertable,
        qualified: format!(
            "{}.{}",
            engine.ident(&table.schema),
            engine.ident(&table.name)
        ),
    })
}

impl Schema {
    pub fn field_list(&self, e: Engine) -> String {
        self.fields
            .iter()
            .map(|f| e.ident(&f.name))
            .collect::<Vec<_>>()
            .join(",")
    }
    pub fn select(&self, e: Engine) -> String {
        format!("SELECT {} FROM {}", self.field_list(e), self.qualified)
    }
    pub fn page(&self, e: Engine, p: &Page) -> Result<String> {
        if !(1..=200).contains(&p.limit) || p.filter.len() > 256 {
            return Err("请检查每页行数或筛选条件。".into());
        }
        let mut sql = self.select(e);
        if !p.filter.is_empty() {
            let term = e.literal(&p.filter)?;
            let conditions = self.fields.iter().map(|f| {
                let field = e.ident(&f.name);
                if e.pg() {
                    format!("strpos(lower(CAST({field} AS text)),lower({term}))>0")
                } else {
                    format!("LOCATE(lower({term}),lower(CAST({field} AS CHAR CHARACTER SET utf8mb4)))>0")
                }
            }).collect::<Vec<_>>().join(" OR ");
            sql.push_str(&format!(" WHERE {conditions}"));
        }
        let mut order = vec![];
        if let Some(i) = p.sort {
            let f = self.fields.get(i).ok_or("排序字段不存在。")?;
            order.push(format!(
                "{} {}",
                e.ident(&f.name),
                if p.descending { "DESC" } else { "ASC" }
            ));
        }
        order.extend(
            self.fields
                .iter()
                .enumerate()
                .filter(|(i, f)| f.primary && Some(*i) != p.sort)
                .map(|(_, f)| e.ident(&f.name)),
        );
        if !order.is_empty() {
            sql.push_str(&format!(" ORDER BY {}", order.join(",")));
        }
        Ok(format!("{sql} LIMIT {} OFFSET {}", p.limit + 1, p.offset))
    }
    fn predicate(&self, e: Engine, before: &Row) -> Result<String> {
        if before.len() != self.fields.len() {
            return Err(CONFLICT.into());
        }
        let mut keys = vec![];
        for (f, v) in self.fields.iter().zip(before).filter(|(f, _)| f.primary) {
            keys.push(format!(
                "{}={}",
                e.ident(&f.name),
                e.literal(v.as_deref().ok_or(CONFLICT)?)?
            ));
        }
        if keys.is_empty() {
            return Err("缺少主键。".into());
        }
        Ok(keys.join(" AND "))
    }
    fn contents(
        &self,
        e: Engine,
        cells: &[Cell],
        update: bool,
    ) -> Result<(Vec<String>, Vec<String>)> {
        let mut names = vec![];
        let mut values = vec![];
        let mut seen = HashSet::new();
        for c in cells {
            let f = self.fields.get(c.index).ok_or(CONFLICT)?;
            if f.generated || (update && f.primary) || !seen.insert(c.index) {
                return Err("不能更改主键、生成列或重复字段。".into());
            }
            names.push(e.ident(&f.name));
            values.push(match &c.value {
                None => "NULL".into(),
                Some(s) => e.literal(s)?,
            });
        }
        if names.is_empty() {
            return Err("请填写需要提交的字段。".into());
        }
        Ok((names, values))
    }
    pub fn insert(&self, e: Engine, cells: &[Cell]) -> Result<String> {
        let (names, values) = self.contents(e, cells, false)?;
        Ok(format!(
            "INSERT INTO {} ({}) VALUES ({})",
            self.qualified,
            names.join(","),
            values.join(",")
        ))
    }
    async fn apply(&self, db: &mut Db, edit: &Edit) -> Result<()> {
        let e = db.engine();
        let sql = if let Some(before) = &edit.before {
            let key = self.predicate(e, before)?;
            let current = db
                .rows(&format!("{} WHERE {key} FOR UPDATE", self.select(e)), 2)
                .await?;
            if current.binary || current.rows.len() != 1 || current.rows[0] != *before {
                return Err(CONFLICT.into());
            }
            if let Some(changes) = &edit.values {
                let (names, values) = self.contents(e, changes, true)?;
                let set = names
                    .iter()
                    .zip(values)
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>()
                    .join(",");
                format!("UPDATE {} SET {set} WHERE {key}", self.qualified)
            } else {
                format!("DELETE FROM {} WHERE {key}", self.qualified)
            }
        } else {
            self.insert(e, edit.values.as_ref().ok_or(CONFLICT)?)?
        };
        if db.execute(&sql).await? != 1 {
            return Err(CONFLICT.into());
        }
        Ok(())
    }
}
const CONFLICT: &str = "行已被修改、删除或影响行数异常，已中止本次提交。请刷新后核对。";

pub async fn finish(db: &mut Db, result: Result<usize>) -> Result<usize> {
    match result {
        Ok(n) => {
            db.execute("COMMIT")
                .await
                .map_err(|_| "无法确认提交结果，请刷新核对，切勿直接重试。")?;
            Ok(n)
        }
        Err(e) => {
            let _ = db.execute("ROLLBACK").await;
            Err(e)
        }
    }
}
pub async fn edit(db: &mut Db, table: &Table, fields: &[Field], edits: &[Edit]) -> Result<usize> {
    if edits.is_empty() || edits.len() > 200 {
        return Err("每次提交 1–200 行。".into());
    }
    db.execute("START TRANSACTION").await?;
    let result = async {
        let schema = describe(db, table).await?;
        if !schema.insertable
            || (!schema.editable && edits.iter().any(|edit| edit.before.is_some()))
            || schema.fields != fields
        {
            return Err("表结构已变化或不支持安全修改，请刷新。".into());
        }
        for change in edits {
            schema.apply(db, change).await?;
        }
        Ok(edits.len())
    }
    .await;
    finish(db, result).await
}
