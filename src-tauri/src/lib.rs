//! 速记(QuickNote)—— Tauri 2 + SQLite + Tiptap。设计见 docs/项目文档.md(第三部分)。

mod commands;
mod db;
mod error;
mod images;
mod logger;
mod protocol;
mod settings;
mod shortcut;
mod state;
mod tray;
mod window;

use state::AppState;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::Mutex;
use std::time::Instant;
use tauri::Manager;
use tauri_plugin_global_shortcut::ShortcutState;

/// 开机自启在注册表 `HKCU\...\Run` 里的值名。显式固定,不随 productName 变:
/// 安装包的卸载钩子(installer-hooks.nsh)要按这个名字清理自启项,两边必须一致。
const AUTOSTART_NAME: &str = "QuickNote";

/// 数据目录。默认是 `%LOCALAPPDATA%\com.quicknote.app\`;
/// 设置环境变量 `QUICKNOTE_DATA_DIR` 可以改用别的目录(测试时用,避免碰真实笔记)。
fn resolve_data_dir(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    match std::env::var_os("QUICKNOTE_DATA_DIR") {
        Some(dir) if !dir.is_empty() => Ok(PathBuf::from(dir)),
        _ => Ok(app.path().app_local_data_dir()?),
    }
}

fn setup(app: &mut tauri::App, background: bool, started: Instant) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = resolve_data_dir(app)?;
    let img_dir = data_dir.join("img");
    std::fs::create_dir_all(&img_dir)?;
    logger::init(&data_dir);
    logger::info(format!(
        "启动 v{} background={background} 自定义数据目录={}",
        env!("CARGO_PKG_VERSION"),
        std::env::var_os("QUICKNOTE_DATA_DIR").is_some()
    ));

    let (conn, warning) = db::open_or_recover(&data_dir.join("notes.db"))?;
    let hotkey = settings::hotkey(&conn);

    app.manage(AppState {
        db: Mutex::new(conn),
        img_dir,
        hotkey: Mutex::new(hotkey.clone()),
        hotkey_error: Mutex::new(None),
        startup_warning: Mutex::new(warning),
        hide_gen: AtomicU64::new(0),
        background,
        started,
    });

    let handle = app.handle();
    window::init(handle);

    let hotkey_result = shortcut::register(handle, &hotkey);
    match &hotkey_result {
        Ok(()) => logger::info(format!("全局快捷键 {hotkey} 已注册")),
        Err(e) => {
            logger::warn(e);
            *handle.state::<AppState>().hotkey_error.lock().unwrap() = Some(e.clone());
        }
    }
    tray::build(handle, &hotkey, hotkey_result.is_ok())?;

    logger::info(format!(
        "perf setup_done_ms={}",
        started.elapsed().as_millis()
    ));
    Ok(())
}

pub fn run() {
    let started = Instant::now();
    // 开机自启时带 --background:只驻留托盘,不弹窗
    let background = std::env::args().any(|a| a == "--background");

    tauri::Builder::default()
        // 单实例插件必须最先注册(设计文档 6.1 二次启动)
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            logger::info("检测到二次启动,唤出已有窗口");
            window::summon(app, window::Fresh::Auto);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        window::toggle(app);
                    }
                })
                .build(),
        )
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(AUTOSTART_NAME)
                .arg("--background")
                .build(),
        )
        .register_asynchronous_uri_scheme_protocol("noteimg", protocol::handle)
        .setup(move |app| setup(app, background, started))
        .on_window_event(window::on_window_event)
        .invoke_handler(tauri::generate_handler![
            commands::list_notes,
            commands::load_note,
            commands::save_note,
            commands::set_color,
            commands::delete_note,
            commands::save_image,
            commands::get_settings,
            commands::set_hotkey,
            commands::set_new_on_show,
            commands::set_autostart,
            commands::dismiss_autostart_hint,
            commands::app_ready,
            commands::request_hide,
            commands::hide_window,
            commands::cancel_hide,
            commands::quit_app,
            commands::log_line,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
