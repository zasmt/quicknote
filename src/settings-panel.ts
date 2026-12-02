// 设置面板:全局快捷键(录入式)、唤出时新建空白、开机自启(设计文档 6.8)。

import { api, errorMessage, type Settings } from "./api";
import { acceleratorFromKey } from "./hotkey";
import { openModal } from "./ui";

function row(label: string, control: HTMLElement, hint?: HTMLElement): HTMLElement {
  const r = document.createElement("div");
  r.className = "setting-row";
  const l = document.createElement("div");
  l.className = "setting-label";
  l.textContent = label;
  r.append(l, control);
  if (hint) r.append(hint);
  return r;
}

function checkbox(label: string, checked: boolean, onChange: (v: boolean) => Promise<void>, onFail: (m: string) => void): HTMLElement {
  const wrap = document.createElement("label");
  wrap.className = "setting-check";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = checked;
  const span = document.createElement("span");
  span.textContent = label;
  wrap.append(input, span);
  input.addEventListener("change", () => {
    const want = input.checked;
    onChange(want).catch((e) => {
      input.checked = !want; // 失败就还原显示
      onFail(errorMessage(e));
    });
  });
  return wrap;
}

/** 打开设置面板。`onHotkeyChanged` 在快捷键成功更换后调用(让外面清掉"注册失败"的提示)。 */
export function openSettings(initial: Settings, onHotkeyChanged: (accelerator: string) => void): void {
  let current = initial.hotkey;
  let recording = false;

  const box = document.createElement("div");
  const title = document.createElement("h2");
  title.textContent = "设置";

  // ── 快捷键录入 ──
  const hotkeyBtn = document.createElement("button");
  hotkeyBtn.type = "button";
  hotkeyBtn.className = "hotkey-input";
  const hotkeyHint = document.createElement("div");
  hotkeyHint.className = "setting-hint";

  const showHint = (text: string, isError = false) => {
    hotkeyHint.textContent = text;
    hotkeyHint.classList.toggle("error", isError);
  };
  const paintHotkey = () => {
    hotkeyBtn.textContent = recording ? "请按下新的组合键…(Esc 取消)" : current;
    hotkeyBtn.classList.toggle("recording", recording);
  };
  paintHotkey();
  if (initial.hotkeyError) showHint(initial.hotkeyError, true);
  else showHint("点击后按下想用的组合键,必须包含 Ctrl、Alt 或 Win 之一");

  hotkeyBtn.addEventListener("click", () => {
    recording = true;
    paintHotkey();
    hotkeyBtn.focus();
  });
  hotkeyBtn.addEventListener("blur", () => {
    if (recording) {
      recording = false;
      paintHotkey();
    }
  });
  hotkeyBtn.addEventListener("keydown", (e) => {
    if (!recording || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation(); // 不让 Ctrl+N、Esc 等被全局快捷键处理
    if (e.key === "Escape") {
      recording = false;
      paintHotkey();
      return;
    }
    const result = acceleratorFromKey(e);
    if (result.kind === "pending") return;
    if (result.kind === "error") {
      showHint(result.message, true);
      return;
    }
    recording = false;
    paintHotkey();
    api.setHotkey(result.accelerator).then(
      () => {
        current = result.accelerator;
        paintHotkey();
        showHint("已更新", false);
        onHotkeyChanged(result.accelerator);
      },
      (err) => showHint(errorMessage(err), true), // 失败时保留旧键,面板上仍显示旧键
    );
  });

  // ── 开关 ──
  const fail = (m: string) => showHint(m, true);
  const newOnShow = checkbox("唤出时新建空白记录(关闭则继续上次编辑的那条)", initial.newOnShow, (v) => api.setNewOnShow(v), fail);
  const autostart = checkbox("开机自启(登录后在托盘待命,保证重启后第一次也能秒开)", initial.autostart, (v) => api.setAutostart(v), fail);

  const actions = document.createElement("div");
  actions.className = "actions";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = "关闭";
  actions.append(closeBtn);

  box.append(title, row("全局快捷键", hotkeyBtn, hotkeyHint), newOnShow, autostart, actions);
  const close = openModal(box);
  closeBtn.addEventListener("click", () => close());
  closeBtn.focus();
}
