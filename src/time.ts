// 时间格式化(纯函数,设计文档 6.4 / 6.5)。
// 数据库里存的是 UTC 毫秒时间戳,这里只负责展示为本地时间。

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function hm(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 状态栏用:本地时间 yyyy-MM-dd HH:mm:ss */
export function formatFull(ms: number): string {
  const d = new Date(ms);
  return `${ymd(d)} ${hm(d)}:${pad(d.getSeconds())}`;
}

/** 悬停提示用:ISO 8601,带本地时区偏移与毫秒,如 2026-12-01T14:03:22.123+08:00 */
export function formatIso(ms: number): string {
  const d = new Date(ms);
  const offsetMin = -d.getTimezoneOffset(); // 东八区为 +480
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return (
    `${ymd(d)}T${hm(d)}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/**
 * 列表用的友好时间:
 * 今天 → "今天 HH:mm";昨天 → "昨天 HH:mm";今年 → "MM-dd HH:mm";更早 → "yyyy-MM-dd HH:mm"
 */
export function formatFriendly(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);

  if (ymd(d) === ymd(today)) return `今天 ${hm(d)}`;
  if (ymd(d) === ymd(yesterday)) return `昨天 ${hm(d)}`;
  if (d.getFullYear() === today.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm(d)}`;
  }
  return `${ymd(d)} ${hm(d)}`;
}
