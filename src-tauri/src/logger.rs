//! 极简本地日志(设计文档 11.6)。
//!
//! - 只写文件,不引入 log / tracing 依赖;
//! - 启动时若文件超过 512 KB 就滚动为 `.1`(只保留一份);
//! - 时间用 UTC(带 Z),避免引入时区库;
//! - **绝不记录笔记正文**。调用方只传事件名、耗时、错误说明。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 512 * 1024;
const MAX_LINE_CHARS: usize = 600;

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

/// 当前 UTC 毫秒时间戳。
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn init(dir: &Path) {
    let path = dir.join("quicknote.log");
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > MAX_BYTES {
            let _ = fs::rename(&path, dir.join("quicknote.log.1"));
        }
    }
    let _ = LOG_PATH.set(path);
}

pub fn info(msg: impl AsRef<str>) {
    write("INFO", msg.as_ref());
}

pub fn warn(msg: impl AsRef<str>) {
    write("WARN", msg.as_ref());
}

pub fn error(msg: impl AsRef<str>) {
    write("ERROR", msg.as_ref());
}

fn write(level: &str, msg: &str) {
    let Some(path) = LOG_PATH.get() else { return };
    let line: String = msg.chars().take(MAX_LINE_CHARS).collect::<String>().replace(['\r', '\n'], " ");
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} [{level}] {line}", format_utc(now_ms()));
    }
}

/// 毫秒时间戳 → `yyyy-MM-dd HH:mm:ss.mmmZ`(UTC)。
pub fn format_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}.{millis:03}Z",
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

/// 从 1970-01-01 起的天数 → 公历年月日(Howard Hinnant 的 civil_from_days 算法)。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_utc_epoch_and_known_dates() {
        assert_eq!(format_utc(0), "1970-01-01 00:00:00.000Z");
        // 2026-12-01 14:03:22.123 UTC
        assert_eq!(format_utc(1_796_133_802_123), "2026-12-01 14:03:22.123Z");
        // 闰日
        assert_eq!(format_utc(951_782_400_000), "2000-02-29 00:00:00.000Z");
    }

    #[test]
    fn format_utc_before_epoch() {
        assert_eq!(format_utc(-1), "1969-12-31 23:59:59.999Z");
    }
}
