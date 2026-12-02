// 用种子数据生成浅色 / 深色主题下的界面截图(e2e-out/shot-*.png),检查两种主题下的观感。
// 数据放在 .e2e-data-screens/,不碰真实笔记。用法: node scripts/e2e/screens.mjs

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, sleep } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const exe = process.env.QN_EXE ?? path.join(root, "src-tauri/target/debug/quicknote.exe");
const dataDir = path.join(root, ".e2e-data-screens");
const outDir = path.join(root, "e2e-out");
const PORT = 9334;

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

const doc = (...lines) => JSON.stringify({ type: "doc", content: lines.map((t) => (t ? { type: "paragraph", content: [{ type: "text", text: t }] } : { type: "paragraph" })) });

const seeds = [
  { title: "读书笔记", color: 7, lines: ["读书笔记", "《设计中的设计》——留白不是空,是对内容的尊重。"] },
  { title: "买菜清单", color: 0, lines: ["买菜清单", "鸡蛋  牛奶  苹果  面包"] },
  { title: "会议纪要:Q4 规划评审", color: 6, lines: ["会议纪要:Q4 规划评审", "结论:先做 M1 秒开骨架,实测延迟后再决定后续。", "", "待办:", "· 周五前给出评审意见"] },
  { title: "今天要做的事", color: 1, lines: ["今天要做的事", "1. 回复邮件", "2. 整理发票", "3. 给妈妈打电话"] },
  { title: "一个很长很长很长很长很长很长很长很长很长很长很长很长的标题用来看单行省略效果是否正常", color: 4, lines: ["一个很长很长很长很长很长很长很长很长很长很长很长很长的标题用来看单行省略效果是否正常"] },
];

const proc = spawn(exe, [], {
  env: { ...process.env, QUICKNOTE_DATA_DIR: dataDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
  stdio: "ignore",
});
let cdp;
try {
  cdp = await connect(PORT);
  await sleep(1500);
  for (const s of seeds) {
    const meta = await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('save_note', ${JSON.stringify({ id: null, title: s.title, content: doc(...s.lines), color: 0 })})`);
    if (s.color) await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('set_color', { id: ${meta.id}, color: ${s.color} })`);
    await sleep(1100); // 让修改时间错开,列表顺序稳定
  }
  await cdp.evaluate("location.reload()");
  await sleep(1500);

  for (const scheme of ["light", "dark"]) {
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await sleep(300);
    // 打开一条记录 + 展开抽屉
    await cdp.evaluate("(() => { const d = document.getElementById('drawer'); if (!d.classList.contains('open')) document.getElementById('drawer-handle').click(); })()");
    await sleep(400);
    await cdp.evaluate("document.querySelectorAll('#note-list .note-item')[1].click()"); // 点第二条,载入编辑区
    await sleep(500);
    await cdp.evaluate("document.getElementById('drawer-handle').click()");
    await sleep(400);
    await cdp.screenshot(path.join(outDir, `shot-${scheme}-drawer.png`));
    await cdp.evaluate("document.getElementById('drawer-handle').click()"); // 关
    await sleep(400);
    await cdp.screenshot(path.join(outDir, `shot-${scheme}-editor.png`));
    // 右键菜单
    await cdp.evaluate("document.getElementById('drawer-handle').click()");
    await sleep(400);
    await cdp.evaluate(`document.querySelectorAll('#note-list .note-item')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 520, clientY: 130 }))`);
    await sleep(250);
    await cdp.screenshot(path.join(outDir, `shot-${scheme}-menu.png`));
    await cdp.key("Escape", "Escape");
    await cdp.key("Escape", "Escape");
    await sleep(300);
  }
  console.log("截图已生成到 e2e-out/shot-{light,dark}-{editor,drawer,menu}.png");
} finally {
  cdp?.close();
  try {
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* 已退出 */
  }
}
