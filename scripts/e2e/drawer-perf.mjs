// 度量设计文档 11.1 里的两项:
//   - 1000 条记录时 list_notes 的 IPC 耗时、抽屉首次展开到画出第一帧的耗时;
//   - 单次保存耗时(1000 字 + 3 张图)。
// 在 release 版上测。数据放 .e2e-data-drawer/,不碰真实笔记。
// 用法: node scripts/e2e/drawer-perf.mjs

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { connect, sleep } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const exe = process.env.QN_EXE ?? path.join(root, "src-tauri/target/release/quicknote.exe");
const dataDir = path.join(root, ".e2e-data-drawer");
const PORT = 9336;

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

function makePng(w, h) {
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
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(2, 9);
  // 用随机像素,避免被压缩得过小,更接近真实截图的大小
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w * 3; x++) row[1 + x] = (Math.random() * 256) | 0;
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, median: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], max: s[s.length - 1] };
};

const proc = spawn(exe, [], {
  env: { ...process.env, QUICKNOTE_DATA_DIR: dataDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
  stdio: "ignore",
});
let cdp;
try {
  cdp = await connect(PORT);
  await sleep(1500);

  // ── 单次保存:1000 字 + 3 张(约 300 KB 的)图 ──
  const imgs = [];
  for (let i = 0; i < 3; i++) {
    const b64 = makePng(300, 300).toString("base64");
    const r = await cdp.evaluate(`(async () => { const b = Uint8Array.from(atob('${b64}'), c => c.charCodeAt(0)); return (await window.__TAURI_INTERNALS__.invoke('save_image', b)).name; })()`);
    imgs.push(r);
  }
  const para = (t) => ({ type: "paragraph", content: [{ type: "text", text: t }] });
  const text1000 = "速记的正文".repeat(200); // 1000 字
  const bigDoc = { type: "doc", content: [para(text1000), ...imgs.map((n) => ({ type: "image", attrs: { src: n } })), { type: "paragraph" }] };
  const bigContent = JSON.stringify(bigDoc);
  const saveTimes = await cdp.evaluate(`(async () => {
    const out = [];
    let id = null;
    for (let i = 0; i < 30; i++) {
      const content = ${JSON.stringify(bigContent)}.replace('速记', i % 2 ? '速记' : '笔记'); // 每次内容不同,确保真的写库
      const t = performance.now();
      const meta = await window.__TAURI_INTERNALS__.invoke('save_note', { id, title: '大记录', content, color: 0 });
      out.push(performance.now() - t);
      id = meta.id;
    }
    return out;
  })()`);
  const st = stats(saveTimes);
  console.log(`单次保存(1000 字 + 3 图,含 IPC 往返,n=${st.n}):中位 ${st.median.toFixed(1)} ms · p95 ${st.p95.toFixed(1)} ms · 最大 ${st.max.toFixed(1)} ms   [目标 < 20 ms]`);
  console.log(`  (正文 JSON ${bigContent.length} 字节;图片文件已提前落盘,保存时只存文件名)`);

  // ── 1000 条记录 ──
  const t0 = Date.now();
  await cdp.evaluate(`(async () => {
    for (let i = 0; i < 1000; i++) {
      const content = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '记录 ' + i + ' 的标题' }] }, { type: 'paragraph', content: [{ type: 'text', text: '这是第 ' + i + ' 条记录的正文,随便写一点内容。' }] }] });
      const m = await window.__TAURI_INTERNALS__.invoke('save_note', { id: null, title: '记录 ' + i + ' 的标题', content, color: i % 9 });
    }
  })()`);
  console.log(`\n写入 1000 条记录用时 ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const ipc = await cdp.evaluate(`(async () => {
    const out = [];
    for (let i = 0; i < 10; i++) { const t = performance.now(); const l = await window.__TAURI_INTERNALS__.invoke('list_notes'); out.push(performance.now() - t); if (i === 0) out.n = l.length; }
    return out;
  })()`);
  const si = stats(ipc);
  console.log(`list_notes(1000 条)IPC 往返:中位 ${si.median.toFixed(1)} ms · 最大 ${si.max.toFixed(1)} ms`);

  // 重载页面让列表数据来自数据库,再量"点开抽屉 → 第一帧画出"
  await cdp.evaluate("location.reload()");
  await sleep(2500);
  const count = await cdp.evaluate("document.getElementById('drawer-title').textContent");
  console.log(`页面重载后抽屉标题:${count}`);

  const open = [];
  for (let i = 0; i < 8; i++) {
    const ms = await cdp.evaluate(`(async () => {
      const handle = document.getElementById('drawer-handle');
      const drawer = document.getElementById('drawer');
      const t = performance.now();
      handle.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); // 等第一帧画出
      const dt = performance.now() - t;
      handle.click(); // 关上,下次重新量(关闭后列表保留,所以第一次才是"首次渲染")
      await new Promise((r) => setTimeout(r, 400));
      return dt;
    })()`);
    open.push(ms);
  }
  console.log(`抽屉展开 → 第一帧画出(1000 条,含首次渲染):首次 ${open[0].toFixed(1)} ms;之后 ${stats(open.slice(1)).median.toFixed(1)} ms(中位)   [目标:首次渲染 < 100 ms;动画 ≤ 180 ms,CSS 里是 160 ms]`);
  const rowCount = await cdp.evaluate("document.querySelectorAll('#note-list .note-item').length");
  console.log(`列表实际渲染行数:${rowCount}`);
} finally {
  cdp?.close();
  try {
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* 已退出 */
  }
}
