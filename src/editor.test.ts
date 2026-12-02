import { describe, expect, it } from "vitest";

// editor.ts 顶层会 import Tiptap / Tauri;这里只测其中的纯函数,把依赖 mock 掉
import { vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (n: string) => n, invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import { ensureTrailingParagraph, splitLines } from "./editor";
import type { DocNode } from "./title";

describe("splitLines", () => {
  it("统一换行符并保留空行", () => {
    expect(splitLines("a\nb")).toEqual(["a", "b"]);
    expect(splitLines("a\r\nb\rc")).toEqual(["a", "b", "c"]);
    expect(splitLines("a\n\nb")).toEqual(["a", "", "b"]);
    expect(splitLines("")).toEqual([""]);
    expect(splitLines("单行")).toEqual(["单行"]);
  });
});

describe("ensureTrailingParagraph", () => {
  const img: DocNode = { type: "image", attrs: { src: "x.png" } };

  it("末尾已是段落则原样返回", () => {
    const doc: DocNode = { type: "doc", content: [img, { type: "paragraph" }] };
    expect(ensureTrailingParagraph(doc)).toBe(doc);
  });

  it("末尾是图片则补一个空段落,且不修改入参", () => {
    const doc: DocNode = { type: "doc", content: [img] };
    const out = ensureTrailingParagraph(doc);
    expect(out.content).toEqual([img, { type: "paragraph" }]);
    expect(doc.content).toEqual([img]);
  });

  it("空内容补一个段落", () => {
    expect(ensureTrailingParagraph({ type: "doc" }).content).toEqual([{ type: "paragraph" }]);
    expect(ensureTrailingParagraph({ type: "doc", content: [] }).content).toEqual([{ type: "paragraph" }]);
  });
});
