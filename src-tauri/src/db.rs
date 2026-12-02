//! SQLite 存储层(设计文档第 7 章):打开 / 恢复 / 迁移、笔记 CRUD、设置 KV。
//!
//! 所有时间都是 UTC 毫秒时间戳,由调用方传入(便于测试,也让"一次保存里
//! created_at 与 updated_at 严格相等"成立)。

use crate::error::{Error, Result};
use crate::images;
use crate::logger;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 迁移脚本。下标 i 对应把 `user_version` 从 i 升到 i+1。
/// 以后加表(例如录音附件 attachments,设计文档 7.7)就在末尾追加一项。
const MIGRATIONS: &[&str] = &[
    // v1
    "CREATE TABLE notes (
       id         INTEGER PRIMARY KEY AUTOINCREMENT,
       title      TEXT    NOT NULL DEFAULT '',
       content    TEXT    NOT NULL DEFAULT '',
       color      INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );
     CREATE INDEX idx_notes_updated ON notes(updated_at DESC);
     CREATE TABLE settings (
       key   TEXT PRIMARY KEY,
       value TEXT NOT NULL
     );",
];

pub const LATEST_VERSION: i32 = MIGRATIONS.len() as i32;

/// 色板序号范围:0 = 无颜色,1..=8 为预设色(设计文档 6.6)
pub const MAX_COLOR: i64 = 8;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteMeta {
    pub id: i64,
    pub title: String,
    pub color: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    #[serde(flatten)]
    pub meta: NoteMeta,
    pub content: String,
}

// ───────────────────────── 打开 / 恢复 / 迁移 ─────────────────────────

fn configure(conn: &Connection) -> Result<()> {
    // journal_mode 会返回一行结果,所以要用 _and_check 取走
    conn.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get::<_, String>(0))?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.busy_timeout(Duration::from_millis(2000))?;
    Ok(())
}

/// 打开并做完整性检查。文件不是数据库 / 完整性检查失败都会返回 Err。
fn open_checked(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    configure(&conn)?;
    let verdict: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    if verdict != "ok" {
        return Err(Error::Msg(format!("完整性检查失败:{verdict}")));
    }
    Ok(conn)
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// 打开数据库并迁移到最新版本。
///
/// 如果库文件损坏(设计文档第 10 章):把坏库连同 -wal / -shm 改名为
/// `notes.db.corrupt-<时间>`,优先用 `.bak` 恢复,否则新建空库,
/// 并在返回值的第二项给出一句提示,由界面展示。
pub fn open_or_recover(path: &Path) -> Result<(Connection, Option<String>)> {
    let bak = sidecar(path, ".bak");
    let (mut conn, warning) = match open_checked(path) {
        Ok(conn) => (conn, None),
        Err(first_err) => {
            logger::error(format!("数据库打开/检查失败,尝试恢复:{first_err}"));
            let stamp = logger::now_ms();
            for suffix in ["", "-wal", "-shm"] {
                let from = sidecar(path, suffix);
                if from.exists() {
                    let to = sidecar(path, &format!("{suffix}.corrupt-{stamp}"));
                    // 用 .corrupt-<时间> 作为后缀:notes.db.corrupt-… / notes.db-wal.corrupt-…
                    fs::rename(&from, &to)?;
                }
            }
            let restored = bak.exists() && fs::copy(&bak, path).is_ok();
            let conn = open_checked(path)?;
            let msg = if restored {
                "数据库文件损坏,已从最近一次备份恢复(损坏的文件已改名保留在数据目录)。"
            } else {
                "数据库文件损坏且没有可用备份,已新建空库(损坏的文件已改名保留在数据目录)。"
            };
            (conn, Some(msg.to_owned()))
        }
    };
    migrate(&mut conn, Some(&bak))?;
    Ok((conn, warning))
}

/// 依次执行待迁移脚本,每步在同一事务里更新 `user_version`。
/// 升级已有数据(版本 > 0)之前,先用 `VACUUM INTO` 做一份一致的备份。
pub fn migrate(conn: &mut Connection, backup: Option<&Path>) -> Result<()> {
    let current: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if current > LATEST_VERSION {
        return Err(Error::Msg(format!(
            "数据库版本({current})比本程序支持的({LATEST_VERSION})更新,请升级程序"
        )));
    }
    if current == LATEST_VERSION {
        return Ok(());
    }
    if current > 0 {
        if let Some(bak) = backup {
            let _ = fs::remove_file(bak); // VACUUM INTO 要求目标不存在
            conn.execute("VACUUM INTO ?1", [bak.to_string_lossy().as_ref()])?;
            logger::info(format!("迁移前已备份数据库(v{current})"));
        }
    }
    for version in current..LATEST_VERSION {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATIONS[version as usize])?;
        tx.pragma_update(None, "user_version", version + 1)?;
        tx.commit()?;
        logger::info(format!("数据库迁移到 v{}", version + 1));
    }
    Ok(())
}

// ───────────────────────── 笔记 ─────────────────────────

fn row_to_meta(r: &rusqlite::Row<'_>) -> rusqlite::Result<NoteMeta> {
    Ok(NoteMeta {
        id: r.get(0)?,
        title: r.get(1)?,
        color: r.get(2)?,
        created_at: r.get(3)?,
        updated_at: r.get(4)?,
    })
}

/// 列表只取元数据(不含正文),按修改时间倒序,相同则按 id 倒序。
pub fn list_notes(conn: &Connection) -> Result<Vec<NoteMeta>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, title, color, created_at, updated_at FROM notes ORDER BY updated_at DESC, id DESC",
    )?;
    let rows = stmt.query_map([], row_to_meta)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn load_note(conn: &Connection, id: i64) -> Result<Note> {
    conn.query_row(
        "SELECT id, title, color, created_at, updated_at, content FROM notes WHERE id = ?1",
        [id],
        |r| {
            Ok(Note {
                meta: row_to_meta(r)?,
                content: r.get(5)?,
            })
        },
    )
    .optional()?
    .ok_or(Error::NotFound)
}

/// 保存笔记。
///
/// - `id = None`:新建,`created_at = updated_at = now`;
/// - `id = Some`:更新。**标题和正文都没变时不动 `updated_at`**
///   (规则"改内容才更新修改时间"在这里兜底);`created_at` 永不修改。
pub fn save_note(
    conn: &mut Connection,
    id: Option<i64>,
    title: &str,
    content: &str,
    color: i64,
    now: i64,
) -> Result<NoteMeta> {
    check_color(color)?;
    let tx = conn.transaction()?;
    let meta = match id {
        None => {
            tx.execute(
                "INSERT INTO notes (title, content, color, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
                params![title, content, color, now],
            )?;
            NoteMeta {
                id: tx.last_insert_rowid(),
                title: title.to_owned(),
                color,
                created_at: now,
                updated_at: now,
            }
        }
        Some(id) => {
            let (old_title, old_content, old_color, created_at, old_updated): (String, String, i64, i64, i64) = tx
                .query_row(
                    "SELECT title, content, color, created_at, updated_at FROM notes WHERE id = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?
                .ok_or(Error::NotFound)?;

            let text_changed = old_title != title || old_content != content;
            let updated_at = if text_changed { now } else { old_updated };
            if text_changed || old_color != color {
                tx.execute(
                    "UPDATE notes SET title = ?1, content = ?2, color = ?3, updated_at = ?4 WHERE id = ?5",
                    params![title, content, color, updated_at, id],
                )?;
            }
            NoteMeta {
                id,
                title: title.to_owned(),
                color,
                created_at,
                updated_at,
            }
        }
    };
    tx.commit()?;
    Ok(meta)
}

/// 只改颜色,**不更新 `updated_at`**。
pub fn set_color(conn: &Connection, id: i64, color: i64) -> Result<()> {
    check_color(color)?;
    let changed = conn.execute("UPDATE notes SET color = ?1 WHERE id = ?2", params![color, id])?;
    if changed == 0 {
        return Err(Error::NotFound);
    }
    Ok(())
}

/// 事务内删除一条记录,返回"不再被任何记录引用"的图片文件名,由调用方去删文件。
pub fn delete_note(conn: &mut Connection, id: i64) -> Result<Vec<String>> {
    let tx = conn.transaction()?;
    let content: String = tx
        .query_row("SELECT content FROM notes WHERE id = ?1", [id], |r| r.get(0))
        .optional()?
        .ok_or(Error::NotFound)?;
    tx.execute("DELETE FROM notes WHERE id = ?1", [id])?;

    let mut orphans = Vec::new();
    for name in image_names(&content) {
        // name 已通过白名单(仅十六进制和扩展名),拼进 LIKE 不会含通配符
        let still_used: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM notes WHERE content LIKE '%' || ?1 || '%')",
            [&name],
            |r| r.get(0),
        )?;
        if !still_used {
            orphans.push(name);
        }
    }
    tx.commit()?;
    Ok(orphans)
}

fn check_color(color: i64) -> Result<()> {
    if (0..=MAX_COLOR).contains(&color) {
        Ok(())
    } else {
        Err(Error::Msg(format!("无效的颜色序号:{color}")))
    }
}

/// 从 Tiptap JSON 正文里收集被引用的图片文件名(去重,且只保留通过白名单的)。
/// 正文不是合法 JSON(例如空串)时返回空。
pub fn image_names(content: &str) -> Vec<String> {
    fn walk(v: &serde_json::Value, out: &mut Vec<String>) {
        if v.get("type").and_then(|t| t.as_str()) == Some("image") {
            if let Some(src) = v.pointer("/attrs/src").and_then(|s| s.as_str()) {
                if images::is_valid_name(src) && !out.iter().any(|n| n == src) {
                    out.push(src.to_owned());
                }
            }
        }
        if let Some(children) = v.get("content").and_then(|c| c.as_array()) {
            for child in children {
                walk(child, out);
            }
        }
    }
    let mut out = Vec::new();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(content) {
        walk(&v, &mut out);
    }
    out
}

// ───────────────────────── 设置 KV ─────────────────────────

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const IMG_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png";
    const IMG_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg";

    fn mem() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn, None).unwrap();
        conn
    }

    fn doc_with_images(names: &[&str]) -> String {
        let nodes: Vec<String> = names
            .iter()
            .map(|n| format!(r#"{{"type":"image","attrs":{{"src":"{n}"}}}}"#))
            .collect();
        format!(r#"{{"type":"doc","content":[{}]}}"#, nodes.join(","))
    }

    fn temp_db_path(tag: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("quicknote-dbtest-{tag}-{}-{}", std::process::id(), logger::now_ms()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        (dir.clone(), dir.join("notes.db"))
    }

    // ── 迁移与建表 ──

    #[test]
    fn migrate_creates_schema_and_sets_version() {
        let conn = mem();
        let version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, LATEST_VERSION);
        for table in ["notes", "settings"] {
            let n: i32 = conn
                .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [table], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 1, "{table} 应存在");
        }
        let idx: i32 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_notes_updated'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(idx, 1);
    }

    #[test]
    fn migrate_is_idempotent() {
        let mut conn = mem();
        save_note(&mut conn, None, "t", "c", 0, 1).unwrap();
        migrate(&mut conn, None).unwrap();
        assert_eq!(list_notes(&conn).unwrap().len(), 1, "重复迁移不应清数据");
    }

    #[test]
    fn migrate_refuses_database_from_the_future() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", LATEST_VERSION + 1).unwrap();
        assert!(migrate(&mut conn, None).is_err());
    }

    // ── 时间规则 ──

    #[test]
    fn create_sets_created_equal_updated() {
        let mut conn = mem();
        let m = save_note(&mut conn, None, "标题", "{}", 0, 1000).unwrap();
        assert_eq!((m.created_at, m.updated_at), (1000, 1000));
        let loaded = load_note(&conn, m.id).unwrap();
        assert_eq!((loaded.meta.created_at, loaded.meta.updated_at), (1000, 1000));
        assert_eq!(loaded.content, "{}");
    }

    #[test]
    fn update_keeps_created_and_bumps_updated() {
        let mut conn = mem();
        let m = save_note(&mut conn, None, "a", "c1", 0, 1000).unwrap();
        let m2 = save_note(&mut conn, Some(m.id), "a", "c2", 0, 5000).unwrap();
        assert_eq!(m2.created_at, 1000, "created_at 永不修改");
        assert_eq!(m2.updated_at, 5000);
        let loaded = load_note(&conn, m.id).unwrap();
        assert_eq!((loaded.meta.created_at, loaded.meta.updated_at), (1000, 5000));
        assert_eq!(loaded.content, "c2");
    }

    #[test]
    fn title_change_alone_bumps_updated() {
        let mut conn = mem();
        let m = save_note(&mut conn, None, "a", "c", 0, 1000).unwrap();
        let m2 = save_note(&mut conn, Some(m.id), "b", "c", 0, 2000).unwrap();
        assert_eq!(m2.updated_at, 2000);
    }

    #[test]
    fn saving_identical_content_does_not_touch_updated_at() {
        let mut conn = mem();
        let m = save_note(&mut conn, None, "a", "c", 0, 1000).unwrap();
        let m2 = save_note(&mut conn, Some(m.id), "a", "c", 0, 9999).unwrap();
        assert_eq!(m2.updated_at, 1000);
        assert_eq!(load_note(&conn, m.id).unwrap().meta.updated_at, 1000);
    }

    #[test]
    fn color_change_via_save_does_not_bump_updated() {
        let mut conn = mem();
        let m = save_note(&mut conn, None, "a", "c", 0, 1000).unwrap();
        let m2 = save_note(&mut conn, Some(m.id), "a", "c", 3, 9999).unwrap();
        assert_eq!(m2.color, 3);
        assert_eq!(m2.updated_at, 1000);
        assert_eq!(load_note(&conn, m.id).unwrap().meta.color, 3);
    }

    #[test]
    fn set_color_does_not_change_times() {
        let mut conn = mem();
        let m = save_note(&mut conn, None, "a", "c", 0, 1000).unwrap();
        set_color(&conn, m.id, 5).unwrap();
        let loaded = load_note(&conn, m.id).unwrap();
        assert_eq!(loaded.meta.color, 5);
        assert_eq!((loaded.meta.created_at, loaded.meta.updated_at), (1000, 1000));
    }

    #[test]
    fn color_range_is_validated() {
        let mut conn = mem();
        assert!(save_note(&mut conn, None, "a", "c", 9, 1).is_err());
        assert!(save_note(&mut conn, None, "a", "c", -1, 1).is_err());
        let m = save_note(&mut conn, None, "a", "c", 8, 1).unwrap();
        assert!(set_color(&conn, m.id, 9).is_err());
        assert!(matches!(set_color(&conn, 999, 1), Err(Error::NotFound)));
    }

    #[test]
    fn update_of_missing_note_is_not_found() {
        let mut conn = mem();
        assert!(matches!(save_note(&mut conn, Some(42), "a", "c", 0, 1), Err(Error::NotFound)));
        assert!(matches!(load_note(&conn, 42), Err(Error::NotFound)));
        assert!(matches!(delete_note(&mut conn, 42), Err(Error::NotFound)));
    }

    // ── 列表 ──

    #[test]
    fn list_orders_by_updated_desc_then_id_desc_and_has_no_content() {
        let mut conn = mem();
        let a = save_note(&mut conn, None, "a", "ca", 0, 1000).unwrap();
        let b = save_note(&mut conn, None, "b", "cb", 0, 3000).unwrap();
        let c = save_note(&mut conn, None, "c", "cc", 0, 3000).unwrap();
        let ids: Vec<i64> = list_notes(&conn).unwrap().iter().map(|n| n.id).collect();
        assert_eq!(ids, vec![c.id, b.id, a.id], "时间相同按 id 倒序");
        save_note(&mut conn, Some(a.id), "a", "ca2", 0, 4000).unwrap();
        let ids: Vec<i64> = list_notes(&conn).unwrap().iter().map(|n| n.id).collect();
        assert_eq!(ids[0], a.id, "修改后移到最前");
    }

    #[test]
    fn set_color_keeps_list_order() {
        let mut conn = mem();
        let a = save_note(&mut conn, None, "a", "c", 0, 1000).unwrap();
        let b = save_note(&mut conn, None, "b", "c", 0, 2000).unwrap();
        set_color(&conn, a.id, 4).unwrap();
        let ids: Vec<i64> = list_notes(&conn).unwrap().iter().map(|n| n.id).collect();
        assert_eq!(ids, vec![b.id, a.id], "改色不改顺序");
    }

    // ── 删除与孤立图片 ──

    #[test]
    fn delete_returns_only_unreferenced_images() {
        let mut conn = mem();
        let n1 = save_note(&mut conn, None, "1", &doc_with_images(&[IMG_A, IMG_B]), 0, 1).unwrap();
        let n2 = save_note(&mut conn, None, "2", &doc_with_images(&[IMG_A]), 0, 2).unwrap();

        let orphans = delete_note(&mut conn, n1.id).unwrap();
        assert_eq!(orphans, vec![IMG_B.to_owned()], "IMG_A 仍被 n2 引用");

        let orphans = delete_note(&mut conn, n2.id).unwrap();
        assert_eq!(orphans, vec![IMG_A.to_owned()]);
        assert!(list_notes(&conn).unwrap().is_empty());
    }

    #[test]
    fn delete_ignores_invalid_image_names_in_content() {
        let mut conn = mem();
        let content = r#"{"type":"doc","content":[{"type":"image","attrs":{"src":"../../etc/passwd"}}]}"#;
        let n = save_note(&mut conn, None, "x", content, 0, 1).unwrap();
        assert!(delete_note(&mut conn, n.id).unwrap().is_empty());
    }

    #[test]
    fn image_names_collects_nested_and_dedups() {
        let content = format!(
            r#"{{"type":"doc","content":[
                {{"type":"image","attrs":{{"src":"{IMG_A}"}}}},
                {{"type":"paragraph","content":[{{"type":"text","text":"{IMG_B}"}}]}},
                {{"type":"image","attrs":{{"src":"{IMG_A}"}}}},
                {{"type":"image","attrs":{{"src":"{IMG_B}"}}}}
            ]}}"#
        );
        assert_eq!(image_names(&content), vec![IMG_A.to_owned(), IMG_B.to_owned()]);
        assert!(image_names("").is_empty());
        assert!(image_names("not json").is_empty());
    }

    // ── 设置 ──

    #[test]
    fn settings_roundtrip_and_overwrite() {
        let conn = mem();
        assert_eq!(get_setting(&conn, "hotkey").unwrap(), None);
        set_setting(&conn, "hotkey", "Ctrl+Alt+N").unwrap();
        assert_eq!(get_setting(&conn, "hotkey").unwrap().as_deref(), Some("Ctrl+Alt+N"));
        set_setting(&conn, "hotkey", "Ctrl+Alt+M").unwrap();
        assert_eq!(get_setting(&conn, "hotkey").unwrap().as_deref(), Some("Ctrl+Alt+M"));
    }

    // ── 打开 / 恢复(用真实文件) ──

    #[test]
    fn open_creates_fresh_database_in_wal_mode() {
        let (dir, path) = temp_db_path("fresh");
        let (conn, warning) = open_or_recover(&path).unwrap();
        assert!(warning.is_none());
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        let sync: i64 = conn.query_row("PRAGMA synchronous", [], |r| r.get(0)).unwrap();
        assert_eq!(sync, 2, "synchronous=FULL");
        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_database_is_renamed_and_replaced() {
        let (dir, path) = temp_db_path("corrupt");
        fs::write(&path, b"this is definitely not a sqlite database, just garbage bytes....").unwrap();

        let (mut conn, warning) = open_or_recover(&path).unwrap();
        assert!(warning.unwrap().contains("损坏"));
        // 新库可用
        save_note(&mut conn, None, "ok", "{}", 0, 1).unwrap();
        drop(conn);
        // 坏文件被保留
        let kept: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".corrupt-"))
            .collect();
        assert_eq!(kept.len(), 1, "{kept:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_database_is_restored_from_bak_when_available() {
        let (dir, path) = temp_db_path("restore");
        // 先造一个好库并留下 .bak
        {
            let (mut conn, _) = open_or_recover(&path).unwrap();
            save_note(&mut conn, None, "from-backup", "{}", 0, 1).unwrap();
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)", []).ok();
        }
        fs::copy(&path, sidecar(&path, ".bak")).unwrap();
        // 弄坏主库
        let _ = fs::remove_file(sidecar(&path, "-wal"));
        let _ = fs::remove_file(sidecar(&path, "-shm"));
        fs::write(&path, b"garbage garbage garbage garbage garbage garbage garbage garbage").unwrap();

        let (conn, warning) = open_or_recover(&path).unwrap();
        assert!(warning.unwrap().contains("备份恢复"));
        let titles: Vec<String> = list_notes(&conn).unwrap().into_iter().map(|n| n.title).collect();
        assert_eq!(titles, vec!["from-backup".to_owned()]);
        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }
}
