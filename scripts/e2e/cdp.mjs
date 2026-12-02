// 极简 Chrome DevTools Protocol 客户端,用来驱动 WebView2 页面做端到端测试。
// 只用 Node 22 内置的 fetch / WebSocket,不引入任何依赖。
//
// 为什么用 CDP 而不是全局键盘注入:全局按键一旦没落到本应用,就会打进用户当前的其他窗口;
// CDP 只作用于本应用自己的页面,不碰全局键盘和剪贴板。

import { writeFileSync } from "node:fs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等 WebView2 的调试端口出现页面目标,返回连接好的会话 */
export async function connect(port = 9222, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let page;
  while (Date.now() < deadline && !page) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    } catch {
      /* 端口还没起来 */
    }
    if (!page) await sleep(150);
  }
  if (!page) throw new Error(`在 ${timeoutMs} ms 内没有连上 WebView2 调试端口 ${port}`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连接失败")), { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const problems = []; // 控制台错误 / 异常 / CSP 拦截
  const logs = [];

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
      return;
    }
    switch (msg.method) {
      case "Runtime.exceptionThrown":
        problems.push(`异常:${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`);
        break;
      case "Runtime.consoleAPICalled": {
        const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
        logs.push(`[console.${msg.params.type}] ${text}`);
        if (msg.params.type === "error") problems.push(`console.error:${text}`);
        break;
      }
      case "Log.entryAdded": {
        const e = msg.params.entry;
        logs.push(`[log.${e.level}] ${e.text} ${e.url ?? ""}`);
        if (e.level === "error") problems.push(`${e.source}:${e.text} ${e.url ?? ""}`);
        break;
      }
    }
  });

  // 连接断开(例如被测应用退出)时,让所有还在等待的调用立刻失败,而不是永远悬着
  ws.addEventListener("close", () => {
    for (const { reject } of pending.values()) reject(new Error("CDP 连接已关闭"));
    pending.clear();
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error("CDP 连接已关闭"));
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(`页面脚本出错:${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result.value;
  };

  return {
    send,
    evaluate,
    problems,
    logs,
    /** 以输入法提交的方式输入文字(支持中文) */
    insertText: (text) => send("Input.insertText", { text }),
    /** 按一下某个键(keyDown + keyUp) */
    async key(key, code, { ctrl = false, alt = false, shift = false } = {}) {
      const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (shift ? 8 : 0);
      const base = { key, code, modifiers, windowsVirtualKeyCode: keyCodeOf(key) };
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      if (key === "Enter") await send("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },
    async screenshot(path) {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(path, Buffer.from(data, "base64"));
    },
    close: () => ws.close(),
  };
}

function keyCodeOf(key) {
  const table = { Enter: 13, Escape: 27, Tab: 9, Delete: 46, ArrowUp: 38, ArrowDown: 40, Backspace: 8 };
  if (table[key]) return table[key];
  const f = /^F(\d{1,2})$/.exec(key); // F1–F12 的虚拟键码是 112–123
  if (f) return 111 + Number(f[1]);
  if (key.length === 1) return key.toUpperCase().charCodeAt(0);
  return 0;
}
