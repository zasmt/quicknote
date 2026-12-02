// Tiptap 编辑器:精简扩展集、粘贴 / 拖放处理、图片节点的地址映射(设计文档 6.2、9.3)。
//
// 扩展集只有设计文档 4.1 列的那几个:Document / Paragraph / Text / HardBreak / History /
// Image / Placeholder / Dropcursor。没有加粗、标题、列表、代码,
// 也就没有任何 Markdown 快捷输入(输入 "1. " 或 "# " 不会变格式)。

import { Editor, Extension, mergeAttributes } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Dropcursor from "@tiptap/extension-dropcursor";
import HardBreak from "@tiptap/extension-hard-break";
import History from "@tiptap/extension-history";
import Image from "@tiptap/extension-image";
import Paragraph from "@tiptap/extension-paragraph";
import Placeholder from "@tiptap/extension-placeholder";
import Text from "@tiptap/extension-text";
import { Fragment, Slice } from "@tiptap/pm/model";
import { EditorState, Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { api, errorMessage } from "./api";
import { nameFromUrl, urlForName } from "./imgsrc";
import type { DocNode } from "./title";

/** 单张图片上限,与 Rust 端 images::MAX_IMAGE_BYTES 一致 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export const EMPTY_DOC: DocNode = { type: "doc", content: [{ type: "paragraph" }] };

export interface EditorHooks {
  /** 文档内容变化(用户输入、粘贴、插入图片等) */
  onChange(): void;
  onError(message: string): void;
}

export interface NoteEditor {
  readonly editor: Editor;
  getDoc(): DocNode;
  /** 整体替换文档并清空撤销历史。不会触发 onChange。文档不合法时抛错。 */
  resetDoc(doc: DocNode | null, caret?: "start" | "end"): void;
  /** 让编辑器拿到键盘焦点。`"end"` 表示同时把光标放到文末(点击留白处时用);缺省保持原来的光标位置。 */
  focus(where?: "end"): void;
}

// ───────────────────────── 纯函数(可测) ─────────────────────────

/** 把纯文本按行拆开;统一换行符,保留空行 */
export function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * 文档最后一个节点必须是段落,否则光标无处可去(例如末尾是图片时没法接着打字)。
 * 返回新对象,不修改入参。
 */
export function ensureTrailingParagraph(doc: DocNode): DocNode {
  const content = doc.content ?? [];
  const last = content[content.length - 1];
  if (last && last.type === "paragraph") return doc;
  return { ...doc, content: [...content, { type: "paragraph" }] };
}

// ───────────────────────── 自定义扩展 ─────────────────────────

/** 图片节点:正文里只存文件名,渲染时映射为 noteimg 地址;外链图片在这里被拒绝。 */
const NoteImage = Image.extend({
  addAttributes() {
    return {
      src: {
        default: null,
        parseHTML: (element: HTMLElement) => nameFromUrl(element.getAttribute("src")),
        renderHTML: (attributes: Record<string, unknown>) =>
          typeof attributes.src === "string" ? { src: urlForName(attributes.src), alt: "图片" } : {},
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: "img[src]",
        // 只接受 noteimg 协议的图片(内部复制粘贴);其余外链一律拒绝
        getAttrs: (node: HTMLElement | string) =>
          typeof node !== "string" && nameFromUrl(node.getAttribute("src")) ? null : false,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ["img", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes)];
  },
});

/** 文档末尾始终保留一个空段落 */
const TrailingParagraph = Extension.create({
  name: "trailingParagraph",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("trailingParagraph"),
        appendTransaction(_transactions, _oldState, state) {
          const { doc, tr, schema } = state;
          if (doc.lastChild?.type === schema.nodes.paragraph) return null;
          return tr.insert(doc.content.size, schema.nodes.paragraph.create());
        },
      }),
    ];
  },
});

/** Tab 键输入制表符,而不是把焦点跳出编辑区 */
const TabInsert = Extension.create({
  name: "tabInsert",
  addKeyboardShortcuts() {
    return {
      Tab: () =>
        this.editor.commands.command(({ tr }) => {
          tr.insertText("\t");
          return true;
        }),
      "Shift-Tab": () => true,
    };
  },
});

// ───────────────────────── 粘贴 / 拖放 ─────────────────────────

/** HTML → 纯文本(只用于"只有 HTML、没有纯文本"的罕见情况)。DOMParser 产出的文档是惰性的,不会执行脚本或加载图片。 */
function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style").forEach((n) => n.remove());
  doc.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
  doc.querySelectorAll("p,div,li,tr,h1,h2,h3,h4,h5,h6,pre,blockquote").forEach((el) => el.append("\n"));
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "");
}

/** 把纯文本插入光标处。多行时按行拆成段落,并与光标所在段落首尾衔接。 */
function insertPlainText(view: EditorView, text: string): void {
  const lines = splitLines(text);
  let tr = view.state.tr;
  if (lines.length === 1) {
    tr = tr.insertText(lines[0]);
  } else {
    const { schema } = view.state;
    const paragraphs = lines.map((line) => schema.nodes.paragraph.create(null, line ? schema.text(line) : null));
    // openStart / openEnd 为 1:首尾两段并入光标所在的段落,中间的成为新段落
    tr = tr.replaceSelection(new Slice(Fragment.fromArray(paragraphs), 1, 1));
  }
  view.dispatch(tr.scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
}

function imageFilesOf(data: DataTransfer): File[] {
  return Array.from(data.files).filter((f) => f.type.startsWith("image/"));
}

/**
 * 在 `pos`(缺省为当前光标)处插入图片,并把光标放到图片**后面**。
 *
 * 不用 Tiptap 的 insertContent:它插入后选区会停在"被选中的图片节点"上,
 * 用户贴完截图紧接着打的第一个字就会把刚贴的图片替换掉。
 */
export function insertImageNode(view: EditorView, name: string, pos?: number): void {
  const { schema } = view.state;
  let tr = view.state.tr;
  if (pos !== undefined) {
    tr = tr.setSelection(Selection.near(tr.doc.resolve(Math.min(pos, tr.doc.content.size))));
  }
  tr = tr.replaceSelectionWith(schema.nodes.image.create({ src: name }));
  // 文档末尾必须是段落,否则图片后面没有地方可以放光标
  if (tr.doc.lastChild?.type !== schema.nodes.paragraph) {
    tr = tr.insert(tr.doc.content.size, schema.nodes.paragraph.create());
  }
  tr = tr.setSelection(Selection.near(tr.doc.resolve(tr.selection.to), 1));
  view.dispatch(tr.scrollIntoView().setMeta("uiEvent", "paste"));
  view.focus();
}

// ───────────────────────── 编辑器 ─────────────────────────

export function createEditor(element: HTMLElement, hooks: EditorHooks): NoteEditor {
  async function insertImageFiles(files: File[], pos?: number): Promise<void> {
    let at = pos;
    for (const file of files) {
      try {
        if (file.size > MAX_IMAGE_BYTES) {
          hooks.onError(`图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB,已忽略`);
          continue;
        }
        const { name } = await api.saveImage(new Uint8Array(await file.arrayBuffer()));
        insertImageNode(editor.view, name, at);
        at = undefined; // 同时拖入多张时,后面的接着插在光标处(即上一张图片后面)
      } catch (e) {
        hooks.onError(errorMessage(e));
      }
    }
  }

  const editor = new Editor({
    element,
    // 基础样式由 styles.css 提供:Tiptap 默认会注入 <style>,与严格 CSP 冲突
    injectCSS: false,
    autofocus: false,
    content: EMPTY_DOC,
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      History,
      NoteImage.configure({ inline: false, allowBase64: false }),
      Placeholder.configure({ placeholder: "开始记录…" }),
      Dropcursor.configure({ color: "var(--accent)", width: 2 }),
      TrailingParagraph,
      TabInsert,
    ],
    editorProps: {
      attributes: { spellcheck: "false", "aria-label": "记录内容" },

      // 粘贴优先级(设计文档 6.2),从高到低:
      //  0. 编辑器内部复制粘贴(含图片)→ 交给 ProseMirror
      //  1. 剪贴板有文本 → 一律按纯文本插入(Excel 同时给文本和位图时,以文本为准)
      //  2. 只有图片(截图)→ 保存并插入
      //  3. 只有 HTML → 取其纯文本
      handlePaste(view, event) {
        const data = event.clipboardData;
        if (!data) return false;
        const html = data.getData("text/html");
        const text = data.getData("text/plain");
        if (html.includes("data-pm-slice")) return false;
        if (text.length > 0) {
          insertPlainText(view, text);
          return true;
        }
        const images = imageFilesOf(data);
        if (images.length > 0) {
          void insertImageFiles(images);
          return true;
        }
        if (html) {
          insertPlainText(view, htmlToText(html));
          return true;
        }
        return false;
      },

      // 拖入图片文件 → 保存并插入;其他文件忽略(但必须拦住,否则浏览器会把窗口导航到该文件)
      handleDrop(view, event) {
        const data = event.dataTransfer;
        if (!data || data.files.length === 0) return false; // 编辑器内部拖动,交给 ProseMirror
        event.preventDefault();
        const images = imageFilesOf(data);
        if (images.length > 0) {
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          void insertImageFiles(images, pos);
        }
        return true;
      },
    },
    onUpdate: () => hooks.onChange(),
  });

  // 图片文件丢失时显示占位,而不是一个破图标(设计文档 10 章)。error 事件不冒泡,所以用捕获。
  editor.view.dom.addEventListener(
    "error",
    (e) => {
      if (e.target instanceof HTMLImageElement) e.target.classList.add("img-missing");
    },
    true,
  );

  return {
    editor,
    getDoc: () => editor.getJSON() as DocNode,
    resetDoc(doc, caret = "end") {
      const { view } = editor;
      const { schema, plugins } = view.state;
      const node = schema.nodeFromJSON(ensureTrailingParagraph(doc ?? EMPTY_DOC));
      node.check();
      const selection = caret === "end" ? Selection.atEnd(node) : Selection.atStart(node);
      // 重建整个 EditorState:撤销历史随之清空,否则在 B 记录里按 Ctrl+Z
      // 会把 A 记录的内容撤出来并被保存进 B。updateState 不派发事务,所以不会触发 onChange。
      view.updateState(EditorState.create({ schema, doc: node, plugins, selection }));
    },
    focus(where) {
      window.focus();
      const { view } = editor;
      if (where === "end") {
        // 只改选区,不改文档,所以不会触发 onChange
        view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)).scrollIntoView());
      }
      // 直接同步调 view.focus(),不用 Tiptap 的 commands.focus():它是异步的(requestAnimationFrame),
      // 而且在"认为自己已经有焦点"时什么都不做——可窗口没拿到系统焦点时 activeElement 仍可能指着编辑器,
      // 于是点击和唤出都会"无事发生",输入落不进去。
      view.focus();
    },
  };
}
