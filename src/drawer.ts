// 右侧抽屉:标题列表、颜色、右键菜单、键盘导航(设计文档 6.4)。
//
// 覆盖式:抽屉盖在编辑区右侧,编辑区不重排;动画只用 transform。
// 列表只在抽屉打开时才渲染——关着的时候每次保存都重绘 1000 条没有意义。

import type { NoteMeta } from "./api";
import { colorValue } from "./palette";
import type { Store } from "./store";
import { formatFriendly, formatIso } from "./time";
import { showContextMenu } from "./ui";

export interface DrawerHooks {
  onOpenNote(id: number): void;
  onNew(): void;
  onDelete(id: number): void;
  onSetColor(id: number, color: number): void;
  onSettings(): void;
  /** 抽屉关闭后调用;`refocus` 为真时调用方应把焦点还给编辑区 */
  onClosed(refocus: boolean): void;
}

export interface Drawer {
  open(): void;
  close(refocus?: boolean): void;
  toggle(): void;
  isOpen(): boolean;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

export function titleOf(n: NoteMeta): string {
  return n.title || "(空白记录)";
}

export function createDrawer(store: Store, hooks: DrawerHooks): Drawer {
  const root = $("drawer");
  const handle = $<HTMLButtonElement>("drawer-handle");
  const arrow = $("handle-arrow");
  const list = $<HTMLUListElement>("note-list");
  const empty = $("drawer-empty");
  const heading = $("drawer-title");

  let opened = false;
  let stale = true; // 列表数据比 DOM 新,打开时需要重绘
  let kbIndex = -1; // 键盘高亮的行

  function buildItem(n: NoteMeta): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "note-item";
    li.dataset.id = String(n.id);
    li.setAttribute("role", "option");
    const color = colorValue(n.color);
    if (color) {
      li.classList.add("colored");
      li.style.setProperty("--c", color);
    }
    if (n.id === store.current.id) {
      li.classList.add("active");
      li.setAttribute("aria-selected", "true");
    }
    const text = document.createElement("div");
    text.className = "txt";
    const t = document.createElement("div");
    t.className = "t";
    t.textContent = titleOf(n);
    const d = document.createElement("div");
    d.className = "d";
    d.textContent = formatFriendly(n.updatedAt);
    d.title = `修改 ${formatIso(n.updatedAt)}`;
    text.append(t, d);
    li.append(text);
    return li;
  }

  function render(): void {
    const frag = document.createDocumentFragment();
    for (const n of store.notes) frag.append(buildItem(n));
    list.replaceChildren(frag);
    empty.hidden = store.notes.length > 0;
    stale = false;
    paintKeyboardRow();
  }

  function paintKeyboardRow(): void {
    list.querySelectorAll(".kb").forEach((el) => el.classList.remove("kb"));
    const row = list.children[kbIndex] as HTMLElement | undefined;
    if (row) {
      row.classList.add("kb");
      row.scrollIntoView({ block: "nearest" });
    }
  }

  function idOf(el: EventTarget | null): number | null {
    const li = (el as HTMLElement | null)?.closest<HTMLElement>(".note-item");
    return li ? Number(li.dataset.id) : null;
  }

  function open(): void {
    if (opened) return;
    opened = true;
    root.classList.add("open");
    handle.setAttribute("aria-expanded", "true");
    arrow.textContent = "›";
    if (stale) render();
    const cur = store.notes.findIndex((n) => n.id === store.current.id);
    kbIndex = cur >= 0 ? cur : store.notes.length ? 0 : -1;
    paintKeyboardRow();
    list.focus({ preventScroll: true });
  }

  function close(refocus = false): void {
    if (!opened) return;
    opened = false;
    root.classList.remove("open");
    handle.setAttribute("aria-expanded", "false");
    arrow.textContent = "‹";
    hooks.onClosed(refocus);
  }

  // 标题数量始终保持最新;列表本身只在打开时重绘
  store.subscribe(() => {
    heading.textContent = `笔记 · ${store.notes.length}`;
    if (opened) render();
    else stale = true;
  });

  handle.addEventListener("click", () => (opened ? close(true) : open()));
  $("new-btn").addEventListener("click", () => hooks.onNew());
  $("settings-btn").addEventListener("click", () => hooks.onSettings());

  list.addEventListener("click", (e) => {
    const id = idOf(e.target);
    if (id !== null) hooks.onOpenNote(id);
  });

  list.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const id = idOf(e.target);
    if (id === null) return;
    const note = store.notes.find((n) => n.id === id);
    if (!note) return;
    showContextMenu(e.clientX, e.clientY, {
      color: note.color,
      onColor: (c) => hooks.onSetColor(id, c),
      onDelete: () => hooks.onDelete(id),
    });
  });

  // ↑↓ 选择,Enter 打开,Delete 删除(带确认,由调用方弹)
  list.addEventListener("keydown", (e) => {
    const n = store.notes.length;
    if (n === 0) return;
    switch (e.key) {
      case "ArrowDown":
        kbIndex = Math.min(n - 1, kbIndex + 1);
        break;
      case "ArrowUp":
        kbIndex = Math.max(0, kbIndex < 0 ? 0 : kbIndex - 1);
        break;
      case "Home":
        kbIndex = 0;
        break;
      case "End":
        kbIndex = n - 1;
        break;
      case "Enter": {
        const note = store.notes[kbIndex];
        if (note) hooks.onOpenNote(note.id);
        e.preventDefault();
        return;
      }
      case "Delete": {
        const note = store.notes[kbIndex];
        if (note) hooks.onDelete(note.id);
        e.preventDefault();
        return;
      }
      default:
        return;
    }
    e.preventDefault();
    paintKeyboardRow();
  });

  return {
    open,
    close,
    toggle: () => (opened ? close(true) : open()),
    isOpen: () => opened,
  };
}
