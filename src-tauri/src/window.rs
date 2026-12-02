//! 主窗口的唤出 / 收起 / 位置记忆(设计文档 5.2、6.1、第 10 章)。
//!
//! 窗口只在启动时由配置创建一次(初始隐藏),此后永不销毁:
//! 唤出 = show + 置前 + 聚焦;收起 = 先让前端保存、保存完才 hide。

use crate::settings::{self, WindowState};
use crate::state::AppState;
use crate::logger;
use serde::Serialize;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tauri::window::Color;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Theme, WebviewWindow, Window, WindowEvent,
};

pub const MAIN: &str = "main";

/// 前端没响应 before-hide / request-quit 时的兜底等待
const FALLBACK: Duration = Duration::from_millis(1500);

/// 唤出时是否让前端新建空白草稿
#[derive(Clone, Copy, Debug)]
pub enum Fresh {
    /// 窗口此前是隐藏的,且设置"唤出时新建空白"为开 → 新建
    Auto,
    Always,
    Never,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SummonPayload {
    fresh: bool,
    /// 唤出请求到达时的 UTC 毫秒,前端用它算"到可输入"的端到端耗时
    t0: i64,
}

pub fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN)
}

/// 窗口背景色必须与页面背景一致,否则唤出瞬间会闪白(设计文档 9.4)。
/// 数值与 styles.css 里的 --bg 保持同步。
pub fn background_for(theme: Theme) -> Color {
    match theme {
        Theme::Dark => Color(28, 29, 33, 255),
        _ => Color(253, 253, 251, 255),
    }
}

fn apply_theme(w: &WebviewWindow) {
    let theme = w.theme().unwrap_or(Theme::Light);
    let _ = w.set_background_color(Some(background_for(theme)));
}

/// 窗口隐藏期间让 WebView2 把内存目标降到最低,唤出之前再恢复。
///
/// 常驻托盘意味着 WebView2 的浏览器 / 渲染 / GPU 等进程一直活着,隐藏时它们仍会占着几百 MB 工作集
/// (设计文档 R-5)。`MemoryUsageTargetLevel = Low` 是 WebView2 官方给"窗口不可见"场景的开关,
/// 会让它主动回收内存。页面状态不受影响。
#[cfg(windows)]
fn set_webview_low_memory(w: &WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL};
    use windows_core::Interface;

    let result = w.with_webview(move |platform| unsafe {
        let level = COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL(if low { 1 } else { 0 });
        let applied = platform
            .controller()
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_19>())
            .and_then(|core| core.SetMemoryUsageTargetLevel(level));
        if let Err(e) = applied {
            logger::warn(format!("设置 WebView2 内存目标级别失败:{e}"));
        }
    });
    if let Err(e) = result {
        logger::warn(format!("访问 WebView2 失败:{e}"));
    }
}

#[cfg(not(windows))]
fn set_webview_low_memory(_w: &WebviewWindow, _low: bool) {}

// ───────────────────────── 几何(纯函数,可测) ─────────────────────────

/// 点是否落在以 (mx,my) 为左上角、(mw,mh) 为大小的显示器内。
fn monitor_contains(mx: i32, my: i32, mw: u32, mh: u32, px: i32, py: i32) -> bool {
    px >= mx && px < mx + mw as i32 && py >= my && py < my + mh as i32
}

/// 把 (ww,wh) 大小的窗口居中放进显示器,返回左上角。
fn center_in(mx: i32, my: i32, mw: u32, mh: u32, ww: u32, wh: u32) -> (i32, i32) {
    (
        mx + (mw as i32 - ww as i32) / 2,
        my + (mh as i32 - wh as i32) / 2,
    )
}

/// 窗口顶部中点附近的一个点,用来判断"标题栏是否还在某块屏幕上"。
fn probe_point(x: i32, y: i32, w: u32) -> (i32, i32) {
    (x + w as i32 / 2, y + 16)
}

fn on_any_monitor(w: &WebviewWindow, x: i32, y: i32, width: u32) -> bool {
    let (px, py) = probe_point(x, y, width);
    w.available_monitors()
        .map(|ms| {
            ms.iter().any(|m| {
                let (p, s) = (m.position(), m.size());
                monitor_contains(p.x, p.y, s.width, s.height, px, py)
            })
        })
        // 取不到显示器列表时不要乱动位置
        .unwrap_or(true)
}

/// 居中到鼠标所在的显示器(取不到则用主显示器)。
fn center_on_cursor_monitor(w: &WebviewWindow) {
    let Ok(size) = w.outer_size() else { return };
    let monitors = w.available_monitors().unwrap_or_default();
    let cursor = w.cursor_position().ok();
    let target = cursor
        .and_then(|c| {
            monitors.iter().find(|m| {
                let (p, s) = (m.position(), m.size());
                monitor_contains(p.x, p.y, s.width, s.height, c.x as i32, c.y as i32)
            })
        })
        .cloned()
        .or_else(|| w.primary_monitor().ok().flatten());
    if let Some(m) = target {
        let (p, s) = (m.position(), m.size());
        let (x, y) = center_in(p.x, p.y, s.width, s.height, size.width, size.height);
        let _ = w.set_position(PhysicalPosition::new(x, y));
    }
}

/// 窗口当前不在任何屏幕上(屏幕被拔掉 / 分辨率变了)→ 拉回鼠标所在屏幕。
fn ensure_on_screen(w: &WebviewWindow) {
    let (Ok(pos), Ok(size)) = (w.outer_position(), w.outer_size()) else {
        return;
    };
    if !on_any_monitor(w, pos.x, pos.y, size.width) {
        logger::info("窗口不在任何屏幕内,已居中到鼠标所在屏幕");
        center_on_cursor_monitor(w);
    }
}

fn restore_geometry(app: &AppHandle, w: &WebviewWindow) {
    let saved = {
        let st = app.state::<AppState>();
        let conn = st.db.lock().unwrap();
        settings::window_state(&conn)
    };
    if let Some(s) = saved {
        let _ = w.set_size(LogicalSize::new(s.width, s.height));
    }
    match (saved, w.outer_size()) {
        (Some(s), Ok(size)) if on_any_monitor(w, s.x, s.y, size.width) => {
            let _ = w.set_position(PhysicalPosition::new(s.x, s.y));
        }
        _ => center_on_cursor_monitor(w),
    }
}

fn save_geometry(app: &AppHandle, w: &WebviewWindow) {
    // 最小化时系统会报一个 (-32000,-32000) 的假位置,不能存
    if w.is_minimized().unwrap_or(false) {
        return;
    }
    let (Ok(pos), Ok(size), Ok(scale)) = (w.outer_position(), w.inner_size(), w.scale_factor()) else {
        return;
    };
    let state = WindowState {
        x: pos.x,
        y: pos.y,
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
    };
    let st = app.state::<AppState>();
    let conn = st.db.lock().unwrap();
    let _ = settings::save_window_state(&conn, &state);
}

// ───────────────────────── 生命周期 ─────────────────────────

/// 启动时调用一次(窗口此时仍是隐藏的):背景色、恢复上次的位置和大小。
pub fn init(app: &AppHandle) {
    let Some(w) = main_window(app) else {
        logger::error("找不到主窗口 main");
        return;
    };
    apply_theme(&w);
    restore_geometry(app, &w);
}

/// 前端页面加载完毕后通知 Rust。普通启动此时显示窗口;`--background` 启动则保持隐藏。
pub fn on_frontend_ready(app: &AppHandle) {
    let st = app.state::<AppState>();
    logger::info(format!(
        "perf cold_start_to_page_ready_ms={}",
        st.started.elapsed().as_millis()
    ));
    if !st.background {
        summon(app, Fresh::Never);
    } else if let Some(w) = main_window(app) {
        // --background 启动:窗口一直藏着,从一开始就把内存压低
        set_webview_low_memory(&w, true);
    }
}

/// 唤出主窗口。
pub fn summon(app: &AppHandle, fresh: Fresh) {
    let t0 = logger::now_ms();
    let timer = Instant::now();
    let Some(w) = main_window(app) else { return };
    let st = app.state::<AppState>();
    // 作废尚未完成的"收起"请求,避免刚唤出就被兜底线程收掉
    st.hide_gen.fetch_add(1, Ordering::SeqCst);

    let was_hidden = !w.is_visible().unwrap_or(false);
    if was_hidden {
        ensure_on_screen(&w);
        // 先恢复内存目标,再显示,免得刚显示出来的页面还处在"低内存"状态
        set_webview_low_memory(&w, false);
    }
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    // 窗口拿到焦点不等于 WebView 拿到键盘焦点,输入法要靠后者(风险 R-12)
    let _ = AsRef::<tauri::Webview>::as_ref(&w).set_focus();

    let fresh_now = match fresh {
        Fresh::Always => true,
        Fresh::Never => false,
        Fresh::Auto => was_hidden && settings::new_on_show(&st.db.lock().unwrap()),
    };
    let _ = app.emit_to(MAIN, "summon", SummonPayload { fresh: fresh_now, t0 });
    logger::info(format!(
        "perf summon rust_ms={:.1} was_hidden={was_hidden} fresh={fresh_now}",
        timer.elapsed().as_secs_f64() * 1000.0
    ));
}

/// 全局热键:窗口可见且在前台 → 收起,否则 → 唤出。按"当前状态"切换,幂等。
pub fn toggle(app: &AppHandle) {
    let Some(w) = main_window(app) else { return };
    let visible = w.is_visible().unwrap_or(false);
    let focused = w.is_focused().unwrap_or(false);
    let minimized = w.is_minimized().unwrap_or(false);
    if visible && focused && !minimized {
        request_hide(app);
    } else {
        summon(app, Fresh::Auto);
    }
}

/// 请求收起:先通知前端冲刷保存,前端保存完会调用 `hide_window`。
/// 前端 1.5 s 内没有回应(卡死等)则强制收起。
pub fn request_hide(app: &AppHandle) {
    let st = app.state::<AppState>();
    let generation = st.hide_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let _ = app.emit_to(MAIN, "before-hide", ());
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK);
        if app.state::<AppState>().hide_gen.load(Ordering::SeqCst) == generation {
            logger::warn("前端未在 1.5 s 内响应 before-hide,强制收起");
            hide_now(&app);
        }
    });
}

/// 前端保存失败、不希望窗口被收起时调用(状态栏已提示"保存失败")。
pub fn cancel_hide(app: &AppHandle) {
    app.state::<AppState>().hide_gen.fetch_add(1, Ordering::SeqCst);
}

/// 立即收起(记住位置)。
pub fn hide_now(app: &AppHandle) {
    app.state::<AppState>().hide_gen.fetch_add(1, Ordering::SeqCst);
    if let Some(w) = main_window(app) {
        save_geometry(app, &w);
        let _ = w.hide();
        set_webview_low_memory(&w, true);
    }
}

/// 请求退出:先通知前端冲刷保存,前端保存完会调用 `quit_app`;1.5 s 超时强退。
pub fn request_quit(app: &AppHandle) {
    let _ = app.emit_to(MAIN, "request-quit", ());
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK);
        logger::warn("前端未在 1.5 s 内响应 request-quit,强制退出");
        quit_now(&app);
    });
}

pub fn quit_now(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        save_geometry(app, &w);
    }
    logger::info("退出");
    app.exit(0);
}

pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != MAIN {
        return;
    }
    let app = window.app_handle();
    match event {
        // 关闭按钮 = 收起;真正退出只走托盘菜单(ADR-9)
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            request_hide(app);
        }
        WindowEvent::ThemeChanged(theme) => {
            if let Some(w) = main_window(app) {
                let _ = w.set_background_color(Some(background_for(*theme)));
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monitor_contains_uses_half_open_bounds() {
        assert!(monitor_contains(0, 0, 1920, 1080, 0, 0));
        assert!(monitor_contains(0, 0, 1920, 1080, 1919, 1079));
        assert!(!monitor_contains(0, 0, 1920, 1080, 1920, 500), "右边界不含");
        assert!(!monitor_contains(0, 0, 1920, 1080, 500, 1080), "下边界不含");
        assert!(!monitor_contains(0, 0, 1920, 1080, -1, 0));
    }

    #[test]
    fn secondary_monitor_on_the_left_has_negative_coordinates() {
        // 副屏在主屏左边:原点 (-1920, 0)
        assert!(monitor_contains(-1920, 0, 1920, 1080, -1000, 300));
        assert!(!monitor_contains(0, 0, 1920, 1080, -1000, 300));
    }

    #[test]
    fn center_in_places_window_in_the_middle() {
        assert_eq!(center_in(0, 0, 1920, 1080, 720, 560), (600, 260));
        assert_eq!(center_in(-1920, 0, 1920, 1080, 720, 560), (-1320, 260));
        assert_eq!(center_in(100, 50, 1000, 800, 1000, 800), (100, 50), "窗口与屏幕等大");
    }

    #[test]
    fn probe_point_is_near_top_center() {
        assert_eq!(probe_point(100, 200, 720), (460, 216));
    }

    #[test]
    fn window_hanging_off_the_removed_monitor_is_detected() {
        // 上次在右侧副屏(原点 1920,0),现在副屏被拔掉,只剩主屏
        let (px, py) = probe_point(2500, 100, 720);
        assert!(!monitor_contains(0, 0, 1920, 1080, px, py));
    }
}
