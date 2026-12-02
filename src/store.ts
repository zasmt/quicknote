// 当前记录状态与保存调度(设计文档 6.3、6.5、9.1、9.2)。
//
// 核心不变量:
//  - 草稿(id = null)内容为空时永远不入库;
//  - 同一时刻只有一个保存在途,保存期间产生的新修改在其后再存一次;
//  - 切换记录 / 新建之前必须先把当前内容存好;存不下去就不切换,绝不丢字;
//  - 保存失败保持 dirty,按退避自动重试。

import { api, errorMessage, type NoteMeta } from "./api";
import type { NoteEditor } from "./editor";
import { extractTitle, isDocEmpty, type DocNode } from "./title";

export interface Current {
  /** null = 草稿(尚未入库) */
  id: number | null;
  color: number;
  createdAt: number | null;
  updatedAt: number | null;
  title: string;
}

export const blankCurrent = (): Current => ({ id: null, color: 0, createdAt: null, updatedAt: null, title: "" });

/** 与数据库的排序一致:修改时间倒序,相同则 id 倒序 */
export const byUpdatedDesc = (a: NoteMeta, b: NoteMeta): number => b.updatedAt - a.updatedAt || b.id - a.id;

const DEBOUNCE_MS = 500;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 10_000;

type Listener = () => void;

export class Store {
  current: Current = blankCurrent();
  notes: NoteMeta[] = [];
  /** 最近一次保存失败的原因;保存成功后清空 */
  saveError: string | null = null;

  private dirty = false;
  private timer: number | undefined;
  private running: Promise<void> | null = null;
  private retryDelay = RETRY_MIN_MS;
  private listeners = new Set<Listener>();

  constructor(private readonly ed: NoteEditor) {}

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  // ───────────── 列表 ─────────────

  async refreshList(): Promise<void> {
    this.notes = await api.listNotes();
    this.emit();
  }

  private upsertList(meta: NoteMeta): void {
    this.notes = [meta, ...this.notes.filter((n) => n.id !== meta.id)].sort(byUpdatedDesc);
  }

  // ───────────── 保存调度 ─────────────

  /** 编辑器内容变化时调用:标记未保存,500 ms 防抖后落盘 */
  markDirty(): void {
    this.dirty = true;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.autoFlush(), DEBOUNCE_MS);
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  private clearTimer(): void {
    window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 防抖 / 重试触发的保存。失败的重试已由 saveOnce 安排好,错误只体现在 saveError 上 */
  private autoFlush(): void {
    this.flush().catch(() => {});
  }

  /** 保存失败后按退避重试。放在失败分支里,这样无论谁触发的保存失败都会重试 */
  private scheduleRetry(): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.autoFlush(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
  }

  /**
   * 立即保存所有未保存的内容。resolve = 已全部落盘;reject = 保存失败(内容仍在内存里,dirty 保持)。
   * 并发调用共享同一个在途任务。
   */
  flush(): Promise<void> {
    this.clearTimer();
    if (!this.running) {
      this.running = this.drain().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async drain(): Promise<void> {
    // 每次保存后重新检查 dirty:保存期间产生的修改要在本次 flush 返回前也存掉
    while (this.dirty) {
      await this.saveOnce();
    }
    this.retryDelay = RETRY_MIN_MS;
  }

  private async saveOnce(): Promise<void> {
    const doc: DocNode = this.ed.getDoc();
    if (this.current.id === null && isDocEmpty(doc)) {
      this.dirty = false; // 空草稿永不入库
      return;
    }
    const sentColor = this.current.color;
    this.dirty = false;
    try {
      const meta = await api.saveNote({
        id: this.current.id,
        title: extractTitle(doc),
        content: JSON.stringify(doc),
        color: sentColor,
      });
      this.current = {
        id: meta.id,
        color: this.current.color, // 保存期间用户若改了颜色,以最新的为准
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        title: meta.title,
      };
      this.upsertList({ ...meta, color: this.current.color });
      if (this.current.color !== sentColor) {
        // 用户在保存途中改了颜色:这次保存可能把旧颜色写了回去,补写一次
        await api.setColor(meta.id, this.current.color);
      }
      this.saveError = null;
    } catch (e) {
      this.dirty = true;
      this.saveError = errorMessage(e);
      this.scheduleRetry();
      this.emit();
      throw e;
    }
    this.emit();
  }

  // ───────────── 切换 / 新建 / 删除 ─────────────

  /** 载入文档并重置为"干净"状态 */
  private applyDoc(doc: DocNode | null, current: Current): void {
    this.ed.resetDoc(doc, "end");
    this.dirty = false;
    this.current = current;
    this.emit();
  }

  /** 新建空白草稿。先保存当前内容;保存失败则抛错且不切换。 */
  async newDraft(): Promise<void> {
    await this.flush();
    this.applyDoc(null, blankCurrent());
  }

  /** 打开一条记录。先保存当前内容;保存失败则抛错且不切换。 */
  async open(id: number): Promise<void> {
    await this.flush();
    const note = await api.loadNote(id);
    try {
      this.ed.resetDoc(JSON.parse(note.content) as DocNode, "end");
    } catch {
      // 正文损坏:显示空白而不是卡死。注意此后若有输入并保存,会覆盖损坏的正文。
      api.log("error", `记录 ${note.id} 的正文无法解析,以空白显示`);
      this.ed.resetDoc(null, "end");
    }
    this.dirty = false;
    this.current = {
      id: note.id,
      color: note.color,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      title: note.title,
    };
    this.emit();
  }

  /** 删除一条记录;若删的是当前记录,则切换为空白草稿。 */
  async remove(id: number): Promise<void> {
    const isCurrent = this.current.id === id;
    if (isCurrent) {
      // 该记录马上要没了:不必再保存,但要等在途的保存结束,免得它在删除之后又去更新一条不存在的记录
      this.clearTimer();
      this.dirty = false;
      if (this.running) await this.running.catch(() => {});
    }
    await api.deleteNote(id);
    this.notes = this.notes.filter((n) => n.id !== id);
    if (isCurrent) {
      this.applyDoc(null, blankCurrent());
    } else {
      this.emit();
    }
  }

  // ───────────── 颜色 ─────────────

  /** 设置某条记录的颜色(不改修改时间)。当前记录若还是草稿,颜色随首次保存一起入库。 */
  async setColor(id: number | null, color: number): Promise<void> {
    if (id === null || id === this.current.id) {
      this.current = { ...this.current, color };
      this.emit();
      if (this.current.id === null) return;
      id = this.current.id;
    }
    await api.setColor(id, color);
    this.notes = this.notes.map((n) => (n.id === id ? { ...n, color } : n));
    this.emit();
  }
}
