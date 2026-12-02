// 标题提取与"空文档"判断(纯函数,设计文档 6.3)。
// 只依赖 Tiptap JSON 的形状,不依赖编辑器实例,方便单元测试。

export interface DocNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
}

export const TITLE_MAX_CHARS = 120;
export const IMAGE_TITLE = "[图片]";

/**
 * 段落按软换行(hardBreak)切成若干"行",返回第一个 trim 后非空的行。
 * 全是空白则返回 ""。
 */
function firstNonBlankLine(paragraph: DocNode): string {
  let line = "";
  for (const child of paragraph.content ?? []) {
    if (child.type === "hardBreak") {
      if (line.trim()) return line.trim();
      line = "";
    } else if (child.type === "text") {
      line += child.text ?? "";
    }
  }
  return line.trim();
}

/** 按码点截断,避免把 emoji 等代理对从中间切开。 */
function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/**
 * 标题 = 文档里第一个有有效内容的行:
 * - 段落:取其中第一个非空白行(开头的空行不算);
 * - 图片:"[图片]";
 * - 都没有:"" (列表里显示"(空白记录)")。
 */
export function extractTitle(doc: DocNode | null | undefined): string {
  for (const node of doc?.content ?? []) {
    if (node.type === "paragraph") {
      const line = firstNonBlankLine(node);
      if (line) return truncate(line, TITLE_MAX_CHARS);
    } else if (node.type === "image") {
      return IMAGE_TITLE;
    }
  }
  return "";
}

/** 没有任何非空白文字、也没有图片 → 视为空(草稿不入库的判据)。 */
export function isDocEmpty(doc: DocNode | null | undefined): boolean {
  for (const node of doc?.content ?? []) {
    if (node.type === "image") return false;
    if (node.type === "paragraph") {
      for (const child of node.content ?? []) {
        if (child.type === "text" && (child.text ?? "").trim()) return false;
      }
    }
  }
  return true;
}
