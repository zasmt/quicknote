import { describe, expect, it } from "vitest";
import { type DocNode, extractTitle, isDocEmpty, IMAGE_TITLE, TITLE_MAX_CHARS } from "./title";

const p = (...children: DocNode[]): DocNode => ({ type: "paragraph", content: children });
const t = (text: string): DocNode => ({ type: "text", text });
const br: DocNode = { type: "hardBreak" };
const img = (src = "a.png"): DocNode => ({ type: "image", attrs: { src } });
const doc = (...content: DocNode[]): DocNode => ({ type: "doc", content });

describe("extractTitle", () => {
  it("取第一个段落的文字", () => {
    expect(extractTitle(doc(p(t("买菜")), p(t("别的"))))).toBe("买菜");
  });

  it("开头的空段落不算第一行", () => {
    expect(extractTitle(doc(p(), p(t("   ")), p(t("买菜"))))).toBe("买菜");
  });

  it("只取到第一个软换行为止", () => {
    expect(extractTitle(doc(p(t("第一行"), br, t("第二行"))))).toBe("第一行");
  });

  it("段落以软换行开头时,跳过空行取第一个有内容的行", () => {
    expect(extractTitle(doc(p(br, br, t("真正的第一行"), br, t("第二行"))))).toBe("真正的第一行");
  });

  it("去掉首尾空白", () => {
    expect(extractTitle(doc(p(t("  买菜\t "))))).toBe("买菜");
  });

  it("纯图片文档返回 [图片]", () => {
    expect(extractTitle(doc(img()))).toBe(IMAGE_TITLE);
  });

  it("空段落在前、图片在后 → [图片];文字在图片之前则取文字", () => {
    expect(extractTitle(doc(p(), img(), p(t("后面的字"))))).toBe(IMAGE_TITLE);
    expect(extractTitle(doc(p(t("先写字")), img()))).toBe("先写字");
  });

  it("全空返回空串", () => {
    expect(extractTitle(doc(p(), p(t("  "))))).toBe("");
    expect(extractTitle(doc())).toBe("");
    expect(extractTitle(null)).toBe("");
    expect(extractTitle(undefined)).toBe("");
  });

  it("超长按码点截断到 120 字", () => {
    const long = "字".repeat(TITLE_MAX_CHARS + 30);
    expect(Array.from(extractTitle(doc(p(t(long))))).length).toBe(TITLE_MAX_CHARS);
  });

  it("截断不会把 emoji 切成半个", () => {
    const text = "😀".repeat(TITLE_MAX_CHARS + 5);
    const title = extractTitle(doc(p(t(text))));
    expect(Array.from(title).length).toBe(TITLE_MAX_CHARS);
    expect(title).toBe("😀".repeat(TITLE_MAX_CHARS));
  });

  it("刚好 120 字不截断", () => {
    const exact = "a".repeat(TITLE_MAX_CHARS);
    expect(extractTitle(doc(p(t(exact))))).toBe(exact);
  });
});

describe("isDocEmpty", () => {
  it("没有内容 / 只有空白段落 → 空", () => {
    expect(isDocEmpty(doc())).toBe(true);
    expect(isDocEmpty(doc(p()))).toBe(true);
    expect(isDocEmpty(doc(p(t("  \n ")), p(br, br)))).toBe(true);
    expect(isDocEmpty(null)).toBe(true);
  });

  it("有文字 → 非空", () => {
    expect(isDocEmpty(doc(p(), p(t("a"))))).toBe(false);
  });

  it("有图片 → 非空", () => {
    expect(isDocEmpty(doc(p(), img()))).toBe(false);
  });
});
