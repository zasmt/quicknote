// 端到端冒烟测试:启动真实的 quicknote.exe,通过 WebView2 调试端口(CDP)驱动页面,
// 再读 SQLite 和磁盘核对结果。覆盖设计文档 12.2 验收矩阵里能自动化的部分。
//
// 用法:  node scripts/e2e/run.mjs            (默认测 src-tauri/target/debug/quicknote.exe)
//        QN_EXE=路径 node scripts/e2e/run.mjs  (测别的构建,例如 release)
//
// 安全:
//  - 数据放在项目内的 .e2e-data/(通过环境变量 QUICKNOTE_DATA_DIR),不碰真实笔记;
//  - 不使用全局键盘注入和剪贴板。唯一的真实按键是 press-test-hotkey.ps1 里写死的
//    Ctrl+Alt+Shift+F9(测全局热键),落到别的程序上也基本无害;
//  - 只会结束自己启动的进程。

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { connect, sleep } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const exe = process.env.QN_EXE ?? path.join(root, "src-tauri/target/debug/quicknote.exe");
const dataDir = path.join(root, ".e2e-data");
const outDir = path.join(root, "e2e-out");
const PORT = 9333;
const TEST_HOTKEY = "Ctrl+Alt+Shift+F9";

// ───────────── 小工具 ─────────────

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `  —  ${detail}` : ""}`);
}
const section = (title) => console.log(`\n■ ${title}`);

async function waitFor(fn, timeoutMs = 8000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

function ps(file, args = []) {
  return execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, file), ...args], {
    encoding: "utf8",
  });
}

/** 主窗口(标题"速记")的 Win32 状态 */
function windowState(pid) {
  const rows = JSON.parse(ps("win.ps1", ["-ProcessId", String(pid)]));
  return rows.find((r) => r.title === "速记") ?? null;
}

function openDb() {
  return new DatabaseSync(path.join(dataDir, "notes.db"), { readOnly: true });
}
const dbAll = (sql, ...p) => {
  const db = openDb();
  try {
    return db.prepare(sql).all(...p);
  } finally {
    db.close();
  }
};
const imgFiles = () => (existsSync(path.join(dataDir, "img")) ? readdirSync(path.join(dataDir, "img")).filter((f) => !f.endsWith(".tmp")) : []);

function launch(args = []) {
  const proc = spawn(exe, args, {
    env: { ...process.env, QUICKNOTE_DATA_DIR: dataDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
    stdio: "ignore",
  });
  return proc;
}

function killTree(pid) {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* 已经退出 */
  }
}

/** 生成一张纯色 PNG(手工拼 IHDR / IDAT / IEND) */
function makePng(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.writeUInt8(8, 8); // 位深
  ihdr.writeUInt8(2, 9); // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ───────────── 主流程 ─────────────

mkdirSync(outDir, { recursive: true });
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

if (!existsSync(exe)) {
  console.error(`找不到可执行文件:${exe}\n请先构建:npm run tauri build -- --debug --no-bundle`);
  process.exit(2);
}

let proc;
let cdp;
try {
  // ═══════════ 冷启动 ═══════════
  section("冷启动(A-R1b)");
  proc = launch();
  cdp = await connect(PORT);
  const win = await waitFor(() => {
    const w = windowState(proc.pid);
    return w?.visible ? w : null;
  }, 15000, 100);
  check("普通启动后窗口自动出现", !!win, win ? `${win.width}×${win.height} @ (${win.left},${win.top})` : "窗口一直没有出现");
  check("窗口在前台", win?.foreground === true);
  const focused = await waitFor(() => cdp.evaluate("document.hasFocus() && document.activeElement?.classList.contains('ProseMirror')"), 4000);
  check("页面拿到键盘焦点,光标在编辑区(R-12)", !!focused);
  check("抽屉默认关闭(A-R3a)", (await cdp.evaluate("!document.getElementById('drawer').classList.contains('open')")) === true);
  check("没有生成任何记录(空记录不入库)", dbAll("select count(*) c from notes")[0].c === 0);
  await cdp.screenshot(path.join(outDir, "01-cold-start.png"));

  // ═══════════ 点击编辑区任意位置 ═══════════
  // 回归:曾经 .ProseMirror 只有一行高(24 px),只有点第一行才能进编辑器;点下方空白处还会把焦点弄丢。
  // 这里用**真实鼠标点击**(click-window.ps1,只会点到被测应用自己的窗口),不是 CDP 模拟。
  section("点击编辑区的任何位置都能拿到输入焦点(真实鼠标点击)");
  const layout = await cdp.evaluate(`(() => {
    const wrap = document.getElementById('editor-wrap');
    const pm = document.querySelector('.ProseMirror');
    const cs = getComputedStyle(wrap);
    const inner = wrap.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    return { pm: pm.getBoundingClientRect().height, inner };
  })()`);
  check("编辑器本体撑满整片可点击区域(不再只有一行高)", layout.pm >= layout.inner - 2, `.ProseMirror ${Math.round(layout.pm)} px / 可用 ${Math.round(layout.inner)} px`);
  const inEditor = () => cdp.evaluate("document.hasFocus() && !!document.activeElement?.classList.contains('ProseMirror')");
  const wnd = windowState(proc.pid);
  const clickWin = (x, y) => ps("click-window.ps1", ["-ProcessId", String(proc.pid), "-X", String(x), "-Y", String(y)]);
  let clicked = clickWin(260, wnd.height - 110); // 编辑区下方空白处(状态栏之上)
  await sleep(400);
  check("真鼠标点编辑区下方空白处:焦点在编辑器里", clicked.startsWith("OK") && (await inEditor()) === true, clicked);
  clickWin(200, wnd.height - 22); // 状态栏:取走焦点
  await sleep(300);
  check("(对照)点状态栏后焦点确实离开了编辑器", (await inEditor()) === false);
  clicked = clickWin(260, wnd.height - 110);
  await sleep(400);
  check("焦点离开后再点下方空白处:焦点回到编辑器", clicked.startsWith("OK") && (await inEditor()) === true, clicked);
  clickWin(200, wnd.height - 22);
  await sleep(300);
  clicked = clickWin(24, 300); // 左侧内边距:在编辑器本体之外的留白
  await sleep(400);
  check("点编辑区左侧内边距(编辑器之外的留白):焦点回到编辑器", clicked.startsWith("OK") && (await inEditor()) === true, clicked);
  check("空白处点击没有产生任何记录", dbAll("select count(*) c from notes")[0].c === 0);

  // ═══════════ 输入与保存 ═══════════
  section("输入、自动保存与时间规则(A-R2a, A-R4a)");
  await cdp.insertText("买菜清单");
  await cdp.key("Enter", "Enter");
  await cdp.insertText("鸡蛋  牛奶  苹果");
  await sleep(1000); // 防抖 500 ms + 落盘
  let rows = dbAll("select * from notes");
  check("输入后自动入库,共 1 条", rows.length === 1);
  const n1 = rows[0];
  check("标题 = 第一行", n1?.title === "买菜清单", `title=${JSON.stringify(n1?.title)}`);
  check("创建时间 = 修改时间(首次入库)", n1?.created_at === n1?.updated_at && n1.created_at > 0);
  const doc1 = JSON.parse(n1.content);
  check("正文是 Tiptap JSON,两个段落", doc1.type === "doc" && doc1.content.filter((n) => n.type === "paragraph" && n.content).length === 2);
  const statusText = await cdp.evaluate("document.getElementById('st-created').textContent + ' | ' + document.getElementById('st-updated').textContent");
  check("状态栏显示创建/修改时间(到秒)", /创建 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d \| 修改 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.test(statusText), statusText);

  await sleep(1100);
  await cdp.insertText("  再补一句");
  await sleep(1000);
  rows = dbAll("select * from notes");
  check("继续输入后仍是 1 条", rows.length === 1);
  check("created_at 不变", rows[0].created_at === n1.created_at);
  check("updated_at 变大", rows[0].updated_at > n1.updated_at, `${n1.updated_at} → ${rows[0].updated_at}`);

  // ═══════════ Markdown 快捷输入必须被禁用 ═══════════
  section("编辑器不做自动格式化(设计 6.2)");
  await cdp.key("Enter", "Enter");
  await cdp.insertText("1. 不应变成列表");
  await cdp.key("Enter", "Enter");
  await cdp.insertText("# 不应变成标题");
  await sleep(100);
  const html = await cdp.evaluate("document.querySelector('.ProseMirror').innerHTML");
  check("输入 \"1. \" 不会变成列表,输入 \"# \" 不会变成标题", !/<(ol|ul|li|h1|h2)\b/.test(html));

  // ═══════════ 改键 + 收起 ═══════════
  section("快捷键设置与 Esc 收起(A-R1a)");
  const setRes = await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('set_hotkey', { accelerator: '${TEST_HOTKEY}' }).then(() => 'ok', e => String(e))`);
  check("set_hotkey 成功", setRes === "ok", setRes);
  const badRes = await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('set_hotkey', { accelerator: 'Shift+N' }).then(() => 'ok', e => String(e))`);
  check("不含 Ctrl/Alt/Win 的快捷键被拒绝", badRes !== "ok" && badRes.includes("Ctrl"), badRes);
  const s1 = await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('get_settings')");
  check("被拒绝后旧键保持不变", s1.hotkey === TEST_HOTKEY, s1.hotkey);

  await cdp.key("Escape", "Escape");
  const hidden = await waitFor(() => windowState(proc.pid)?.visible === false, 6000, 100);
  check("按 Esc 后窗口收起", !!hidden);
  await sleep(300);
  rows = dbAll("select * from notes");
  check("收起前内容已保存(含最后输入的 # 行)", JSON.stringify(JSON.parse(rows[0].content)).includes("不应变成标题"));

  // ═══════════ 热键唤出 ═══════════
  section("全局热键唤出,重复 5 次(A-R1a, A-I7)");
  let shown = 0;
  let focusedCount = 0;
  for (let i = 0; i < 5; i++) {
    ps("press-test-hotkey.ps1");
    const w = await waitFor(() => {
      const s = windowState(proc.pid);
      return s?.visible ? s : null;
    }, 5000, 100);
    if (w) shown++;
    const f = await waitFor(() => cdp.evaluate("document.hasFocus() && document.activeElement?.classList.contains('ProseMirror')"), 3000);
    if (f && w?.foreground) focusedCount++;
    if (i === 0) {
      const empty = await cdp.evaluate("document.querySelector('.ProseMirror').innerText.trim() === ''");
      check("唤出时是新的空白记录(Q1 默认)", empty === true);
      await cdp.screenshot(path.join(outDir, "02-hotkey-summon.png"));
    }
    await cdp.key("Escape", "Escape");
    await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
  }
  check("5 次热键都把窗口唤出", shown === 5, `${shown}/5`);
  check("5 次唤出后窗口都在前台且光标在编辑区", focusedCount === 5, `${focusedCount}/5`);
  check("连续唤出 5 次什么都不写,没有新增记录", dbAll("select count(*) c from notes")[0].c === 1);

  // ═══════════ 热键切换 ═══════════
  section("热键对\"已显示且在前台\"的窗口 = 收起");
  ps("press-test-hotkey.ps1");
  await waitFor(() => windowState(proc.pid)?.visible, 5000, 100);
  await sleep(500);
  ps("press-test-hotkey.ps1");
  const toggledHidden = await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
  check("再按一次热键,窗口收起", !!toggledHidden);

  // ═══════════ 抽屉 ═══════════
  section("抽屉(A-R3b, A-R3c)");
  ps("press-test-hotkey.ps1");
  await waitFor(() => windowState(proc.pid)?.visible, 5000, 100);
  await sleep(400);
  await cdp.evaluate("document.getElementById('drawer-handle').click()");
  await sleep(300);
  check("点抽屉标志展开", (await cdp.evaluate("document.getElementById('drawer').classList.contains('open')")) === true);
  const items = await cdp.evaluate("[...document.querySelectorAll('#note-list .note-item')].map(li => li.querySelector('.t').textContent)");
  check("列表里有这条记录,标题是第一行", items.length === 1 && items[0] === "买菜清单", JSON.stringify(items));
  const heading = await cdp.evaluate("document.getElementById('drawer-title').textContent");
  check("抽屉标题显示数量", heading === "笔记 · 1", heading);
  const editorBox = await cdp.evaluate("JSON.stringify(document.querySelector('.ProseMirror').getBoundingClientRect())");
  await cdp.screenshot(path.join(outDir, "03-drawer-open.png"));
  await cdp.evaluate("document.querySelector('#note-list .note-item').click()");
  await sleep(400);
  const loaded = await cdp.evaluate("document.querySelector('.ProseMirror').innerText");
  check("点击列表项载入该记录", loaded.includes("鸡蛋") && loaded.includes("不应变成标题"));
  check("选中后抽屉自动收起", (await cdp.evaluate("!document.getElementById('drawer').classList.contains('open')")) === true);

  // 回归:切换记录必须清空撤销历史,否则 Ctrl+Z 会把上一条记录的内容撤出来并被存进这一条
  await cdp.insertText("临时字");
  await sleep(100);
  await cdp.key("z", "KeyZ", { ctrl: true });
  await sleep(200);
  const undo1 = await cdp.evaluate("document.querySelector('.ProseMirror').innerText");
  check("(对照)Ctrl+Z 能撤销刚输入的字", !undo1.includes("临时字") && undo1.includes("鸡蛋"), JSON.stringify(undo1.slice(-30)));
  await cdp.key("z", "KeyZ", { ctrl: true });
  await sleep(200);
  const undo2 = await cdp.evaluate("document.querySelector('.ProseMirror').innerText");
  check("再按 Ctrl+Z 不会撤回到切换之前(载入的内容保持不变)", undo2.includes("买菜清单") && undo2.includes("鸡蛋") && undo2.includes("不应变成标题"), JSON.stringify(undo2.slice(0, 40)));
  const editorBox2 = await cdp.evaluate("JSON.stringify(document.querySelector('.ProseMirror').getBoundingClientRect())");
  check("抽屉开合时编辑区不重排(宽度不变)", JSON.parse(editorBox).width === JSON.parse(editorBox2).width);
  const st = await cdp.evaluate("document.getElementById('st-created').title");
  check("状态栏悬停提示是带时区偏移的 ISO 8601", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/.test(st), st);

  // ═══════════ 颜色 ═══════════
  section("颜色(A-R4b, A-R5)");
  const before = dbAll("select color, updated_at from notes")[0];
  await cdp.evaluate("document.getElementById('drawer-handle').click()");
  await sleep(300);
  await cdp.evaluate(`document.querySelector('#note-list .note-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }))`);
  await sleep(150);
  check("右键弹出菜单(色板 + 删除)", (await cdp.evaluate("!!document.querySelector('.popup.menu .swatches') && !!document.querySelector('.popup.menu .danger')")) === true);
  await cdp.evaluate("document.querySelectorAll('.popup.menu .swatch')[4].click()"); // 序号 4 = 绿
  await sleep(400);
  const after = dbAll("select color, updated_at from notes")[0];
  check("颜色写入数据库(序号 4)", after.color === 4, `color=${after.color}`);
  check("改颜色不更新修改时间", after.updated_at === before.updated_at);
  await cdp.evaluate("document.getElementById('drawer-handle').click()");
  await sleep(100);
  await cdp.evaluate("document.getElementById('drawer-handle').click()");
  await sleep(300);
  const colored = await cdp.evaluate("(() => { const li = document.querySelector('#note-list .note-item'); return li.classList.contains('colored') && getComputedStyle(li).getPropertyValue('--c').trim().toLowerCase(); })()");
  check("列表项带色条和淡底(#3fb950)", colored === "#3fb950", String(colored));
  await cdp.screenshot(path.join(outDir, "04-colored.png"));
  await cdp.evaluate("document.getElementById('drawer-handle').click()");

  // ═══════════ 图片 ═══════════
  section("图片:粘贴、拖入、重启还原、外链被拒(A-R2b, A-R2c)");
  const png = makePng(160, 90, [66, 133, 244]);
  const b64 = png.toString("base64");
  await cdp.evaluate("document.querySelector('.ProseMirror').focus()");
  const pasteImg = await cdp.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob('${b64}'), c => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'shot.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    document.querySelector('.ProseMirror').dispatchEvent(ev);
    return ev.defaultPrevented;
  })()`);
  check("只有图片的剪贴板被编辑器接管", pasteImg === true);
  await sleep(1200);
  const imgInfo = await cdp.evaluate(`(() => { const i = document.querySelector('.ProseMirror img'); return i && { src: i.src, ok: i.complete && i.naturalWidth > 0, w: i.naturalWidth, h: i.naturalHeight, missing: i.classList.contains('img-missing') }; })()`);
  check("图片出现在编辑区并成功加载(经 noteimg 协议)", !!imgInfo && imgInfo.ok && imgInfo.w === 160 && imgInfo.h === 90, JSON.stringify(imgInfo));
  check("图片地址是 noteimg 协议", /^https?:\/\/noteimg\.localhost\/[0-9a-f]{32}\.png$/.test(imgInfo?.src ?? ""), imgInfo?.src);
  // 回归:贴完图紧接着打字,图片不能被替换掉,文字应出现在图片下方
  await cdp.insertText("图下的字");
  await sleep(300);
  const typed = await cdp.evaluate(`(() => {
    const pm = document.querySelector('.ProseMirror');
    const img = pm.querySelector('img');
    const ps = [...pm.querySelectorAll('p')].filter((p) => p.textContent.includes('图下的字'));
    return { imgs: pm.querySelectorAll('img').length, below: ps.length === 1 && !!(img.compareDocumentPosition(ps[0]) & Node.DOCUMENT_POSITION_FOLLOWING) };
  })()`);
  check("贴图后紧接着打字:图片还在,文字出现在图片下方", typed.imgs === 1 && typed.below, JSON.stringify(typed));
  await sleep(700);
  const files1 = imgFiles();
  check("图片文件按哈希命名落盘", files1.length === 1 && /^[0-9a-f]{32}\.png$/.test(files1[0]), JSON.stringify(files1));
  const content = JSON.parse(dbAll("select content from notes")[0].content);
  const imgNode = content.content.find((n) => n.type === "image");
  check("正文里只存文件名,不存地址", imgNode?.attrs?.src === files1[0], JSON.stringify(imgNode));
  check("文档末尾保留空段落,图片后可继续输入", content.content.at(-1).type === "paragraph");

  // 同一张图再粘一次:去重
  await cdp.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob('${b64}'), c => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'again.png', { type: 'image/png' }));
    document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  })()`);
  await sleep(1000);
  check("相同图片内容去重,磁盘上仍只有 1 个文件", imgFiles().length === 1);

  // 文本 + 图片同时存在(Excel 场景)→ 以文本为准
  const excel = await cdp.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob('${b64}'), c => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.setData('text/plain', 'Excel单元格');
    dt.items.add(new File([bytes], 'x.png', { type: 'image/png' }));
    const before = document.querySelectorAll('.ProseMirror img').length;
    document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 600));
    return { before, after: document.querySelectorAll('.ProseMirror img').length, hasText: document.querySelector('.ProseMirror').innerText.includes('Excel单元格') };
  })()`);
  check("文本+图片同时存在时以文本为准(不插入图片)", excel.hasText && excel.after === excel.before, JSON.stringify(excel));

  // 网页内容:HTML 里带外链 <img>,应只留纯文本
  const web = await cdp.evaluate(`(async () => {
    const dt = new DataTransfer();
    dt.setData('text/html', '<p><b>网页</b>文字</p><img src="http://evil.example.com/track.png">');
    dt.setData('text/plain', '网页文字');
    const before = document.querySelectorAll('.ProseMirror img').length;
    document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 300));
    const pm = document.querySelector('.ProseMirror');
    return { imgs: pm.querySelectorAll('img').length - before, bold: pm.querySelectorAll('b,strong').length, external: [...pm.querySelectorAll('img')].some(i => i.src.includes('evil.example.com')) };
  })()`);
  check("粘贴网页内容:丢弃格式、不带外链图片", web.imgs === 0 && web.bold === 0 && !web.external, JSON.stringify(web));

  // 拖入图片文件
  const drop = await cdp.evaluate(`(async () => {
    const png2 = Uint8Array.from(atob('${makePng(80, 80, [219, 68, 55]).toString("base64")}'), c => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([png2], 'dragged.png', { type: 'image/png' }));
    const pm = document.querySelector('.ProseMirror');
    const r = pm.getBoundingClientRect();
    // 落在编辑区底部的空白处 → 插到文档末尾(落在文字中间会把段落拆开,那是预期行为,但会让后面的断言不稳定)
    const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.bottom - 8 });
    const before = pm.querySelectorAll('img').length;
    pm.dispatchEvent(ev);
    await new Promise(r => setTimeout(r, 1000));
    return { prevented: ev.defaultPrevented, added: pm.querySelectorAll('img').length - before };
  })()`);
  check("拖入图片文件:被接管并插入", drop.prevented && drop.added === 1, JSON.stringify(drop));
  check("磁盘上有 2 个不同的图片文件", imgFiles().length === 2);
  await cdp.screenshot(path.join(outDir, "05-images.png"));

  // 拖入非图片文件:忽略,但必须拦住默认导航
  const dropTxt = await cdp.evaluate(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['hello'], 'a.txt', { type: 'text/plain' }));
    const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
    document.querySelector('.ProseMirror').dispatchEvent(ev);
    return ev.defaultPrevented;
  })()`);
  check("拖入非图片文件:忽略且拦住浏览器默认导航", dropTxt === true);

  // ═══════════ 单实例 ═══════════
  section("单实例:再次启动只会唤出已有窗口(A-R1c)");
  await cdp.key("Escape", "Escape");
  await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
  const second = launch();
  const secondExit = await new Promise((resolve) => {
    const t = setTimeout(() => resolve("超时未退出"), 8000);
    second.on("exit", (code) => {
      clearTimeout(t);
      resolve(`退出码 ${code}`);
    });
  });
  check("第二个进程很快自行退出", secondExit.startsWith("退出码"), secondExit);
  const resummoned = await waitFor(() => windowState(proc.pid)?.visible, 5000, 100);
  check("已有窗口被唤出", !!resummoned);
  // 回归:再次双击图标唤出已有窗口后,光标必须在编辑区(重复多次,偶发问题单次测不出来)
  let refocusOk = 0;
  const REFOCUS_RUNS = 5;
  for (let i = 0; i < REFOCUS_RUNS; i++) {
    if (i > 0) {
      await cdp.key("Escape", "Escape");
      await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
      await sleep(300);
      const again = launch();
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 8000);
        again.on("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      await waitFor(() => windowState(proc.pid)?.visible, 5000, 100);
    }
    await sleep(700);
    if ((await inEditor()) === true && windowState(proc.pid)?.foreground === true) refocusOk++;
  }
  check(`再次启动唤出已有窗口后,窗口在前台且光标在编辑区(${REFOCUS_RUNS} 次)`, refocusOk === REFOCUS_RUNS, `${refocusOk}/${REFOCUS_RUNS}`);
  const procs = execFileSync("powershell", ["-NoProfile", "-Command", "(Get-Process quicknote -ErrorAction SilentlyContinue | Measure-Object).Count"], { encoding: "utf8" }).trim();
  check("任务管理器里只有一个 quicknote 进程", procs === "1", `count=${procs}`);

  // ═══════════ 重启还原 ═══════════
  section("退出再启动,文字与图片完整还原(A-R2d)");
  // 进程会直接退出,这个调用永远等不到返回,所以不 await(连接断开时 cdp 会让它报错)
  cdp.evaluate("window.__TAURI_INTERNALS__.invoke('quit_app')").catch(() => {});
  const exited = await waitFor(() => proc.exitCode !== null, 6000, 100);
  check("quit_app 后进程退出", !!exited);
  cdp.close();
  await sleep(500);

  proc = launch();
  cdp = await connect(PORT);
  await waitFor(() => windowState(proc.pid)?.visible, 15000, 100);
  await sleep(500);
  await cdp.evaluate("document.getElementById('drawer-handle').click()");
  await sleep(300);
  await cdp.evaluate("document.querySelector('#note-list .note-item').click()");
  await sleep(800);
  const restored = await cdp.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); return { text: pm.innerText, imgs: [...pm.querySelectorAll('img')].map(i => i.complete && i.naturalWidth > 0) }; })()`);
  check("重启后文字还在", restored.text.includes("买菜清单") && restored.text.includes("鸡蛋") && restored.text.includes("图下的字"), JSON.stringify(restored.text.slice(0, 60)));
  // 同一张图粘了两次 = 2 个图片节点(文件去重),再加拖入的那张 = 3 个节点、2 个文件
  check("重启后三个图片节点都能显示", restored.imgs.length === 3 && restored.imgs.every(Boolean), JSON.stringify(restored.imgs));
  check("重启后快捷键设置保留", (await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('get_settings')")).hotkey === TEST_HOTKEY);
  check("重启后颜色保留", (await cdp.evaluate("document.querySelector('#note-list .note-item')?.classList.contains('colored') ?? false")) === true);

  // ═══════════ 图片丢失占位 ═══════════
  section("图片文件丢失时显示占位,不影响文字(设计第 10 章)");
  // 协议的状态码(200/400/404/405、路径穿越)由 Rust 单测 protocol::tests 覆盖。
  // 这里验证页面这一侧:页面来源与 noteimg 不同源,没有 CORS 头所以不能用 fetch,
  // 实际也是用 <img> 加载,所以用 Image 的 onload / onerror 判断。
  const loadsOk = (url) => cdp.evaluate(`new Promise((resolve) => { const i = new Image(); i.onload = () => resolve(true); i.onerror = () => resolve(false); i.src = ${JSON.stringify(url)}; })`);
  check("不存在的图片加载失败(页面据此显示占位)", (await loadsOk(`http://noteimg.localhost/${"0".repeat(32)}.png`)) === false);
  const realName = imgFiles()[0];
  check("真实存在的图片可以加载", (await loadsOk(`http://noteimg.localhost/${realName}`)) === true);
  check("数据库文件不能当图片读出来", (await loadsOk("http://noteimg.localhost/../notes.db")) === false);
  // 占位样式:走编辑器自己的内部粘贴通路(带 data-pm-slice),放进一个引用了"磁盘上不存在的文件"的图片节点
  await cdp.evaluate("document.querySelector('.ProseMirror').focus()");
  const placeholder = await cdp.evaluate(`(async () => {
    const dt = new DataTransfer();
    dt.setData('text/html', '<meta charset="utf-8"><p data-pm-slice="1 1 []">含丢失图片的段落</p><img src="http://noteimg.localhost/${"f".repeat(32)}.png">');
    document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 700));
    const pm = document.querySelector('.ProseMirror');
    const missing = pm.querySelectorAll('img.img-missing');
    return { missing: missing.length, textKept: pm.innerText.includes('含丢失图片的段落') };
  })()`);
  check("图片文件丢失:显示占位,文字不受影响", placeholder.missing >= 1 && placeholder.textKept, JSON.stringify(placeholder));
  await cdp.screenshot(path.join(outDir, "05b-missing-image.png"));

  // ═══════════ 删除与孤立图片清理 ═══════════
  section("删除记录并清理孤立图片(I6)");
  // 抽屉关着时面板是 visibility:hidden(防止 Tab 走进看不见的列表),焦点进不去;先打开,打开时会自动聚焦列表
  await cdp.evaluate("document.getElementById('drawer-handle').click()");
  await sleep(300);
  check("抽屉打开后焦点在列表上", (await cdp.evaluate("document.activeElement?.id")) === "note-list");
  await cdp.key("Delete", "Delete");
  await sleep(300);
  const dialogUp = await cdp.evaluate("!!document.querySelector('.dialog .danger')");
  check("按 Delete 弹出二次确认", dialogUp === true);
  const defaultFocus = await cdp.evaluate("document.activeElement?.textContent");
  check("确认框默认焦点在\"取消\"", defaultFocus === "取消", String(defaultFocus));
  await cdp.key("Escape", "Escape");
  await sleep(200);
  check("Esc 取消删除,记录还在", dbAll("select count(*) c from notes")[0].c === 1);
  check("取消后焦点回到列表,抽屉仍开着", (await cdp.evaluate("document.activeElement?.id === 'note-list' && document.getElementById('drawer').classList.contains('open')")) === true);
  await cdp.key("Delete", "Delete");
  await sleep(300);
  await cdp.evaluate("document.querySelector('.dialog .danger').click()");
  await sleep(800);
  check("确认删除后记录被删", dbAll("select count(*) c from notes")[0].c === 0);
  check("孤立图片文件被清理", imgFiles().length === 0, JSON.stringify(imgFiles()));
  check("删除当前记录后编辑区变成空白草稿", (await cdp.evaluate("document.querySelector('.ProseMirror').innerText.trim() === ''")) === true);
  check("抽屉显示空状态", (await cdp.evaluate("getComputedStyle(document.getElementById('drawer-empty')).display !== 'none'")) === true);
  await cdp.screenshot(path.join(outDir, "06-empty-state.png"));

  // ═══════════ 设置面板 ═══════════
  section("设置面板:录入快捷键、开关(设计 6.8)");
  await cdp.evaluate("document.getElementById('settings-btn').click()");
  await sleep(300);
  check("点设置打开面板", (await cdp.evaluate("document.querySelector('.dialog h2')?.textContent")) === "设置");
  check("面板显示当前快捷键", (await cdp.evaluate("document.querySelector('.hotkey-input').textContent")) === TEST_HOTKEY);
  await cdp.screenshot(path.join(outDir, "07-settings.png"));

  const record = async (key, code, mods) => {
    await cdp.evaluate("document.querySelector('.hotkey-input').click()");
    await sleep(100);
    await cdp.key(key, code, mods);
    await sleep(400);
    return cdp.evaluate("window.__TAURI_INTERNALS__.invoke('get_settings')");
  };
  let sx = await record("F8", "F8", { ctrl: true, alt: true, shift: true });
  check("录入 Ctrl+Alt+Shift+F8 并生效", sx.hotkey === "Ctrl+Alt+Shift+F8", sx.hotkey);
  check("面板上的显示同步更新", (await cdp.evaluate("document.querySelector('.hotkey-input').textContent")) === "Ctrl+Alt+Shift+F8");
  sx = await record("n", "KeyN", {});
  check("录入不含 Ctrl/Alt/Win 的组合:被拒绝,旧键不变", sx.hotkey === "Ctrl+Alt+Shift+F8");
  check("被拒绝时面板给出红色提示", (await cdp.evaluate("document.querySelector('.setting-hint.error')?.textContent ?? ''")).includes("Ctrl"));
  await cdp.key("Escape", "Escape"); // 取消录入
  sx = await record("F9", "F9", { ctrl: true, alt: true, shift: true });
  check("改回测试用热键 Ctrl+Alt+Shift+F9", sx.hotkey === TEST_HOTKEY, sx.hotkey);

  // 关掉"唤出时新建空白":再唤出应该继续上次的内容
  await cdp.evaluate("document.querySelector('.setting-check input').click()");
  await sleep(300);
  check("取消勾选\"唤出时新建空白\"后设置生效", (await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('get_settings')")).newOnShow === false);
  await cdp.key("Escape", "Escape");
  await sleep(200);
  check("Esc 关闭设置面板", (await cdp.evaluate("!document.querySelector('.dialog')")) === true);
  await cdp.key("Escape", "Escape"); // 关抽屉
  await sleep(200);
  await cdp.evaluate("document.querySelector('.ProseMirror').focus()");
  await cdp.insertText("上次没写完的");
  await sleep(900);
  await cdp.key("Escape", "Escape");
  await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
  ps("press-test-hotkey.ps1");
  await waitFor(() => windowState(proc.pid)?.visible, 5000, 100);
  await sleep(500);
  check("关闭\"新建空白\"后,再唤出仍是上次的内容", (await cdp.evaluate("document.querySelector('.ProseMirror').innerText")).includes("上次没写完的"));
  await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('set_new_on_show', { value: true })");
  await cdp.key("Escape", "Escape");
  await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
  ps("press-test-hotkey.ps1");
  await waitFor(() => windowState(proc.pid)?.visible, 5000, 100);
  await sleep(500);
  check("重新开启后,唤出又是空白记录", (await cdp.evaluate("document.querySelector('.ProseMirror').innerText.trim() === ''")) === true);

  // ═══════════ 窗口位置记忆 ═══════════
  section("窗口位置与大小记忆、屏幕外校正(I8, R-10)");
  const screen = JSON.parse(ps("screen.ps1"));
  console.log(`  (虚拟屏幕 ${screen.width}×${screen.height} @ (${screen.x},${screen.y}),${screen.monitors} 个显示器)`);
  const target = { x: screen.x + 140, y: screen.y + 110, w: 860, h: 620 };
  ps("move-window.ps1", ["-ProcessId", String(proc.pid), "-X", String(target.x), "-Y", String(target.y), "-Width", String(target.w), "-Height", String(target.h)]);
  await sleep(500);
  const moved = windowState(proc.pid);
  check("窗口已被移动到测试位置", Math.abs(moved.left - target.x) <= 2 && Math.abs(moved.top - target.y) <= 2, `${moved.left},${moved.top} ${moved.width}×${moved.height}`);
  await cdp.key("Escape", "Escape");
  await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
  const saved = JSON.parse(dbAll("select value from settings where key='window_state'")[0].value);
  check("收起时位置和大小存进了数据库", Number.isFinite(saved.x) && saved.width > 200 && saved.height > 150, JSON.stringify(saved));
  cdp.evaluate("window.__TAURI_INTERNALS__.invoke('quit_app')").catch(() => {});
  await waitFor(() => proc.exitCode !== null, 6000, 100);
  cdp.close();
  await sleep(500);

  proc = launch();
  cdp = await connect(PORT);
  const back = await waitFor(() => {
    const w = windowState(proc.pid);
    return w?.visible ? w : null;
  }, 15000, 100);
  check("重启后窗口回到上次的位置", !!back && Math.abs(back.left - moved.left) <= 3 && Math.abs(back.top - moved.top) <= 3, back ? `${back.left},${back.top}` : "没出现");
  check("重启后窗口大小一致", !!back && Math.abs(back.width - moved.width) <= 3 && Math.abs(back.height - moved.height) <= 3, back ? `${back.width}×${back.height} vs ${moved.width}×${moved.height}` : "");

  // 把窗口"扔"到屏幕之外再收起、重启:应被拉回屏幕内
  ps("move-window.ps1", ["-ProcessId", String(proc.pid), "-X", String(screen.x + screen.width + 3000), "-Y", String(screen.y + screen.height + 3000), "-Width", "800", "-Height", "600"]);
  await sleep(400);
  await cdp.key("Escape", "Escape");
  await waitFor(() => windowState(proc.pid)?.visible === false, 5000, 100);
  cdp.evaluate("window.__TAURI_INTERNALS__.invoke('quit_app')").catch(() => {});
  await waitFor(() => proc.exitCode !== null, 6000, 100);
  cdp.close();
  await sleep(500);
  proc = launch();
  cdp = await connect(PORT);
  const rescued = await waitFor(() => {
    const w = windowState(proc.pid);
    return w?.visible ? w : null;
  }, 15000, 100);
  const cx = rescued ? rescued.left + rescued.width / 2 : NaN;
  const cy = rescued ? rescued.top + rescued.height / 2 : NaN;
  check(
    "上次停在屏幕之外 → 重启后被拉回可见屏幕内",
    !!rescued && cx >= screen.x && cx < screen.x + screen.width && cy >= screen.y && cy < screen.y + screen.height,
    rescued ? `中心 (${Math.round(cx)},${Math.round(cy)})` : "没出现",
  );

  // ═══════════ --background ═══════════
  section("--background 启动(开机自启用):窗口不弹出,热键可用(A-R1d)");
  cdp.evaluate("window.__TAURI_INTERNALS__.invoke('quit_app')").catch(() => {});
  await waitFor(() => proc.exitCode !== null, 6000, 100);
  cdp.close();
  await sleep(500);
  proc = launch(["--background"]);
  cdp = await connect(PORT);
  await sleep(2500); // 给它足够的时间(如果它错误地弹窗的话)
  const bg = windowState(proc.pid);
  check("--background 启动后窗口保持隐藏", bg !== null && bg.visible === false, JSON.stringify(bg));
  check("隐藏状态下页面已加载完成(预创建的隐藏窗口)", (await cdp.evaluate("!!document.querySelector('.ProseMirror')")) === true);
  ps("press-test-hotkey.ps1");
  const bgShown = await waitFor(() => windowState(proc.pid)?.visible, 5000, 100);
  check("按热键可以唤出", !!bgShown);
  const bgFocus = await waitFor(() => cdp.evaluate("document.hasFocus() && document.activeElement?.classList.contains('ProseMirror')"), 3000);
  check("从隐藏状态唤出后光标在编辑区", !!bgFocus);

  // ═══════════ 开机自启开关 ═══════════
  section("开机自启开关写入 / 清除注册表(I5)");
  // 只认"指向被测 exe 完整路径"的自启项:既不会漏掉自己写的,也绝不会碰用户机器上任何别的自启项
  const RUN_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const ownEntries = `(Get-ItemProperty '${RUN_KEY}' -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { $_.Value -is [string] -and $_.Value.ToLower().Contains('${exe.toLowerCase().replaceAll("'", "''")}') }`;
  const runKey = () => execFileSync("powershell", ["-NoProfile", "-Command", `${ownEntries} | ForEach-Object { $_.Name + '=' + $_.Value }`], { encoding: "utf8" }).trim();
  try {
    check("测试前注册表里没有指向被测程序的自启项", runKey() === "", runKey());
    const en = await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('set_autostart', { value: true }).then(() => 'ok', e => String(e))");
    check("开启自启成功", en === "ok", en);
    const entry = runKey();
    check("注册表自启项带 --background 参数", entry.includes("--background") && entry.toLowerCase().includes("quicknote"), entry);
    check("get_settings 反映自启已开", (await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('get_settings')")).autostart === true);
  } finally {
    // 无论上面断言成败,都必须把自启项清掉,不能给用户留下一个指向测试程序的开机自启
    await cdp.evaluate("window.__TAURI_INTERNALS__.invoke('set_autostart', { value: false }).then(() => 'ok', e => String(e))").catch(() => {});
    if (runKey()) {
      // 插件没能清掉:手动删,但只删指向被测 exe 的那几项
      execFileSync("powershell", ["-NoProfile", "-Command", `${ownEntries} | ForEach-Object { Remove-ItemProperty -Path '${RUN_KEY}' -Name $_.Name }`]);
    }
  }
  check("关闭自启后注册表项已清除", runKey() === "", runKey());

  // ═══════════ 收尾检查 ═══════════
  section("页面健康度");
  // 前面故意探测"不存在 / 不合法"的图片地址,浏览器会把 404 / 400 记成网络错误日志,这些是预期内的
  const expected = /^network:.*noteimg\.localhost\/(0{32}\.png|f{32}\.png|\.\.\/notes\.db|notes\.db)/;
  const unexpected = cdp.problems.filter((p) => !expected.test(p));
  check("整个过程中没有 JS 异常、console.error 或 CSP 拦截", unexpected.length === 0, unexpected.slice(0, 5).join(" | "));

  // 日志里的性能数据(设计文档 11.1 的度量来源)
  const log = readFileSync(path.join(dataDir, "quicknote.log"), "utf8").split("\n");
  const pick = (re) => log.map((l) => re.exec(l)).filter(Boolean).map((m) => Number(m[1]));
  const summonRust = pick(/perf summon rust_ms=([\d.]+) was_hidden=true/);
  const toFocus = pick(/perf summon_to_focus_ms=(-?\d+)/);
  const cold = pick(/perf cold_start_to_page_ready_ms=(\d+)/);
  console.log("\n■ 性能数据(调试版,仅供参考,以 release 版为准)");
  console.log(`  冷启动 → 页面就绪(ms):      ${cold.join(", ")}`);
  console.log(`  热键 → Rust show 返回(ms):  ${summonRust.join(", ")}`);
  console.log(`  热键 → 编辑区拿到焦点(ms):  ${toFocus.join(", ")}`);
} catch (e) {
  console.error(`\n测试脚本异常终止:${e.stack ?? e}`);
  results.push({ name: "测试脚本执行到底", ok: false });
} finally {
  try {
    await cdp?.screenshot(path.join(outDir, "99-final.png"));
  } catch {
    /* 页面已经没了 */
  }
  cdp?.close();
  if (proc?.pid) killTree(proc.pid);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n结果:${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log("未通过:\n" + failed.map((f) => `  ✗ ${f.name}`).join("\n"));
  process.exit(1);
}
