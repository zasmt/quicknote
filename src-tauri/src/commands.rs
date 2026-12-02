//! 暴露给前端的 IPC 命令(设计文档第 8 章)。
//!
//! 全部写成 `async`:Tauri 2 里同步命令跑在主线程,保存大图或带 fsync 的数据库写入
//! 会卡住界面和热键响应;async 命令跑在工作线程上。

use crate::db::{self, Note, NoteMeta};
use crate::error::{Error, Result};
use crate::state::AppState;
use crate::{images, logger, settings, shortcut, window};
use serde::Serialize;
use std::time::Instant;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, State};
use tauri_plugin_autostart::ManagerExt;

/// 保存耗时超过它就写一条警告(设计文档 11.1:单次保存 < 20 ms)
const SLOW_SAVE_MS: f64 = 20.0;

// ───────────────────────── 笔记 ─────────────────────────

#[tauri::command]
pub async fn list_notes(state: State<'_, AppState>) -> Result<Vec<NoteMeta>> {
    let conn = state.db.lock().unwrap();
    db::list_notes(&conn)
}

#[tauri::command]
pub async fn load_note(state: State<'_, AppState>, id: i64) -> Result<Note> {
    let conn = state.db.lock().unwrap();
    db::load_note(&conn, id)
}

/// `id` 为空 = 新建(created_at = updated_at = 现在);否则更新。
#[tauri::command]
pub async fn save_note(
    state: State<'_, AppState>,
    id: Option<i64>,
    title: String,
    content: String,
    color: i64,
) -> Result<NoteMeta> {
    let timer = Instant::now();
    let meta = {
        let mut conn = state.db.lock().unwrap();
        db::save_note(&mut conn, id, &title, &content, color, logger::now_ms())?
    };
    let ms = timer.elapsed().as_secs_f64() * 1000.0;
    if ms >= SLOW_SAVE_MS {
        logger::warn(format!("perf save_ms={ms:.1} (超过 {SLOW_SAVE_MS} ms 目标) bytes={}", content.len()));
    } else if cfg!(debug_assertions) {
        logger::info(format!("perf save_ms={ms:.1} bytes={}", content.len()));
    }
    Ok(meta)
}

/// 只改颜色,不改修改时间。
#[tauri::command]
pub async fn set_color(state: State<'_, AppState>, id: i64, color: i64) -> Result<()> {
    let conn = state.db.lock().unwrap();
    db::set_color(&conn, id, color)
}

#[tauri::command]
pub async fn delete_note(state: State<'_, AppState>, id: i64) -> Result<()> {
    let orphans = {
        let mut conn = state.db.lock().unwrap();
        db::delete_note(&mut conn, id)?
    };
    let removed = images::remove_all(&state.img_dir, &orphans);
    logger::info(format!("已删除记录,清理孤立图片 {removed} 张"));
    Ok(())
}

// ───────────────────────── 图片 ─────────────────────────

#[derive(Serialize)]
pub struct SavedImage {
    pub name: String,
}

/// 前端以**原始二进制**传图片(不用 base64)。图片类型由文件头识别,不依赖前端声明。
#[tauri::command]
pub async fn save_image(state: State<'_, AppState>, request: Request<'_>) -> Result<SavedImage> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("图片数据格式错误".into());
    };
    let name = images::save(&state.img_dir, data)?;
    Ok(SavedImage { name })
}

// ───────────────────────── 设置 ─────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDto {
    pub hotkey: String,
    pub new_on_show: bool,
    pub autostart: bool,
    /// 启动时快捷键注册失败的原因;没有问题时为 null
    pub hotkey_error: Option<String>,
    /// 一次性提示(例如数据库损坏已恢复),取走后不再出现
    pub startup_warning: Option<String>,
    /// 是否该提示"建议开启开机自启"(首次运行且尚未开启)
    pub show_autostart_hint: bool,
}

#[tauri::command]
pub async fn get_settings(app: AppHandle, state: State<'_, AppState>) -> Result<SettingsDto> {
    let autostart = app.autolaunch().is_enabled().unwrap_or(false);
    let (new_on_show, hint_shown) = {
        let conn = state.db.lock().unwrap();
        (settings::new_on_show(&conn), settings::autostart_hint_shown(&conn))
    };
    Ok(SettingsDto {
        hotkey: state.hotkey.lock().unwrap().clone(),
        new_on_show,
        autostart,
        hotkey_error: state.hotkey_error.lock().unwrap().clone(),
        startup_warning: state.startup_warning.lock().unwrap().take(),
        show_autostart_hint: !hint_shown && !autostart,
    })
}

#[tauri::command]
pub async fn set_hotkey(app: AppHandle, accelerator: String) -> Result<()> {
    shortcut::change(&app, &accelerator).map_err(Error::Msg)
}

#[tauri::command]
pub async fn set_new_on_show(state: State<'_, AppState>, value: bool) -> Result<()> {
    let conn = state.db.lock().unwrap();
    settings::set_new_on_show(&conn, value)
}

#[tauri::command]
pub async fn set_autostart(app: AppHandle, value: bool) -> Result<()> {
    let manager = app.autolaunch();
    let result = if value { manager.enable() } else { manager.disable() };
    result.map_err(|e| Error::Msg(format!("设置开机自启失败:{e}")))?;
    logger::info(format!("开机自启已{}", if value { "开启" } else { "关闭" }));
    Ok(())
}

/// 用户看过"建议开启自启"的提示后调用,以后不再提示。
#[tauri::command]
pub async fn dismiss_autostart_hint(state: State<'_, AppState>) -> Result<()> {
    let conn = state.db.lock().unwrap();
    settings::mark_autostart_hint_shown(&conn)
}

// ───────────────────────── 窗口与生命周期 ─────────────────────────

/// 页面加载完毕。普通启动此时显示窗口;`--background` 启动保持隐藏。
#[tauri::command]
pub async fn app_ready(app: AppHandle) {
    window::on_frontend_ready(&app);
}

/// 前端主动要求收起(Esc 等):走与热键相同的"先保存、后隐藏"流程。
#[tauri::command]
pub async fn request_hide(app: AppHandle) {
    window::request_hide(&app);
}

/// 前端在冲刷保存完成后调用,真正隐藏窗口。
#[tauri::command]
pub async fn hide_window(app: AppHandle) {
    window::hide_now(&app);
}

/// 前端保存失败时调用:撤销本次收起,窗口留在屏幕上让用户看到错误。
#[tauri::command]
pub async fn cancel_hide(app: AppHandle) {
    window::cancel_hide(&app);
}

/// 前端在冲刷保存完成后调用,退出进程。
#[tauri::command]
pub async fn quit_app(app: AppHandle) {
    window::quit_now(&app);
}

/// 前端把错误和耗时写进本地日志。**调用方不得传笔记正文。**
#[tauri::command]
pub async fn log_line(level: String, message: String) {
    match level.as_str() {
        "error" => logger::error(format!("[ui] {message}")),
        "warn" => logger::warn(format!("[ui] {message}")),
        _ => logger::info(format!("[ui] {message}")),
    }
}
