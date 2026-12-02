// 启动、装配、事件监听(设计文档 5.3 / 6.1 / 8.2)。

import "./styles.css";
import { api, errorMessage, events, type SummonPayload } from "./api";
import { createDrawer, titleOf } from "./drawer";
import { createEditor } from "./editor";
import { openSettings } from "./settings-panel";
import { createStatusBar } from "./statusbar";
import { Store } from "./store";
import { closeTransient, confirmDialog, hasOverlay, setAfterOverlayClosed, toast } from "./ui";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ───────────── 全局兜底:任何未捕获的错误都进本地日志(不含笔记正文) ─────────────

window.addEventListener("error", (e) => api.log("error", `未捕获错误:${e.message}`));
window.addEventListener("unhandledrejection", (e) => api.log("error", `未处理的 Promise 错误:${errorMessage(e.reason)}`));
document.addEventListener("securitypolicyviolation", (e) =>
  api.log("warn", `CSP 拦截:${e.violatedDirective} ${e.blockedURI}`),
);

// 拖入文件时,编辑器之外的地方也必须拦住默认行为,否则浏览器会把整个窗口导航到该文件
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

async function main(): Promise<void> {
  // ───────────── 装配 ─────────────

  let store!: Store; // 先声明:编辑器的回调里要用到,但回调只会在 store 创建之后才被调用
  const noteEditor = createEditor($("editor"), {
    onChange: () => store.markDirty(),
    onError: (message) => toast(message, "error", 5000),
  });
  store = new Store(noteEditor);

  const focusEditor = (where?: "end") => noteEditor.focus(where);

  // 没有任何控件拿着焦点,也没有弹层 / 抽屉在占用键盘 → 该把焦点交给编辑器
  const needsEditorFocus = () =>
    !hasOverlay() && !drawer.isOpen() && (document.activeElement === null || document.activeElement === document.body);

  /**
   * 启动 / 唤出后让编辑器拿到焦点:立刻聚焦一次,再在随后约 1 秒里复查几次。
   * 窗口刚显示出来时,系统把键盘焦点交给 WebView 的时机不固定,偶尔会把刚设好的焦点冲掉(实测有竞态),
   * 所以不能只试一次。复查时只在"确实没人拿着焦点"的情况下才动手,不会抢走设置面板、抽屉里的焦点。
   */
  function focusEditorWithRetries(): void {
    focusEditor();
    for (const ms of [30, 100, 250, 500, 900]) {
      window.setTimeout(() => {
        if (needsEditorFocus()) focusEditor();
      }, ms);
    }
  }

  /** 执行一个可能失败的动作:失败时提示并写日志,不让异常漏出去 */
  async function guarded(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (e) {
      const message = errorMessage(e);
      toast(message, "error", 6000);
      api.log("error", message);
    }
  }

  async function deleteWithConfirm(id: number): Promise<void> {
    const note = store.notes.find((n) => n.id === id);
    if (!note) return;
    const ok = await confirmDialog("删除这条记录?", `“${titleOf(note)}”将被永久删除,无法找回。`, "删除");
    if (ok) {
      await store.remove(id);
      toast("已删除", "info", 2000);
    }
    if (drawer.isOpen()) $("note-list").focus();
    else focusEditor();
  }

  const drawer = createDrawer(store, {
    onOpenNote: (id) =>
      void guarded(async () => {
        if (id !== store.current.id) await store.open(id);
        drawer.close(false);
        focusEditor();
      }),
    onNew: () =>
      void guarded(async () => {
        await store.newDraft();
        drawer.close(false);
        focusEditor();
      }),
    onDelete: (id) => void guarded(() => deleteWithConfirm(id)),
    onSetColor: (id, color) => void guarded(() => store.setColor(id, color)),
    onSettings: () => void guarded(showSettings),
    onClosed: (refocus) => {
      if (refocus) focusEditor();
    },
  });

  createStatusBar(store, (color) => void guarded(() => store.setColor(store.current.id, color)));

  // 只在界面可见时才可能有的一次性提示;窗口隐藏着(--background 启动)时先攒着
  let hotkeyError: string | null = null;
  let pendingHints: string[] = [];

  function showHints(): void {
    const lines = [...pendingHints];
    if (hotkeyError) lines.unshift(hotkeyError);
    pendingHints = [];
    if (lines.length > 0) toast(lines.join("\n"), hotkeyError ? "error" : "warn", 9000);
  }

  async function showSettings(): Promise<void> {
    const s = await api.getSettings();
    hotkeyError = s.hotkeyError;
    openSettings(s, () => {
      hotkeyError = null; // 改键成功,不用再提醒"注册失败"了
    });
  }

  // ───────────── 事件:Rust → 前端 ─────────────

  async function onSummon(p: SummonPayload): Promise<void> {
    while (closeTransient()) {
      /* 把上次收起时残留的菜单 / 对话框都关掉 */
    }
    drawer.close(false); // 每次唤出,抽屉都是关闭态
    if (p.fresh) {
      await guarded(() => store.newDraft());
    }
    focusEditorWithRetries();
    api.log("info", `perf summon_to_focus_ms=${Date.now() - p.t0}`);
    showHints();
  }

  /** 收起:先保存,保存成功才真正隐藏;保存失败就留在屏幕上让用户看到错误 */
  async function onBeforeHide(): Promise<void> {
    try {
      await store.flush();
      await api.hideWindow();
    } catch (e) {
      toast(`保存失败,窗口未收起:${errorMessage(e)}`, "error", 8000);
      api.log("error", `收起前保存失败:${errorMessage(e)}`);
      await api.cancelHide().catch(() => {});
    }
  }

  async function onRequestQuit(): Promise<void> {
    try {
      await store.flush();
    } catch (e) {
      api.log("error", `退出前保存失败:${errorMessage(e)}`);
    }
    await api.quitApp();
  }

  // 监听必须先于 appReady 注册完成,否则会漏掉启动后立即发来的 summon
  await Promise.all([
    events.onSummon((p) => void onSummon(p)),
    events.onBeforeHide(() => void onBeforeHide()),
    events.onRequestQuit(() => void onRequestQuit()),
    events.onOpenSettings(() => void guarded(showSettings)),
  ]);

  // ───────────── 窗口内交互 ─────────────

  // 点击编辑区 → 收起抽屉。
  // 点在编辑器本体上:交给浏览器 / ProseMirror 自己放光标(编辑器已撑满整片区域,见 styles.css)。
  // 点在编辑器之外的留白(四周的内边距等):光标落到文末并聚焦。
  // 注意这里不能只认"点中的正好是 #editor-wrap 自己":还有 #editor 这层不可聚焦的外壳,
  // 点到它,浏览器会把焦点移到 body,编辑器反而丢了焦点。
  $("editor-wrap").addEventListener("mousedown", (e) => {
    if (drawer.isOpen()) drawer.close(false);
    if (e.button !== 0) return;
    if (!noteEditor.editor.view.dom.contains(e.target as Node)) {
      e.preventDefault();
      focusEditor("end");
    }
  });

  // 菜单 / 色板 / 设置面板关掉之后,元素被移除,焦点会掉到 body;没有别的东西占着键盘时把它还给编辑器
  setAfterOverlayClosed(() => {
    if (needsEditorFocus()) focusEditor();
  });

  // 窗口重新获得焦点(从别的程序切回来、点任务栏图标等)而页面里没有控件拿着焦点时,把焦点还给编辑器
  window.addEventListener("focus", () => {
    if (needsEditorFocus()) focusEditor();
  });

  // 失焦立即冲刷(设计文档 6.5)
  const flushQuietly = () => {
    if (store.isDirty) store.flush().catch(() => {});
  };
  window.addEventListener("blur", flushQuietly);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushQuietly();
    else if (needsEditorFocus()) focusEditor();
  });

  function onEscape(): void {
    if (closeTransient()) return; // 菜单 / 色板 / 对话框 / 设置面板
    if (drawer.isOpen()) {
      drawer.close(true);
      return;
    }
    void api.requestHide();
  }

  document.addEventListener("keydown", (e) => {
    // 输入法组合输入中:Esc 应该只取消候选,不能顺手把窗口收起来
    if (e.isComposing || e.keyCode === 229) return;

    if (e.key === "Escape") {
      e.preventDefault();
      onEscape();
      return;
    }

    // 发布版里屏蔽浏览器自带的刷新 / 打印快捷键
    if (!import.meta.env.DEV) {
      const k = e.key.toLowerCase();
      if (e.key === "F5" || (e.ctrlKey && (k === "r" || k === "p"))) {
        e.preventDefault();
        return;
      }
    }

    if (hasOverlay()) return; // 弹层打开时,不响应窗口内快捷键

    if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      if (e.code === "KeyN") {
        e.preventDefault();
        void guarded(async () => {
          await store.newDraft();
          drawer.close(false);
          focusEditor();
        });
      } else if (e.code === "KeyL") {
        e.preventDefault();
        drawer.toggle();
      }
    }
  });

  // 只在编辑区和抽屉列表里保留右键菜单(复制 / 粘贴 / 自定义菜单),其余地方不要浏览器那一套
  document.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement;
    if (!target.closest(".ProseMirror") && !target.closest(".note-item")) e.preventDefault();
  });

  // ───────────── 就绪 ─────────────

  try {
    const [settings] = await Promise.all([api.getSettings(), store.refreshList()]);
    hotkeyError = settings.hotkeyError;
    if (settings.startupWarning) pendingHints.push(settings.startupWarning);
    if (settings.showAutostartHint) {
      pendingHints.push("提示:在“设置”里开启“开机自启”,可以保证重启电脑后第一次也能秒开。");
      void api.dismissAutostartHint().catch(() => {});
    }
    // 设置为"唤出时继续上次编辑"时,冷启动就把最近一条记录载入
    if (!settings.newOnShow && store.notes.length > 0) {
      await store.open(store.notes[0].id);
    }
  } catch (e) {
    api.log("error", `启动初始化失败:${errorMessage(e)}`);
    toast(`启动时读取数据失败:${errorMessage(e)}`, "error", 8000);
  } finally {
    // 无论如何都要通知 Rust 页面已就绪,否则窗口永远不会出现
    await api.appReady();
  }
}

main().catch((e) => {
  api.log("error", `启动失败:${errorMessage(e)}`);
});
