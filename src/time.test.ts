import { describe, expect, it } from "vitest";
import { formatFriendly, formatFull, formatIso } from "./time";

// 一律用本地时间构造,测试结果不依赖运行机器的时区。
const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0): number =>
  new Date(y, mo - 1, d, h, mi, s, ms).getTime();

describe("formatFull", () => {
  it("补零到 yyyy-MM-dd HH:mm:ss", () => {
    expect(formatFull(local(2026, 1, 2, 3, 4, 5))).toBe("2026-01-02 03:04:05");
    expect(formatFull(local(2026, 12, 1, 14, 3, 22))).toBe("2026-12-01 14:03:22");
  });

  it("午夜与 23:59:59", () => {
    expect(formatFull(local(2026, 12, 31, 0, 0, 0))).toBe("2026-12-31 00:00:00");
    expect(formatFull(local(2026, 12, 31, 23, 59, 59))).toBe("2026-12-31 23:59:59");
  });
});

describe("formatIso", () => {
  it("格式为 ISO 8601 带时区偏移与毫秒", () => {
    const ms = local(2026, 12, 1, 14, 3, 22, 123);
    const iso = formatIso(ms);
    expect(iso).toMatch(/^2026-12-01T14:03:22\.123[+-]\d{2}:\d{2}$/);
  });

  it("能被 Date 解析回同一时刻(偏移量正确)", () => {
    const ms = local(2026, 7, 9, 5, 6, 7, 8);
    expect(new Date(formatIso(ms)).getTime()).toBe(ms);
  });

  it("毫秒补零到三位", () => {
    expect(formatIso(local(2026, 1, 1, 0, 0, 0, 5))).toMatch(/T00:00:00\.005/);
  });
});

describe("formatFriendly", () => {
  const now = local(2026, 12, 1, 15, 0, 0);

  it("今天", () => {
    expect(formatFriendly(local(2026, 12, 1, 9, 5), now)).toBe("今天 09:05");
    expect(formatFriendly(local(2026, 12, 1, 0, 0), now)).toBe("今天 00:00");
  });

  it("昨天", () => {
    expect(formatFriendly(local(2026, 11, 30, 23, 59), now)).toBe("昨天 23:59");
  });

  it("今年更早", () => {
    expect(formatFriendly(local(2026, 11, 29, 8, 30), now)).toBe("11-29 08:30");
    expect(formatFriendly(local(2026, 1, 2, 3, 4), now)).toBe("01-02 03:04");
  });

  it("跨年", () => {
    expect(formatFriendly(local(2025, 12, 31, 23, 0), now)).toBe("2025-12-31 23:00");
  });

  it("跨月、跨年边界的'昨天'", () => {
    expect(formatFriendly(local(2026, 2, 28, 10, 0), local(2026, 3, 1, 8, 0))).toBe("昨天 10:00");
    expect(formatFriendly(local(2025, 12, 31, 10, 0), local(2026, 1, 1, 8, 0))).toBe("昨天 10:00");
  });
});
