// 图片地址映射(设计文档 7.3 / 8.3)。
// 正文 JSON 里只存**文件名**;页面渲染时才映射成 noteimg 协议地址,
// 从页面复制回来时再还原成文件名。

import { convertFileSrc } from "@tauri-apps/api/core";

/** 与 Rust 端 images::is_valid_name 保持一致:32 位小写十六进制 + 白名单扩展名 */
const NAME_RE = /^[0-9a-f]{32}\.(png|jpg|gif|webp|bmp)$/;

export function isImageName(value: string): boolean {
  return NAME_RE.test(value);
}

/** 文件名 → 页面可访问的地址(用 Tauri 提供的函数生成,不要手拼) */
export function urlForName(name: string): string {
  return convertFileSrc(name, "noteimg");
}

/**
 * 地址 → 文件名。只认 noteimg 协议的地址(Windows 上形如 http://noteimg.localhost/<名>),
 * 以及已经是合法文件名的字符串;其他一律返回 null(外链图片就这样被挡在编辑器外)。
 */
export function nameFromUrl(src: string | null | undefined): string | null {
  if (!src) return null;
  if (NAME_RE.test(src)) return src;
  try {
    const url = new URL(src);
    const internal = url.protocol === "noteimg:" || url.hostname === "noteimg.localhost";
    if (!internal) return null;
    const last = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    return NAME_RE.test(last) ? last : null;
  } catch {
    return null;
  }
}
