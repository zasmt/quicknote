// 诊断"输入焦点"问题:在几种真实场景下,看窗口是不是前台、页面有没有焦点、
// 用**真鼠标**点编辑区空白处之后焦点有没有进编辑区。
// 数据放 .e2e-data-focus/,不碰真实笔记。点击只会落在被测应用自己的窗口上(见 click-window.ps1)。
// 用法: node scripts/e2e/focus-probe.mjs

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, sleep } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const exe = process.env.QN_EXE ?? path.join(root, "src-tauri/target/release/quicknote.exe");
const dataDir = path.join(root, ".e2e-data-focus");
const PORT = 9337;

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const ps = (file, args = []) =>
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, file), ...args], { encoding: "utf8" }).trim();
const win = (pid) => JSON.parse(ps("win.ps1", ["-ProcessId", String(pid)])).find((r) => r.title === "速记") ?? null;
async function waitFor(fn, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

let proc;
let cdp;
const pageState = () =>
  cdp.evaluate(`(() => {
    const a = document.activeElement;
    const box = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return Math.round(b.height); };
    return { hasFocus: document.hasFocus(), inEditor: !!a && a.classList.contains('ProseMirror'),
             active: a ? (a.id || a.tagName.toLowerCase() + (a.className ? '.' + String(a.className).split(' ').join('.') : '')) : null,
             wrapH: box('#editor-wrap'), editorH: box('#editor'), pmH: box('.ProseMirror') };
  })()`);

async function report(label) {
  const w = win(proc.pid);
  const s = await pageState();
  await sleep(1500); // 再采一次,看焦点是不是只是"晚了一会儿才到"
  const s2 = await pageState();
  const fgOk = w?.foreground === true;
  const ok = fgOk && s.hasFocus && s.inEditor;
  console.log(
    `  ${ok ? "✓" : "✗"} ${label}\n      窗口:可见=${w?.visible} 前台=${w?.foreground}   页面:hasFocus=${s.hasFocus} 焦点在编辑器=${s.inEditor} (activeElement=${s.active})` +
      `\n      1.5 秒后:焦点在编辑器=${s2.inEditor}   高度:#editor-wrap=${s.wrapH} #editor=${s.editorH} .ProseMirror=${s.pmH}`,
  );
  return { w, s, ok };
}

async function realClickBlank(label) {
  const w = win(proc.pid);
  // 点编辑区靠下的空白处(窗口外框下沿往上 110 px:在状态栏之上、文字内容之下)
  const out = ps("click-window.ps1", ["-ProcessId", String(proc.pid), "-X", "260", "-Y", String(w.height - 110)]);
  console.log(`    (${out})`);
  await sleep(500);
  return report(label);
}

try {
  proc = spawn(exe, [], { env: { ...process.env, QUICKNOTE_DATA_DIR: dataDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, stdio: "ignore" });
  cdp = await connect(PORT);
  await waitFor(() => win(proc.pid)?.visible, 15000);
  await sleep(800);

  console.log("\n场景 A:刚启动");
  await report("A1 启动后,什么都没点");
  await realClickBlank("A2 用真鼠标点编辑区下方空白处之后");

  console.log("\n场景 B:收起后,用'再启动一次'(模拟再双击图标)唤出已有窗口");
  await cdp.key("Escape", "Escape");
  await waitFor(() => win(proc.pid)?.visible === false, 6000);
  await sleep(500);
  // 用 ShellExecute 方式启动第二个进程(与资源管理器双击一致);它会转交给第一个实例后退出
  ps("latency.ps1", ["-Exe", exe, "-Mode", "second", "-DataDir", dataDir, "-FirstPid", String(proc.pid)]);
  await waitFor(() => win(proc.pid)?.visible, 8000);
  await sleep(800);
  await report("B1 被再次启动唤出后,什么都没点");
  await realClickBlank("B2 用真鼠标点编辑区下方空白处之后");

  console.log("\n场景 C:点状态栏(取走焦点)后,再点编辑区空白处");
  const w = win(proc.pid);
  console.log(`    (${ps("click-window.ps1", ["-ProcessId", String(proc.pid), "-X", "200", "-Y", String(w.height - 22)])})`);
  await sleep(400);
  await report("C1 点了状态栏之后");
  await realClickBlank("C2 再点编辑区下方空白处之后");

  // ───── 压力:偶发问题只测一次抓不住,要重复测失败率 ─────
  const sample = async () => {
    const s = await pageState();
    const w2 = win(proc.pid);
    return s.hasFocus && s.inEditor && w2?.foreground === true;
  };

  const N = Number(process.env.PROBE_RUNS ?? 10);
  console.log(`\n压力 D:真实使用的顺序重复 ${N} 次 —— 先用鼠标点一下窗口里的状态栏(让焦点离开编辑器)→ Esc 收起 → 再次启动唤出 → 700 ms 后看焦点`);
  let dFail = 0;
  for (let i = 0; i < N; i++) {
    const w3 = win(proc.pid);
    ps("click-window.ps1", ["-ProcessId", String(proc.pid), "-X", "200", "-Y", String(w3.height - 22)]);
    await sleep(200);
    await cdp.key("Escape", "Escape");
    await waitFor(() => win(proc.pid)?.visible === false, 6000);
    await sleep(300);
    ps("latency.ps1", ["-Exe", exe, "-Mode", "second", "-DataDir", dataDir, "-FirstPid", String(proc.pid)]);
    await waitFor(() => win(proc.pid)?.visible, 8000);
    await sleep(700);
    if (!(await sample())) dFail++;
  }
  console.log(`  ${dFail === 0 ? "✓" : "✗"} D 焦点没进编辑器的次数:${dFail}/${N}`);

  console.log(`\n压力 E:冷启动重复 6 次 —— 启动后 700 ms 看焦点`);
  cdp.close();
  try {
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* 已退出 */
  }
  await sleep(800);
  let eFail = 0;
  for (let i = 0; i < 6; i++) {
    proc = spawn(exe, [], { env: { ...process.env, QUICKNOTE_DATA_DIR: dataDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, stdio: "ignore" });
    cdp = await connect(PORT);
    await waitFor(() => win(proc.pid)?.visible, 15000);
    await sleep(700);
    if (!(await sample())) eFail++;
    cdp.close();
    try {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      /* 已退出 */
    }
    await sleep(800);
  }
  proc = null;
  cdp = null;
  console.log(`  ${eFail === 0 ? "✓" : "✗"} E 焦点没进编辑器的次数:${eFail}/6`);
} finally {
  cdp?.close();
  if (proc?.pid) {
    try {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      /* 已退出 */
    }
  }
}
