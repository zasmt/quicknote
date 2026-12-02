import { describe, expect, it } from "vitest";
import { acceleratorFromKey, mainKeyFromCode, type KeyLike } from "./hotkey";

const ev = (over: Partial<KeyLike>): KeyLike => ({
  code: "KeyN",
  key: "n",
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...over,
});

describe("mainKeyFromCode", () => {
  it("字母、数字、F 键、空格、方向键", () => {
    expect(mainKeyFromCode("KeyA")).toBe("A");
    expect(mainKeyFromCode("Digit7")).toBe("7");
    expect(mainKeyFromCode("F1")).toBe("F1");
    expect(mainKeyFromCode("F12")).toBe("F12");
    expect(mainKeyFromCode("Space")).toBe("Space");
    expect(mainKeyFromCode("ArrowUp")).toBe("Up");
    expect(mainKeyFromCode("ArrowRight")).toBe("Right");
  });

  it("不支持的键返回 null", () => {
    for (const code of ["F13", "F0", "Enter", "Tab", "Escape", "Backquote", "Numpad1", "ControlLeft", "", "KeyAB"]) {
      expect(mainKeyFromCode(code), code).toBeNull();
    }
  });
});

describe("acceleratorFromKey", () => {
  it("Ctrl+Alt+N", () => {
    expect(acceleratorFromKey(ev({ ctrlKey: true, altKey: true }))).toEqual({ kind: "ok", accelerator: "Ctrl+Alt+N" });
  });

  it("修饰键顺序固定为 Ctrl, Alt, Shift, Super", () => {
    const r = acceleratorFromKey(ev({ ctrlKey: true, altKey: true, shiftKey: true, metaKey: true, code: "KeyZ", key: "Z" }));
    expect(r).toEqual({ kind: "ok", accelerator: "Ctrl+Alt+Shift+Super+Z" });
  });

  it("只按修饰键 → 继续等待", () => {
    for (const key of ["Control", "Alt", "Shift", "Meta"]) {
      expect(acceleratorFromKey(ev({ key, code: `${key}Left`, ctrlKey: true }))).toEqual({ kind: "pending" });
    }
  });

  it("没有 Ctrl/Alt/Win 一律拒绝", () => {
    expect(acceleratorFromKey(ev({}))).toMatchObject({ kind: "error" });
    expect(acceleratorFromKey(ev({ shiftKey: true }))).toMatchObject({ kind: "error" });
  });

  it("不支持的主键报错", () => {
    expect(acceleratorFromKey(ev({ ctrlKey: true, code: "Enter", key: "Enter" }))).toMatchObject({ kind: "error" });
  });

  it("F 键与方向键", () => {
    expect(acceleratorFromKey(ev({ ctrlKey: true, code: "F5", key: "F5" }))).toEqual({ kind: "ok", accelerator: "Ctrl+F5" });
    expect(acceleratorFromKey(ev({ altKey: true, code: "ArrowDown", key: "ArrowDown" }))).toEqual({
      kind: "ok",
      accelerator: "Alt+Down",
    });
  });
});
