// invoke / 事件的类型化封装(设计文档第 8 章)。时间一律是 UTC 毫秒。

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface NoteMeta {
  id: number;
  title: string;
  color: number;
  createdAt: number;
  updatedAt: number;
}

export interface Note extends NoteMeta {
  /** Tiptap JSON 字符串 */
  content: string;
}

export interface Settings {
  hotkey: string;
  newOnShow: boolean;
  autostart: boolean;
  /** 启动时快捷键注册失败的原因;没有问题时为 null */
  hotkeyError: string | null;
  /** 一次性提示(例如数据库损坏已恢复) */
  startupWarning: string | null;
  /** 是否该提示"建议开启开机自启" */
  showAutostartHint: boolean;
}

export interface SummonPayload {
  fresh: boolean;
  /** Rust 收到唤出请求的 UTC 毫秒,用来算端到端耗时 */
  t0: number;
}

/** invoke 失败时抛出的是 Rust 序列化的中文说明(字符串),这里统一取成文字 */
export function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export const api = {
  listNotes: () => invoke<NoteMeta[]>("list_notes"),
  loadNote: (id: number) => invoke<Note>("load_note", { id }),
  saveNote: (args: { id: number | null; title: string; content: string; color: number }) =>
    invoke<NoteMeta>("save_note", args),
  setColor: (id: number, color: number) => invoke<void>("set_color", { id, color }),
  deleteNote: (id: number) => invoke<void>("delete_note", { id }),
  /** 以原始二进制传输(不用 base64);图片类型由 Rust 按文件头识别 */
  saveImage: (bytes: Uint8Array) => invoke<{ name: string }>("save_image", bytes),

  getSettings: () => invoke<Settings>("get_settings"),
  setHotkey: (accelerator: string) => invoke<void>("set_hotkey", { accelerator }),
  setNewOnShow: (value: boolean) => invoke<void>("set_new_on_show", { value }),
  setAutostart: (value: boolean) => invoke<void>("set_autostart", { value }),
  dismissAutostartHint: () => invoke<void>("dismiss_autostart_hint"),

  appReady: () => invoke<void>("app_ready"),
  requestHide: () => invoke<void>("request_hide"),
  hideWindow: () => invoke<void>("hide_window"),
  cancelHide: () => invoke<void>("cancel_hide"),
  quitApp: () => invoke<void>("quit_app"),

  /** 写本地日志。**不要传笔记正文。** 日志失败不应影响界面,所以吞掉错误 */
  log: (level: "info" | "warn" | "error", message: string) => {
    invoke<void>("log_line", { level, message }).catch(() => {});
  },
};

export const events = {
  onSummon: (cb: (p: SummonPayload) => void): Promise<UnlistenFn> => listen<SummonPayload>("summon", (e) => cb(e.payload)),
  onBeforeHide: (cb: () => void): Promise<UnlistenFn> => listen("before-hide", () => cb()),
  onRequestQuit: (cb: () => void): Promise<UnlistenFn> => listen("request-quit", () => cb()),
  onOpenSettings: (cb: () => void): Promise<UnlistenFn> => listen("open-settings", () => cb()),
};
