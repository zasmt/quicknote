// 设置面板里"录入快捷键"用的纯函数:把一次 keydown 转成 "Ctrl+Alt+N" 这种字符串。
// 只支持字母、数字、F1–F12、空格、方向键作为主键,与 Rust 端 shortcut::parse 的测试对齐。

export interface KeyLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

export type HotkeyResult =
  | { kind: "pending" } // 只按下了修饰键,继续等
  | { kind: "ok"; accelerator: string }
  | { kind: "error"; message: string };

const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "OS"]);

const NAMED_KEYS: Record<string, string> = {
  Space: "Space",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

/** KeyboardEvent.code → 主键名;不支持的返回 null */
export function mainKeyFromCode(code: string): string | null {
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^Digit([0-9])$/.exec(code);
  if (m) return m[1];
  m = /^F([1-9]|1[0-2])$/.exec(code);
  if (m) return `F${m[1]}`;
  return NAMED_KEYS[code] ?? null;
}

export function acceleratorFromKey(e: KeyLike): HotkeyResult {
  if (MODIFIER_KEYS.has(e.key)) return { kind: "pending" };

  const main = mainKeyFromCode(e.code);
  if (!main) return { kind: "error", message: "这个按键不能作为快捷键,请换一个字母、数字或 F1–F12" };

  // 单独的字母或只有 Shift 的组合会吞掉正常输入,必须带 Ctrl / Alt / Win 之一
  if (!e.ctrlKey && !e.altKey && !e.metaKey) {
    return { kind: "error", message: "快捷键必须包含 Ctrl、Alt 或 Win 之一" };
  }

  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Super");
  parts.push(main);
  return { kind: "ok", accelerator: parts.join("+") };
}
