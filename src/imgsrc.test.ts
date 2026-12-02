import { describe, expect, it, vi } from "vitest";

// convertFileSrc 依赖 Tauri 运行环境,这里只测不依赖它的纯函数
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (n: string, p: string) => `http://${p}.localhost/${n}` }));

import { isImageName, nameFromUrl, urlForName } from "./imgsrc";

const NAME = "0123456789abcdef0123456789abcdef.png";

describe("nameFromUrl", () => {
  it("noteimg 地址还原为文件名", () => {
    expect(nameFromUrl(`http://noteimg.localhost/${NAME}`)).toBe(NAME);
    expect(nameFromUrl(`https://noteimg.localhost/${NAME}`)).toBe(NAME);
    expect(nameFromUrl(`noteimg://localhost/${NAME}`)).toBe(NAME);
  });

  it("已经是合法文件名则原样返回", () => {
    expect(nameFromUrl(NAME)).toBe(NAME);
  });

  it("外链图片一律拒绝", () => {
    expect(nameFromUrl(`http://evil.example.com/${NAME}`)).toBeNull();
    expect(nameFromUrl("https://example.com/a.png")).toBeNull();
    expect(nameFromUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(nameFromUrl("file:///C:/Windows/win.ini")).toBeNull();
  });

  it("内部协议但文件名不合法也拒绝(防路径穿越)", () => {
    expect(nameFromUrl("http://noteimg.localhost/../../secret.png")).toBeNull();
    expect(nameFromUrl("http://noteimg.localhost/abc.png")).toBeNull();
    expect(nameFromUrl(`http://noteimg.localhost/${NAME}.exe`)).toBeNull();
    expect(nameFromUrl(`http://noteimg.localhost/${NAME.toUpperCase()}`)).toBeNull();
  });

  it("空值与垃圾输入", () => {
    expect(nameFromUrl(null)).toBeNull();
    expect(nameFromUrl(undefined)).toBeNull();
    expect(nameFromUrl("")).toBeNull();
    expect(nameFromUrl("not a url")).toBeNull();
  });

  it("与 urlForName 互为逆运算", () => {
    expect(nameFromUrl(urlForName(NAME))).toBe(NAME);
  });
});

describe("isImageName", () => {
  it("白名单", () => {
    for (const ext of ["png", "jpg", "gif", "webp", "bmp"]) {
      expect(isImageName(`0123456789abcdef0123456789abcdef.${ext}`)).toBe(true);
    }
    expect(isImageName("0123456789abcdef0123456789abcdef.svg")).toBe(false);
    expect(isImageName("x.png")).toBe(false);
  });
});
