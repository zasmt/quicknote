// 轻量 UI 工具:提示条、弹层栈(右键菜单 / 色板 / 确认框 / 设置面板共用)。
// 所有用户内容都用 textContent 写入,不用 innerHTML,避免注入。

import { PALETTE } from "./palette";

const overlayRoot = (): HTMLElement => document.getElementById("overlay-root") as HTMLElement;

// ───────────────────────── 提示条 ─────────────────────────

export type ToastKind = "info" | "warn" | "error";

let toastTimer: number | undefined;

/** 底部居中的提示条。`ms = 0` 表示不自动消失(下一条提示会替换它)。 */
export function toast(message: string, kind: ToastKind = "info", ms = 3500): void {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.dataset.kind = kind;
  el.classList.add("show");
  window.clearTimeout(toastTimer);
  if (ms > 0) {
    toastTimer = window.setTimeout(() => el.classList.remove("show"), ms);
  }
}

// ───────────────────────── 弹层栈 ─────────────────────────

interface Overlay {
  el: HTMLElement;
  close: () => void;
}

const stack: Overlay[] = [];

/** 弹层关闭之后调用(由 main.ts 注册:没有别的控件拿着焦点时,把焦点还给编辑器) */
let afterOverlayClosed: (() => void) | undefined;
export function setAfterOverlayClosed(fn: () => void): void {
  afterOverlayClosed = fn;
}

/** 当前是否有弹层(菜单、对话框、设置面板)打开着 */
export function hasOverlay(): boolean {
  return stack.length > 0;
}

/** 关闭最上面的一层弹层;返回是否真的关了一层(Esc 处理用) */
export function closeTransient(): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  top.close();
  return true;
}

function pushOverlay(el: HTMLElement, onClose?: () => void): () => void {
  const entry: Overlay = {
    el,
    close: () => {
      const i = stack.indexOf(entry);
      if (i >= 0) stack.splice(i, 1);
      el.remove();
      onClose?.();
      afterOverlayClosed?.();
    },
  };
  stack.push(entry);
  overlayRoot().append(el);
  return entry.close;
}

/** 在窗口内把 (x, y) 处的弹层限制在可视范围内 */
function placeAt(el: HTMLElement, x: number, y: number, anchorBottom = false): void {
  const margin = 6;
  const { width, height } = el.getBoundingClientRect();
  let left = Math.min(x, window.innerWidth - width - margin);
  let top = anchorBottom ? y - height - 4 : y;
  top = Math.min(top, window.innerHeight - height - margin);
  left = Math.max(margin, left);
  top = Math.max(margin, top);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

/** 点到弹层外面就关闭(mousedown 捕获阶段,先于其他处理) */
function closeOnOutsideClick(el: HTMLElement, close: () => void): void {
  const handler = (e: MouseEvent) => {
    if (!el.contains(e.target as Node)) {
      document.removeEventListener("mousedown", handler, true);
      close();
    }
  };
  // 下一个 tick 再挂,避免触发它的那次点击立刻把它关掉
  window.setTimeout(() => document.addEventListener("mousedown", handler, true), 0);
}

// ───────────────────────── 色板 ─────────────────────────

/** 一排色块;`selected` 高亮,点击回调序号 */
export function buildSwatches(selected: number, onPick: (index: number) => void): HTMLElement {
  const row = document.createElement("div");
  row.className = "swatches";
  row.setAttribute("role", "radiogroup");
  row.setAttribute("aria-label", "颜色");
  for (const entry of PALETTE) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swatch" + (entry.value === null ? " none" : "") + (entry.index === selected ? " selected" : "");
    if (entry.value) b.style.setProperty("--c", entry.value);
    b.title = entry.name;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(entry.index === selected));
    b.setAttribute("aria-label", entry.name);
    b.addEventListener("click", () => onPick(entry.index));
    row.append(b);
  }
  return row;
}

/** 状态栏颜色按钮弹出的色板,贴在锚点上方 */
export function showPalette(anchor: HTMLElement, selected: number, onPick: (index: number) => void): void {
  closeTransient();
  const pop = document.createElement("div");
  pop.className = "popup";
  const close = pushOverlay(pop);
  pop.append(
    buildSwatches(selected, (i) => {
      close();
      onPick(i);
    }),
  );
  const r = anchor.getBoundingClientRect();
  placeAt(pop, r.right - pop.getBoundingClientRect().width, r.top, true);
  closeOnOutsideClick(pop, close);
}

// ───────────────────────── 右键菜单 ─────────────────────────

export interface ContextMenuOptions {
  color: number;
  onColor: (index: number) => void;
  onDelete: () => void;
}

export function showContextMenu(x: number, y: number, opts: ContextMenuOptions): void {
  closeTransient();
  const menu = document.createElement("div");
  menu.className = "popup menu";
  menu.setAttribute("role", "menu");
  const close = pushOverlay(menu);

  const label = document.createElement("div");
  label.className = "menu-label";
  label.textContent = "设置颜色";
  menu.append(
    label,
    buildSwatches(opts.color, (i) => {
      close();
      opts.onColor(i);
    }),
  );

  const del = document.createElement("button");
  del.type = "button";
  del.className = "menu-item danger";
  del.setAttribute("role", "menuitem");
  del.textContent = "删除…";
  del.addEventListener("click", () => {
    close();
    opts.onDelete();
  });
  menu.append(del);

  placeAt(menu, x, y);
  closeOnOutsideClick(menu, close);
}

// ───────────────────────── 模态对话框 ─────────────────────────

/**
 * 打开一个模态框(设置面板等)。点击遮罩或按 Esc 关闭。
 * 返回关闭函数。
 */
export function openModal(content: HTMLElement, onClose?: () => void): () => void {
  closeTransient();
  const backdrop = document.createElement("div");
  backdrop.className = "modal";
  const dialog = document.createElement("div");
  dialog.className = "dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.append(content);
  backdrop.append(dialog);
  const close = pushOverlay(backdrop, onClose);
  backdrop.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) close();
  });
  return close;
}

/**
 * 二次确认框。默认焦点在"取消"(设计文档 6.7),Esc 或点遮罩 = 取消。
 */
export function confirmDialog(message: string, detail: string, confirmLabel: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const box = document.createElement("div");
    const h = document.createElement("h2");
    h.textContent = message;
    const p = document.createElement("p");
    p.className = "confirm-detail";
    p.textContent = detail;
    const actions = document.createElement("div");
    actions.className = "actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "取消";
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "danger";
    ok.textContent = confirmLabel;
    actions.append(cancel, ok);
    box.append(h, p, actions);

    const close = openModal(box, () => finish(false));
    cancel.addEventListener("click", () => close());
    ok.addEventListener("click", () => {
      finish(true);
      close();
    });
    // 只有两个按钮,Tab 在它们之间循环,不让焦点跑到后面的编辑区
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Tab") return;
      e.preventDefault();
      (document.activeElement === cancel ? ok : cancel).focus();
    });
    cancel.focus();
  });
}
