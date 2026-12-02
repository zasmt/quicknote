//! 托盘图标与菜单(设计文档 6.8)。
//!
//! 左键单击 = 唤出(不做切换,避免双击时"显示又隐藏");
//! 菜单:显示 · 新建记录 · 设置… · 退出。

use crate::window::{self, Fresh};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter};

const TRAY_ID: &str = "main";

fn tooltip(hotkey: &str) -> String {
    format!("速记 · 快捷键 {hotkey}")
}

pub fn build(app: &AppHandle, hotkey: &str, hotkey_ok: bool) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示", true, None::<&str>)?;
    let new_note = MenuItem::with_id(app, "new", "新建记录", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "设置…", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &new_note, &settings, &separator, &quit])?;

    let tip = if hotkey_ok {
        tooltip(hotkey)
    } else {
        format!("速记 · 快捷键 {hotkey} 注册失败,请在设置里更换")
    };

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => window::summon(app, Fresh::Never),
            "new" => window::summon(app, Fresh::Always),
            "settings" => {
                window::summon(app, Fresh::Never);
                let _ = app.emit_to(window::MAIN, "open-settings", ());
            }
            "quit" => window::request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                window::summon(tray.app_handle(), Fresh::Auto);
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// 改键成功后更新托盘提示文字。
pub fn set_hotkey_tooltip(app: &AppHandle, hotkey: &str) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip(hotkey)));
    }
}
