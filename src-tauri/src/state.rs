//! 全局共享状态,由 Tauri 的 `manage` 托管,命令里通过 `State<AppState>` 取用。

use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::Mutex;
use std::time::Instant;

pub struct AppState {
    /// 单连接 + WAL(设计文档 6.1)。所有数据库访问都先拿这把锁。
    pub db: Mutex<Connection>,
    pub img_dir: PathBuf,
    /// 当前生效(或最近一次尝试)的快捷键字符串
    pub hotkey: Mutex<String>,
    /// 启动时快捷键注册失败的说明;成功改键后清空
    pub hotkey_error: Mutex<Option<String>>,
    /// 数据库损坏恢复等一次性提示,界面取走后清空
    pub startup_warning: Mutex<Option<String>>,
    /// "收起"请求的代号。每次发起 / 完成 / 取消收起都 +1,
    /// 用来让超时兜底线程知道自己是不是已经过期。
    pub hide_gen: AtomicU64,
    /// 以 `--background` 启动(开机自启):窗口保持隐藏
    pub background: bool,
    /// 进程启动时刻,用来度量冷启动耗时(设计文档 11.1)
    pub started: Instant,
}
