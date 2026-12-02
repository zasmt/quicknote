// 性能与资源度量(设计文档 11.1 / 11.2)。必须在 **release 版**上测,调试版的数字没有意义。
//
// 用法:  node scripts/e2e/bench.mjs     (默认测 src-tauri/target/release/quicknote.exe)
//
// 度量项:冷启动到窗口出现、二次双击到已有窗口出现、热键唤出延迟(30 次)、常驻内存(隐藏 / 显示)、exe 体积。
// 说明:"热键 → 编辑区拿到焦点"是 Rust 收到热键的时刻到前端 editor.focus() 完成的端到端时间
//       (两端共用系统时钟),不含窗口首帧绘制到屏幕的时间。

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, sleep } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const exe = process.env.QN_EXE ?? path.join(root, "src-tauri/target/release/quicknote.exe");
const dataDir = path.join(root, ".e2e-data-bench");
const PORT = 9335;
const HOTKEY_RUNS = Number(process.env.BENCH_RUNS ?? 30);

const ps = (file, args = []) =>
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, file), ...args], { encoding: "utf8" }).trim();
const psCmd = (cmd) => execFileSync("powershell", ["-NoProfile", "-Command", cmd], { encoding: "utf8" }).trim();
const killTree = (pid) => {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* 已退出 */
  }
};
const windowVisible = (pid) => {
  const rows = JSON.parse(ps("win.ps1", ["-ProcessId", String(pid)]));
  return rows.find((r) => r.title === "速记")?.visible === true;
};
async function waitFor(fn, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  return { n: s.length, min: s[0], median: q(50), p95: q(95), max: s[s.length - 1] };
};
const fmt = (st, unit = "ms") => `中位 ${st.median.toFixed(1)} ${unit} · p95 ${st.p95.toFixed(1)} · 最大 ${st.max.toFixed(1)} · 最小 ${st.min.toFixed(1)}(n=${st.n})`;

function launchWithCdp() {
  return spawn(exe, [], {
    env: { ...process.env, QUICKNOTE_DATA_DIR: dataDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
    stdio: "ignore",
  });
}

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const machine = {
  cpu: psCmd("(Get-CimInstance Win32_Processor | Select-Object -First 1).Name"),
  ramGB: Math.round(Number(psCmd("(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory")) / 1024 ** 3),
  os: psCmd("(Get-CimInstance Win32_OperatingSystem).Caption + ' ' + (Get-CimInstance Win32_OperatingSystem).BuildNumber"),
  webview2: psCmd("(Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue).pv"),
};
console.log(`环境:${machine.cpu} · ${machine.ramGB} GB 内存 · ${machine.os} · WebView2 ${machine.webview2}`);
console.log(`被测:${exe}`);
console.log(`体积:${statSync(exe).size.toLocaleString()} 字节 = ${(statSync(exe).size / 1024 / 1024).toFixed(2)} MB\n`);

const report = { machine };
let proc;
try {
  // ───────────── 冷启动 → 窗口出现 ─────────────
  // BENCH_SKIP_COLD=1 / BENCH_SKIP_SECOND=1 / BENCH_RUNS=3 可以只快速重测内存等其他项
  if (!process.env.BENCH_SKIP_COLD) {
    const cold = [];
    let firstEver = null;
    for (let i = 0; i < 7; i++) {
      const r = JSON.parse(ps("latency.ps1", ["-Exe", exe, "-Mode", "cold", "-DataDir", dataDir]));
      killTree(r.pid);
      if (i === 0) firstEver = r.ms;
      else cold.push(r.ms);
      await sleep(1200);
    }
    report.coldFirst = firstEver;
    report.cold = stats(cold);
    console.log(`冷启动 → 窗口出现(第一次启动,含建库):${firstEver.toFixed(0)} ms`);
    console.log(`冷启动 → 窗口出现(之后 6 次):${fmt(report.cold)}`);
  }

  // ───────────── 热键唤出 ─────────────
  proc = launchWithCdp();
  const cdp = await connect(PORT);
  await waitFor(() => windowVisible(proc.pid), 15000);
  // 种几条记录,让内存数字更接近真实使用
  for (let i = 0; i < 20; i++) {
    const content = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `记录 ${i + 1}:一段用来占位的文字,看看列表和内存的表现。` }] }, { type: "paragraph" }] });
    await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('save_note', ${JSON.stringify({ id: null, title: `记录 ${i + 1}`, content, color: i % 9 })})`);
  }
  await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('set_hotkey', { accelerator: 'Ctrl+Alt+Shift+F9' })");

  const memVisible = JSON.parse(ps("memory.ps1", ["-RootPid", String(proc.pid)]));
  await cdp.key("Escape", "Escape");
  await waitFor(() => !windowVisible(proc.pid), 6000);
  await sleep(6000); // 让它稳定下来再量隐藏态内存
  const memHidden = JSON.parse(ps("memory.ps1", ["-RootPid", String(proc.pid)]));

  const logPath = path.join(dataDir, "quicknote.log");
  const logLinesBefore = readFileSync(logPath, "utf8").split("\n").length;
  let okRuns = 0;
  for (let i = 0; i < HOTKEY_RUNS; i++) {
    ps("press-test-hotkey.ps1");
    const shown = await waitFor(() => windowVisible(proc.pid), 5000, 50);
    const focus = await waitFor(() => cdp.evaluate("document.hasFocus() && document.activeElement?.classList.contains('ProseMirror')"), 3000, 50);
    if (shown && focus) okRuns++;
    await cdp.key("Escape", "Escape");
    await waitFor(() => !windowVisible(proc.pid), 5000, 50);
    await sleep(350);
  }
  const lines = readFileSync(logPath, "utf8").split("\n").slice(logLinesBefore);
  const pick = (re) => lines.map((l) => re.exec(l)).filter(Boolean).map((m) => Number(m[1]));
  report.summonRust = stats(pick(/perf summon rust_ms=([\d.]+) was_hidden=true/));
  report.toFocus = stats(pick(/perf summon_to_focus_ms=(-?\d+)/));
  report.hotkeyOk = `${okRuns}/${HOTKEY_RUNS}`;
  console.log(`\n热键唤出 ${HOTKEY_RUNS} 次,成功且焦点正确:${report.hotkeyOk}`);
  console.log(`热键 → Rust 完成 show+focus:${fmt(report.summonRust)}`);
  console.log(`热键 → 编辑区拿到焦点(端到端):${fmt(report.toFocus)}`);

  // 显示一次再量显示态内存
  ps("press-test-hotkey.ps1");
  await waitFor(() => windowVisible(proc.pid), 5000, 50);
  await sleep(3000);
  const memShown = JSON.parse(ps("memory.ps1", ["-RootPid", String(proc.pid)]));
  report.mem = { hidden: memHidden, shown: memShown, visibleWithSeed: memVisible };
  const brief = (m) => `${m.totalWorkingSetMB} MB 工作集(私有 ${m.totalPrivateMB} MB,${m.count} 个进程)`;
  console.log(`\n常驻内存(隐藏态,含 20 条记录):${brief(memHidden)}`);
  console.log(`内存(窗口显示时):${brief(memShown)}`);
  for (const p of memHidden.processes) console.log(`    ${p.name.padEnd(22)} pid=${String(p.pid).padEnd(6)} 工作集 ${String(p.workingSetMB).padStart(6)} MB  私有 ${String(p.privateMB).padStart(6)} MB`);

  // ───────────── 二次双击 ─────────────
  if (!process.env.BENCH_SKIP_SECOND) {
    await cdp.key("Escape", "Escape");
    await waitFor(() => !windowVisible(proc.pid), 5000, 50);
    const second = [];
    let allExited = true;
    for (let i = 0; i < 6; i++) {
      await sleep(600);
      const r = JSON.parse(ps("latency.ps1", ["-Exe", exe, "-Mode", "second", "-DataDir", dataDir, "-FirstPid", String(proc.pid)]));
      if (r.ms > 0) second.push(r.ms);
      allExited &&= r.secondExited;
      await cdp.key("Escape", "Escape");
      await waitFor(() => !windowVisible(proc.pid), 5000, 50);
    }
    report.second = stats(second);
    console.log(`\n二次双击 → 已有窗口出现:${fmt(report.second)};第二个进程都自行退出:${allExited}`);
  }
  cdp.close();
} finally {
  if (proc?.pid) killTree(proc.pid);
}

console.log("\n──── 与设计目标对照 ────");
const row = (name, value, target, ok) => console.log(`${ok ? "✓" : "✗"} ${name.padEnd(24)} ${value.padEnd(16)} 目标 ${target}`);
row("热键 → 可输入(中位)", `${report.toFocus.median.toFixed(0)} ms`, "≤ 100 ms", report.toFocus.median <= 100);
row("热键 → 可输入(p95)", `${report.toFocus.p95.toFixed(0)} ms`, "≤ 100 ms", report.toFocus.p95 <= 100);
if (report.cold) row("冷启动 → 窗口出现(中位)", `${report.cold.median.toFixed(0)} ms`, "≤ 800 ms", report.cold.median <= 800);
if (report.second) row("二次双击 → 窗口出现(中位)", `${report.second.median.toFixed(0)} ms`, "≤ 300 ms", report.second.median <= 300);
row("常驻内存(隐藏,工作集)", `${report.mem.hidden.totalWorkingSetMB} MB`, "≤ 120 MB", report.mem.hidden.totalWorkingSetMB <= 120);
row("exe 体积", `${(statSync(exe).size / 1024 / 1024).toFixed(2)} MB`, "≤ 15 MB", statSync(exe).size <= 15 * 1024 * 1024);
console.log("\nJSON:" + JSON.stringify(report));
