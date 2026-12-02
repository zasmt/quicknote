// 安装包冒烟测试:静默安装 → 启动安装后的程序做基本检查 → 开着"开机自启"卸载 → 确认没有残留。
//
// 用法: node scripts/e2e/installer.mjs
//
// 安全:
//  - 装到项目内的 .install-test/(NSIS 的 /D= 参数),不碰默认安装目录;
//  - 程序的数据放 .e2e-data-install/(QUICKNOTE_DATA_DIR),不碰真实笔记;
//  - 安装前先确认机器上没有同名的安装,有就放弃,绝不动用户已有的安装;
//  - 无论成败,最后都会卸载并只清理指向 .install-test 的残留。

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, sleep } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const bundleDir = path.join(root, "src-tauri/target/release/bundle/nsis");
const installDir = path.join(root, ".install-test");
const dataDir = path.join(root, ".e2e-data-install");
const PORT = 9338;
const PRODUCT = "速记";
const AUTOSTART_NAME = "QuickNote"; // 必须与 src-tauri/src/lib.rs 的 AUTOSTART_NAME 一致

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `  —  ${detail}` : ""}`);
}
const section = (t) => console.log(`\n■ ${t}`);
const psCmd = (cmd) => execFileSync("powershell", ["-NoProfile", "-Command", cmd], { encoding: "utf8" }).trim();
const ps = (file, args = []) =>
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, file), ...args], { encoding: "utf8" }).trim();
async function waitFor(fn, timeoutMs = 8000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}
const arr = (x) => [].concat(x ?? []);

/** 与本应用相关的系统痕迹快照:卸载列表、自启项、开始菜单、桌面 */
function snapshot() {
  const raw = psCmd(`
    $u = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    $r = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
    $sm = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'
    $dt = [Environment]::GetFolderPath('Desktop')
    $hit = { param($s) ($s -like '*速记*') -or ($s -like '*QuickNote*') -or ($s -like '*quicknote*') }
    $out = [ordered]@{
      uninstall = @(Get-ChildItem $u -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-ItemProperty $_.PSPath; $n = $_.PSChildName + '|' + $p.DisplayName; if (& $hit $n) { $n } })
      run       = @((Get-ItemProperty $r -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { $_.Value -is [string] -and ((& $hit $_.Name) -or (& $hit $_.Value)) } | ForEach-Object { $_.Name + '=' + $_.Value })
      startmenu = @(Get-ChildItem $sm -Recurse -ErrorAction SilentlyContinue | Where-Object { & $hit $_.Name } | ForEach-Object { $_.FullName })
      desktop   = @(Get-ChildItem $dt -ErrorAction SilentlyContinue | Where-Object { & $hit $_.Name } | ForEach-Object { $_.FullName })
    }
    $out | ConvertTo-Json -Compress`);
  const o = JSON.parse(raw);
  return { uninstall: arr(o.uninstall), run: arr(o.run), startmenu: arr(o.startmenu), desktop: arr(o.desktop) };
}
const isClean = (s) => !s.uninstall.length && !s.run.length && !s.startmenu.length && !s.desktop.length;
const show = (s) => JSON.stringify(s);

const setup = existsSync(bundleDir) ? readdirSync(bundleDir).find((f) => f.endsWith("-setup.exe")) : null;
if (!setup) {
  console.error(`没找到安装包,请先 npm run tauri build(目录:${bundleDir})`);
  process.exit(2);
}
const setupPath = path.join(bundleDir, setup);
console.log(`安装包:${setup}  ${(statSync(setupPath).size / 1024 / 1024).toFixed(2)} MB`);

section("安装前");
const before = snapshot();
if (!isClean(before)) {
  console.error(`机器上已经有与本应用相关的安装或自启项,为避免动到你已有的东西,测试放弃:\n${show(before)}`);
  process.exit(3);
}
check("安装前系统里没有任何速记 / QuickNote 相关的安装、自启项、快捷方式", true);

rmSync(installDir, { recursive: true, force: true });
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

let proc;
let cdp;
let installed = false;
try {
  section("静默安装(/S /D=.install-test)");
  const t0 = Date.now();
  execFileSync(setupPath, ["/S", `/D=${installDir}`], { stdio: "ignore", timeout: 120000 });
  installed = true;
  const files = existsSync(installDir) ? readdirSync(installDir) : [];
  check("安装器正常结束", true, `用时 ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const exeName = files.find((f) => f.toLowerCase().endsWith(".exe") && f.toLowerCase() !== "uninstall.exe");
  check("安装目录里有主程序", !!exeName, files.join(", "));
  check("安装目录里有卸载程序 uninstall.exe", files.some((f) => f.toLowerCase() === "uninstall.exe"));
  const exe = path.join(installDir, exeName ?? "quicknote.exe");
  const after = snapshot();
  check("卸载列表里登记了本应用(设置 → 应用 能看到)", after.uninstall.some((s) => s.includes(PRODUCT)), show(after.uninstall));
  check("开始菜单里有快捷方式", after.startmenu.length > 0, show(after.startmenu));
  console.log(`  (桌面快捷方式:${after.desktop.length ? show(after.desktop) : "没有"})`);
  check("安装过程没有给用户写入开机自启项(自启必须由用户在设置里主动开)", after.run.length === 0, show(after.run));
  // 安装器可能在静默模式下顺手启动了程序,先确认
  await sleep(1500);
  const auto = psCmd(`@(Get-Process | Where-Object { $_.Path -and $_.Path.ToLower().StartsWith('${installDir.toLowerCase().replaceAll("'", "''")}') }).Count`);
  console.log(`  (安装结束时,安装目录里有 ${auto} 个正在运行的进程)`);

  section("运行安装后的程序");
  proc = spawn(exe, [], { env: { ...process.env, QUICKNOTE_DATA_DIR: dataDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, stdio: "ignore" });
  cdp = await connect(PORT);
  const winRows = () => JSON.parse(ps("win.ps1", ["-ProcessId", String(proc.pid)]));
  const w = await waitFor(() => winRows().find((r) => r.title === PRODUCT && r.visible), 15000, 150);
  check(`窗口标题是"${PRODUCT}"且已出现`, !!w, w ? `${w.width}×${w.height}` : "没出现");
  check("窗口在前台", w?.foreground === true);
  const focus = await waitFor(() => cdp.evaluate("document.hasFocus() && !!document.activeElement?.classList.contains('ProseMirror')"), 4000);
  check("光标在编辑区", !!focus);
  await cdp.insertText("安装包冒烟测试");
  await sleep(900);
  check("输入后自动保存", (await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('list_notes')")).length === 1);

  // 开着"开机自启"去卸载,专门验证卸载钩子
  const en = await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('set_autostart', { value: true }).then(() => 'ok', e => String(e))");
  check("在设置里开启开机自启", en === "ok", en);
  const afterAutostart = snapshot();
  check(`自启项写入 HKCU\\...\\Run,值名 ${AUTOSTART_NAME},指向安装目录里的程序并带 --background`,
    afterAutostart.run.length === 1 && afterAutostart.run[0].startsWith(`${AUTOSTART_NAME}=`) && afterAutostart.run[0].toLowerCase().includes(installDir.toLowerCase()) && afterAutostart.run[0].includes("--background"),
    show(afterAutostart.run));

  cdp.evaluate("window.__TAURI_INTERNALS__.invoke('quit_app')").catch(() => {});
  const exited = await waitFor(() => proc.exitCode !== null, 8000, 150);
  check("退出程序", !!exited);
  cdp.close();
  cdp = null;
  await sleep(800);

  section("卸载(此时自启项还开着)");
  execFileSync(path.join(installDir, "uninstall.exe"), ["/S"], { stdio: "ignore", timeout: 120000 });
  // NSIS 卸载程序会把自己复制到临时目录再运行,/S 下调用方不会等它,所以轮询
  const gone = await waitFor(() => !existsSync(path.join(installDir, exeName ?? "quicknote.exe")), 30000, 300);
  check("主程序文件已被删除", !!gone);
  await sleep(1500);
  installed = false;
  const end = snapshot();
  check("卸载列表里的登记已移除", end.uninstall.length === 0, show(end.uninstall));
  check("开始菜单快捷方式已移除", end.startmenu.length === 0, show(end.startmenu));
  check("桌面快捷方式已移除(如果有)", end.desktop.length === 0, show(end.desktop));
  check("开机自启项已被卸载钩子清除(不会留下指向不存在程序的开机项)", end.run.length === 0, show(end.run));
  const left = existsSync(installDir) ? readdirSync(installDir) : [];
  check("安装目录已清空或被删除", left.length === 0, left.join(", "));
} catch (e) {
  console.error(`\n测试脚本异常终止:${e.stack ?? e}`);
  results.push({ name: "测试脚本执行到底", ok: false });
} finally {
  cdp?.close();
  if (proc?.pid) {
    try {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      /* 已退出 */
    }
  }
  // 兜底:如果前面失败导致还装着,卸载掉;并且只清理"指向 .install-test"的自启项
  if (installed && existsSync(path.join(installDir, "uninstall.exe"))) {
    try {
      execFileSync(path.join(installDir, "uninstall.exe"), ["/S"], { stdio: "ignore", timeout: 120000 });
      await sleep(4000);
    } catch {
      /* 尽力而为 */
    }
  }
  try {
    psCmd(`$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'; (Get-ItemProperty $k).PSObject.Properties | Where-Object { $_.Value -is [string] -and $_.Value.ToLower().Contains('${installDir.toLowerCase().replaceAll("'", "''")}') } | ForEach-Object { Remove-ItemProperty -Path $k -Name $_.Name }`);
  } catch {
    /* 没有就算了 */
  }
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(installDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n结果:${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log("未通过:\n" + failed.map((f) => `  ✗ ${f.name}`).join("\n"));
  process.exit(1);
}
