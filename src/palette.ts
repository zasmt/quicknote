// 色板(设计文档 6.6)。数据库只存序号,色值在这里,以后调色不用迁移数据。

export interface PaletteEntry {
  index: number;
  name: string;
  /** null = 无颜色 */
  value: string | null;
}

export const PALETTE: readonly PaletteEntry[] = [
  { index: 0, name: "无颜色", value: null },
  { index: 1, name: "红", value: "#E5534B" },
  { index: 2, name: "橙", value: "#F0883E" },
  { index: 3, name: "黄", value: "#E3B341" },
  { index: 4, name: "绿", value: "#3FB950" },
  { index: 5, name: "青", value: "#2BB5A8" },
  { index: 6, name: "蓝", value: "#4C8DF6" },
  { index: 7, name: "紫", value: "#A371F7" },
  { index: 8, name: "灰", value: "#8B949E" },
];

/** 序号 → 色值;越界或"无颜色"返回 null */
export function colorValue(index: number): string | null {
  return PALETTE[index]?.value ?? null;
}
