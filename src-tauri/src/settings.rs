//! 设置的读写与默认值(设计文档 6.8 / 7.2)。存储在 SQLite 的 settings 表里。
//! 开机自启不在这里:它以系统注册状态为准,由自启插件查询。

use crate::db;
use crate::error::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

pub const DEFAULT_HOTKEY: &str = "Ctrl+Alt+N";

mod key {
    pub const HOTKEY: &str = "hotkey";
    pub const NEW_ON_SHOW: &str = "new_on_show";
    pub const WINDOW_STATE: &str = "window_state";
    pub const AUTOSTART_HINT_SHOWN: &str = "autostart_hint_shown";
}

pub fn hotkey(conn: &Connection) -> String {
    db::get_setting(conn, key::HOTKEY)
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_HOTKEY.to_owned())
}

pub fn set_hotkey(conn: &Connection, accelerator: &str) -> Result<()> {
    db::set_setting(conn, key::HOTKEY, accelerator)
}

/// 唤出时是否新建空白记录。默认开。
pub fn new_on_show(conn: &Connection) -> bool {
    db::get_setting(conn, key::NEW_ON_SHOW)
        .ok()
        .flatten()
        .map(|v| v != "0")
        .unwrap_or(true)
}

pub fn set_new_on_show(conn: &Connection, value: bool) -> Result<()> {
    db::set_setting(conn, key::NEW_ON_SHOW, if value { "1" } else { "0" })
}

/// 是否已经给过"建议开启开机自启"的提示
pub fn autostart_hint_shown(conn: &Connection) -> bool {
    db::get_setting(conn, key::AUTOSTART_HINT_SHOWN)
        .ok()
        .flatten()
        .is_some()
}

pub fn mark_autostart_hint_shown(conn: &Connection) -> Result<()> {
    db::set_setting(conn, key::AUTOSTART_HINT_SHOWN, "1")
}

/// 窗口位置与大小。位置是物理像素(屏幕坐标),尺寸是逻辑像素(与 DPI 无关)。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: f64,
    pub height: f64,
}

pub fn window_state(conn: &Connection) -> Option<WindowState> {
    let raw = db::get_setting(conn, key::WINDOW_STATE).ok().flatten()?;
    let state: WindowState = serde_json::from_str(&raw).ok()?;
    // 尺寸明显不合理的存档(例如被最小化时存下的)直接丢弃
    (state.width >= 200.0 && state.height >= 150.0).then_some(state)
}

pub fn save_window_state(conn: &Connection, state: &WindowState) -> Result<()> {
    let raw = serde_json::to_string(state).map_err(|e| e.to_string())?;
    db::set_setting(conn, key::WINDOW_STATE, &raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        db::migrate(&mut conn, None).unwrap();
        conn
    }

    #[test]
    fn defaults() {
        let conn = mem();
        assert_eq!(hotkey(&conn), "Ctrl+Alt+N");
        assert!(new_on_show(&conn), "默认唤出时新建空白");
        assert!(!autostart_hint_shown(&conn));
        assert!(window_state(&conn).is_none());
    }

    #[test]
    fn roundtrip() {
        let conn = mem();
        set_hotkey(&conn, "Ctrl+Shift+F2").unwrap();
        assert_eq!(hotkey(&conn), "Ctrl+Shift+F2");
        set_new_on_show(&conn, false).unwrap();
        assert!(!new_on_show(&conn));
        set_new_on_show(&conn, true).unwrap();
        assert!(new_on_show(&conn));
        mark_autostart_hint_shown(&conn).unwrap();
        assert!(autostart_hint_shown(&conn));
    }

    #[test]
    fn blank_hotkey_falls_back_to_default() {
        let conn = mem();
        set_hotkey(&conn, "   ").unwrap();
        assert_eq!(hotkey(&conn), DEFAULT_HOTKEY);
    }

    #[test]
    fn window_state_roundtrip_and_sanity_filter() {
        let conn = mem();
        let s = WindowState { x: -1200, y: 80, width: 720.0, height: 560.0 };
        save_window_state(&conn, &s).unwrap();
        assert_eq!(window_state(&conn), Some(s), "副屏上的负坐标也要原样保存");

        let bad = WindowState { x: 0, y: 0, width: 10.0, height: 10.0 };
        save_window_state(&conn, &bad).unwrap();
        assert_eq!(window_state(&conn), None, "不合理的尺寸被丢弃");

        db::set_setting(&conn, "window_state", "not json").unwrap();
        assert_eq!(window_state(&conn), None);
    }
}
