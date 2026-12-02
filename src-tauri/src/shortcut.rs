//! 全局快捷键:解析 / 校验 / 注册 / 切换(设计文档 6.1、6.8、第 10 章)。
//!
//! 注册走系统级 RegisterHotKey(经 global-shortcut 插件,默认带 MOD_NOREPEAT,
//! 按住不放不会连发)。切换时**先注册新键,成功后再注销旧键**,
//! 所以新键被占用时旧键保持可用。

use crate::state::AppState;
use crate::{logger, settings, tray};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut};

/// 解析快捷键字符串并校验:必须含 Ctrl / Alt / Win 之一。
/// 单独的字母或只有 Shift 的组合会吞掉正常输入,一律拒绝。
pub fn parse(accelerator: &str) -> Result<Shortcut, String> {
    let shortcut: Shortcut = accelerator
        .trim()
        .parse()
        .map_err(|e| format!("无法识别的快捷键“{accelerator}”:{e}"))?;
    let required = Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER;
    if !shortcut.mods.intersects(required) {
        return Err("快捷键必须包含 Ctrl、Alt 或 Win 之一".to_owned());
    }
    Ok(shortcut)
}

/// 启动时注册已保存的快捷键。
pub fn register(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    let shortcut = parse(accelerator)?;
    app.global_shortcut()
        .register(shortcut)
        .map_err(|e| format!("快捷键 {accelerator} 注册失败(可能被其他程序占用):{e}"))
}

/// 设置里改键。失败时旧键保持不变,并返回给用户看的原因。
pub fn change(app: &AppHandle, new_accelerator: &str) -> Result<(), String> {
    let new = parse(new_accelerator)?;
    let state = app.state::<AppState>();
    let old_accelerator = state.hotkey.lock().unwrap().clone();
    let old = parse(&old_accelerator).ok();

    if old == Some(new) {
        // 同一个键:若启动时注册失败过,借这次机会重试一下
        if !app.global_shortcut().is_registered(new) {
            register(app, new_accelerator)?;
        }
    } else {
        app.global_shortcut()
            .register(new)
            .map_err(|e| format!("快捷键 {new_accelerator} 注册失败(可能被其他程序占用):{e}"))?;
        if let Some(old) = old {
            if app.global_shortcut().is_registered(old) {
                let _ = app.global_shortcut().unregister(old);
            }
        }
    }

    {
        let conn = state.db.lock().unwrap();
        settings::set_hotkey(&conn, new_accelerator).map_err(|e| e.to_string())?;
    }
    *state.hotkey.lock().unwrap() = new_accelerator.to_owned();
    *state.hotkey_error.lock().unwrap() = None;
    tray::set_hotkey_tooltip(app, new_accelerator);
    logger::info(format!("快捷键已改为 {new_accelerator}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_modifier_combinations() {
        for ok in [
            "Ctrl+Alt+N",
            "ctrl+alt+n",
            "Control+Alt+N",
            "Ctrl+Shift+F2",
            "Alt+Space",
            "Ctrl+1",
            "Super+Z",
            "  Ctrl+Alt+N  ",
        ] {
            assert!(parse(ok).is_ok(), "应接受 {ok:?}:{:?}", parse(ok).err());
        }
    }

    /// 前端 hotkey.ts 能生成的全部主键写法(字母、数字、F1–F12、Space、方向键)
    /// 和修饰键写法(含 Super)都必须能被这里解析,否则录入成功却注册失败。
    #[test]
    fn accepts_everything_the_frontend_can_generate() {
        let mut keys: Vec<String> = ('A'..='Z').map(|c| c.to_string()).collect();
        keys.extend(('0'..='9').map(|c| c.to_string()));
        keys.extend((1..=12).map(|n| format!("F{n}")));
        keys.extend(["Space", "Up", "Down", "Left", "Right"].map(String::from));
        for key in &keys {
            let accel = format!("Ctrl+Alt+{key}");
            assert!(parse(&accel).is_ok(), "应接受 {accel}:{:?}", parse(&accel).err());
        }
        for prefix in ["Ctrl", "Alt", "Super", "Ctrl+Shift", "Alt+Shift", "Ctrl+Alt+Shift+Super"] {
            let accel = format!("{prefix}+Z");
            assert!(parse(&accel).is_ok(), "应接受 {accel}:{:?}", parse(&accel).err());
        }
    }

    #[test]
    fn rejects_combinations_without_ctrl_alt_or_win() {
        for bad in ["N", "Shift+N", "F5", "Space"] {
            let err = parse(bad).expect_err(bad);
            assert!(err.contains("Ctrl"), "{bad}: {err}");
        }
    }

    #[test]
    fn rejects_garbage() {
        for bad in ["", "   ", "Ctrl+", "Ctrl+Alt+", "Ctrl+Alt+NotAKey", "+++", "Ctrl+Alt+N+M"] {
            assert!(parse(bad).is_err(), "应拒绝 {bad:?}");
        }
    }

    #[test]
    fn equal_for_same_combo_regardless_of_spelling() {
        assert_eq!(parse("Ctrl+Alt+N").unwrap(), parse("control+ALT+n").unwrap());
        assert_ne!(parse("Ctrl+Alt+N").unwrap(), parse("Ctrl+Alt+M").unwrap());
    }
}
