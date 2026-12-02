// 状态栏:创建 / 修改时间(到秒)、保存失败提示、颜色按钮(设计文档 6.4、6.5、6.6)。

import { colorValue, PALETTE } from "./palette";
import type { Store } from "./store";
import { formatFull, formatIso } from "./time";
import { showPalette } from "./ui";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

export function createStatusBar(store: Store, onPickColor: (index: number) => void): void {
  const created = $("st-created");
  const updated = $("st-updated");
  const msg = $("st-msg");
  const colorBtn = $<HTMLButtonElement>("color-btn");
  const dot = colorBtn.querySelector<HTMLElement>(".dot") as HTMLElement;

  function render(): void {
    const c = store.current;
    if (c.createdAt === null || c.updatedAt === null) {
      created.textContent = "新记录(输入内容后自动保存)";
      created.title = "";
      updated.textContent = "";
      updated.title = "";
    } else {
      created.textContent = `创建 ${formatFull(c.createdAt)}`;
      created.title = formatIso(c.createdAt);
      updated.textContent = `修改 ${formatFull(c.updatedAt)}`;
      updated.title = formatIso(c.updatedAt);
    }

    if (store.saveError) {
      msg.textContent = `保存失败,将自动重试:${store.saveError}`;
      msg.classList.add("error");
    } else {
      msg.textContent = "";
      msg.classList.remove("error");
    }

    const value = colorValue(c.color);
    if (value) dot.style.setProperty("--c", value);
    else dot.style.removeProperty("--c");
    dot.classList.toggle("none", value === null);
    colorBtn.title = `颜色:${PALETTE[c.color]?.name ?? "无颜色"}(点击更改)`;
  }

  colorBtn.addEventListener("click", () => showPalette(colorBtn, store.current.color, onPickColor));
  store.subscribe(render);
  render();
}
