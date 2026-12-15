/**
 * EmbeddingQueue — 异步批量嵌入任务队列(支持 memory + chapter 两类目标)
 *
 * 职责:
 * - 将待嵌入的目标(memory / chapter)排队,按 BATCH_SIZE 切片调用 EmbeddingService
 * - 完成批次后按 kind 分流持久化:
 *   · memory → updateMemoryEmbeddingInDB + syncMemoryEmbeddingCaches + dispatchMemoryChanged
 *              (leaf 组合: 写 IDB + 同步进程缓存 + 派发 embedding-updated 事件, 不反向 import
 *              MemoryService, 避免循环依赖)
 *   · chapter → ChapterEmbeddingService.embedChapter(整章一次,不与 memory 混批)
 * - 显式追踪 inFlight 批次,去重覆盖 pending + inFlight,严格守恒:
 *   total === completed + failed + inFlight + pending, remaining === inFlight + pending
 * - 按 memory / chapter 分类型独立滑动窗口估算 ETA
 * - 同书并发扫描 Promise 合并,按轮次 Web Lock 防多标签页并发重算,BroadcastChannel 通知统计刷新
 */

import { createCustomEventSubscriber, dispatchCustomEvent } from 'src/utils/dispatch-custom-event';
import { EmbeddingService } from 'src/services/embedding-service';
import {
  buildMemorySegments,
  getMemoryByIdFromDB,
  getAllBookMemoriesFromDB,
  isMemoryEmbeddingStale,
  updateMemoryEmbeddingInDB,
  lookupMemoryBookId,
  MEMORY_EMBEDDING_VERSION,
} from 'src/utils/memory-embedding-lookup';
import { dispatchMemoryChanged, syncMemoryEmbeddingCaches } from 'src/services/memory-cache';
import { ChapterEmbeddingService } from 'src/services/chapter-embedding-service';

const BATCH_SIZE = 8;
const ETA_WINDOW_SIZE = 5;
const MAX_MEMORY_PERSIST_RETRIES = 2;
const EMBEDDING_QUEUE_LOCK = 'tsukuyomi:embedding-queue-runner';

/** 跨标签页广播通道名：批次完成或队列空闲时通知其他标签页刷新统计。 */
export const EMBEDDING_QUEUE_CHANNEL = 'tsukuyomi:embedding-queue';

export type QueueKind = 'memory' | 'chapter';

export interface EnqueueOptions {
  /** 是否强制重算（跳过新鲜度幂等检查） */
  force?: boolean;
  /** 是否来自后台 backlog 扫描（执行中命中时直接忽略，不安排二次重算） */
  fromBacklog?: boolean;
}

interface QueueItem {
  kind: QueueKind;
  id: string;
  /**
   * 所属书籍 ID。enqueue 时由调用方传入,未传则在进入 run 循环前懒解析并缓存。
   * 未能解析(记录被删、章节无归属)时为 null,将按单独一批处理,不与其它 item 混批。
   */
  bookId?: string | null;
  force: boolean;
}

export interface EmbeddingQueueBreakdown {
  total: number;
  completed: number;
  failed: number;
  inFlight: number;
  pending: number;
  /** 未完成总数 = pending + inFlight */
  remaining: number;
}

/**
 * 当前正在处理的批次元信息。用于 UI 跨书籍提示:
 * 用户在 Book A 的面板里看到 currentTask.bookId === Book B 就知道队列在别处忙。
 */
export interface EmbeddingQueueCurrentTask {
  kind: QueueKind;
  bookId: string | null;
  itemCount: number;
}

export interface EmbeddingQueueProgress {
  total: number;
  completed: number;
  failed: number;
  inFlight: number;
  pending: number;
  /** 未完成总数 = pending + inFlight */
  remaining: number;
  etaMs: number | null;
  running: boolean;
  paused: boolean;
  /** 用户（或设置开关）主动暂停；与同步闸门分开，界面上的暂停 / 继续按钮反映这个状态 */
  userPaused: boolean;
  /** 同步 / 恢复闸门正在挂起队列，此时手动恢复无效 */
  syncGated: boolean;
  /** 前台翻译 / 润色 / 校对任务运行期间暂缓后台批量嵌入，结束后自动恢复 */
  taskGated: boolean;
  breakdown: {
    memory: EmbeddingQueueBreakdown;
    chapter: EmbeddingQueueBreakdown;
  };
  currentTask: EmbeddingQueueCurrentTask | null;
}

interface BatchTiming {
  count: number;
  durationMs: number;
}

/** 一条待嵌入记忆：分段文本 + 计算向量时的正文 / 摘要（写入时用于比对内容是否已变） */
interface MemoryBatchEntry {
  item: QueueItem;
  id: string;
  segments: string[];
  text: { content: string; summary: string };
}

interface MemoryBatchResult {
  completed: number;
  failed: number;
  unpersisted: QueueItem[];
}

function itemKey(kind: QueueKind, id: string): string {
  return `${kind}:${id}`;
}

function createZeroKindCounters(): Record<QueueKind, number> {
  return { memory: 0, chapter: 0 };
}

function createEmptyTimings(): Record<QueueKind, BatchTiming[]> {
  return { memory: [], chapter: [] };
}

function averagePerItemMs(timings: BatchTiming[]): number | null {
  if (timings.length === 0) return null;
  let totalCount = 0;
  let totalMs = 0;
  for (const t of timings) {
    totalCount += t.count;
    totalMs += t.durationMs;
  }
  return totalCount > 0 ? totalMs / totalCount : null;
}

function notifyPeerTabs(bookId: string | null): void {
  try {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(EMBEDDING_QUEUE_CHANNEL);
    channel.postMessage({ type: 'stats-changed', bookId });
    channel.close();
  } catch {
    // 跨标签页广播失败不影响主流程
  }
}

export class EmbeddingQueue {
  private static pending: QueueItem[] = [];
  private static inFlight: QueueItem[] = [];
  private static dirtyWhileInFlight = new Map<string, { bookId?: string | null; force: boolean }>();
  private static inflightScans = new Map<string, Promise<number>>();

  private static processing = false;
  private static paused = false;
  private static runScheduled = false;
  private static currentTask: EmbeddingQueueCurrentTask | null = null;
  private static serviceRevision = 0;
  /** 用户（或设置开关）主动暂停；与同步/任务闸门分开记录,闸门释放时不会被一起清除 */
  private static userPaused = false;
  /** 同步/恢复闸门是否生效；只由 applySyncGate 置位和清除,生效期间任何 resume 都不能放行 */
  private static syncGateActive = false;
  /** 前台翻译任务闸门是否生效；运行翻译/润色/校对任务时暂缓后台批量嵌入，避免与翻译争抢 GPU/CPU */
  private static taskGateActive = false;

  // 分 kind 的会话统计（恒满足 total === completed + failed + inFlight + pending）
  private static totalEnqueued = createZeroKindCounters();
  private static completed = createZeroKindCounters();
  private static failed = createZeroKindCounters();

  private static recentTimings = createEmptyTimings();
  private static memoryPersistRetryCounts = new Map<string, number>();

  private static readonly events = new EventTarget();

  static {
    // Worker 恢复后继续消费故障时保留的任务；不会解除用户主动暂停。
    EmbeddingService.addEventListener('ready', () => this.tryResume());
    EmbeddingService.addEventListener('status-changed', (event) => {
      if ((event.detail as { status: string }).status !== 'ready') this.serviceRevision++;
    });
  }

  /**
   * 懒解析 item 的 bookId 并缓存在 item 上。
   * 解析失败(记录已删/无归属)返回 null,由批处理策略单独走一批不混批。
   */
  private static async resolveBookId(item: QueueItem): Promise<string | null> {
    if (item.bookId !== undefined) return item.bookId;
    let resolved: string | null = null;
    try {
      if (item.kind === 'memory') {
        const mem = await getMemoryByIdFromDB(item.id);
        resolved = mem?.bookId ?? null;
      } else {
        // 直接从 IndexedDB 反查,避免 import stores/books 形成循环依赖
        const { lookupChapterBookFromDB } = await import('src/utils/chapter-book-lookup');
        const lookup = await lookupChapterBookFromDB(item.id);
        resolved = lookup?.bookId ?? null;
      }
    } catch {
      resolved = null;
    }
    item.bookId = resolved;
    return resolved;
  }

  private static scheduleRun(): void {
    if (this.processing || this.paused || this.runScheduled) return;
    if (this.pending.length === 0) return;
    this.runScheduled = true;
    queueMicrotask(() => {
      this.runScheduled = false;
      if (!this.processing && !this.paused && this.pending.length > 0) {
        void this.run();
      }
    });
  }

  // ==========================================================================
  // 事件订阅
  // ==========================================================================
  static addEventListener = createCustomEventSubscriber<
    'progress' | 'batch-complete' | 'error' | 'idle'
  >(this.events);

  private static dispatch(type: string, detail?: unknown): void {
    dispatchCustomEvent(this.events, type, detail);
  }

  private static emitProgress(): void {
    this.dispatch('progress', this.getProgress());
  }

  private static resetSessionAndEmitIdle(): void {
    const totalProcessed = this.completed.memory + this.completed.chapter;
    const totalFailed = this.failed.memory + this.failed.chapter;
    this.dispatch('idle', { totalProcessed, totalFailed });
    this.totalEnqueued = createZeroKindCounters();
    this.completed = createZeroKindCounters();
    this.failed = createZeroKindCounters();
    this.recentTimings = createEmptyTimings();
    this.dirtyWhileInFlight.clear();
  }

  // ==========================================================================
  // 入队 / 取消
  // ==========================================================================
  /** 统一单条入队原语：覆盖 pending + inFlight 去重并维护 totalEnqueued 守恒。 */
  private static addItem(
    kind: QueueKind,
    id: string,
    bookId?: string,
    options: EnqueueOptions = {},
  ): boolean {
    const force = Boolean(options.force);
    const existingPending = this.pending.find((item) => item.kind === kind && item.id === id);
    if (existingPending) {
      if (force) existingPending.force = true;
      if (bookId && existingPending.bookId === undefined) existingPending.bookId = bookId;
      return false;
    }

    const existingInFlight = this.inFlight.find((item) => item.kind === kind && item.id === id);
    if (existingInFlight) {
      if (options.fromBacklog && !force) return false;
      const key = itemKey(kind, id);
      const prev = this.dirtyWhileInFlight.get(key);
      const resolvedBookId = bookId ?? prev?.bookId ?? existingInFlight.bookId;
      const dirtyEntry: { bookId?: string | null; force: boolean } = {
        force: Boolean(prev?.force || force),
      };
      if (resolvedBookId !== undefined) {
        dirtyEntry.bookId = resolvedBookId;
      }
      this.dirtyWhileInFlight.set(key, dirtyEntry);
      return false;
    }

    const item: QueueItem = { kind, id, force };
    if (bookId) item.bookId = bookId;
    this.pending.push(item);
    this.totalEnqueued[kind] += 1;
    return true;
  }

  /**
   * 兼容旧接口:memory 入队。可选 bookId 用于让队列按书籍串行化批处理;
   * 不传则在 run 循环里懒解析。
   */
  static enqueue(memoryId: string, bookId?: string, options?: EnqueueOptions): void {
    this.enqueueMemory(memoryId, bookId, options);
  }

  static enqueueMemory(memoryId: string, bookId?: string, options?: EnqueueOptions): void {
    if (!memoryId) return;
    if (!this.addItem('memory', memoryId, bookId, options)) return;
    this.emitProgress();
    this.scheduleRun();
  }

  static enqueueChapter(chapterId: string, bookId?: string, options?: EnqueueOptions): void {
    if (!chapterId) return;
    if (!this.addItem('chapter', chapterId, bookId, options)) return;
    this.emitProgress();
    this.scheduleRun();
  }

  static cancel(memoryId: string): void {
    this.cancelMemory(memoryId);
  }

  private static cancelKindItem(kind: QueueKind, id: string): void {
    this.dirtyWhileInFlight.delete(itemKey(kind, id));
    const idx = this.pending.findIndex((item) => item.kind === kind && item.id === id);
    if (idx < 0) return;
    this.pending.splice(idx, 1);
    this.totalEnqueued[kind] = Math.max(0, this.totalEnqueued[kind] - 1);
    if (this.pending.length === 0 && this.inFlight.length === 0 && !this.processing) {
      this.resetSessionAndEmitIdle();
    }
    this.emitProgress();
  }

  static cancelMemory(memoryId: string): void {
    this.cancelKindItem('memory', memoryId);
  }

  static cancelChapter(chapterId: string): void {
    this.cancelKindItem('chapter', chapterId);
  }

  /** 合并同书同模式的并发扫描，避免重复打开 IndexedDB 扫描。 */
  private static coalesceScan(key: string, work: () => Promise<number>): Promise<number> {
    const existing = this.inflightScans.get(key);
    if (existing) return existing;
    const promise = work().finally(() => {
      if (this.inflightScans.get(key) === promise) {
        this.inflightScans.delete(key);
      }
    });
    this.inflightScans.set(key, promise);
    return promise;
  }

  /**
   * 扫描指定书籍的所有 Memory,把缺失或版本过期的全部入队。
   */
  static async enqueueBacklog(bookId: string): Promise<number> {
    if (!bookId) return 0;
    return this.coalesceScan(`memory:backlog:${bookId}`, async () => {
      try {
        const memories = await getAllBookMemoriesFromDB(bookId);
        let added = 0;
        for (const mem of memories) {
          if (!isMemoryEmbeddingStale(mem)) continue;
          if (this.addItem('memory', mem.id, bookId, { fromBacklog: true })) {
            added += 1;
          }
        }
        if (added > 0) {
          this.emitProgress();
          this.scheduleRun();
        }
        return added;
      } catch (error) {
        console.warn('[EmbeddingQueue] enqueueBacklog 失败:', error);
        return 0;
      }
    });
  }

  private static enqueueUniqueChapterIds(
    chapterIds: string[],
    bookId: string,
    options: EnqueueOptions,
  ): number {
    let added = 0;
    for (const chId of chapterIds) {
      if (this.addItem('chapter', chId, bookId, options)) {
        added += 1;
      }
    }
    return added;
  }

  /**
   * 扫描指定书籍的所有章节,把缺失或过期且需要重新推理的全部入队。
   */
  static async enqueueChapterBacklog(bookId: string): Promise<number> {
    if (!bookId) return 0;
    return this.coalesceScan(`chapter:backlog:${bookId}`, async () => {
      try {
        const chapterIds = await ChapterEmbeddingService.findChaptersNeedingEmbedding(bookId);
        const added = this.enqueueUniqueChapterIds(chapterIds, bookId, { fromBacklog: true });
        if (added > 0) {
          this.emitProgress();
          this.scheduleRun();
        }
        return added;
      } catch (error) {
        console.warn('[EmbeddingQueue] enqueueChapterBacklog 失败:', error);
        return 0;
      }
    });
  }

  /**
   * 把一本书的所有非空章节强制全部入队（跳过空章节，透传 force: true）。
   */
  static async enqueueAllChaptersForRecompute(bookId: string): Promise<number> {
    if (!bookId) return 0;
    return this.coalesceScan(`chapter:recompute:${bookId}`, async () => {
      try {
        const chapterIds = await ChapterEmbeddingService.getEmbeddableChapterIds(bookId);
        if (chapterIds.length === 0) return 0;
        const added = this.enqueueUniqueChapterIds(chapterIds, bookId, { force: true });
        if (added > 0) {
          this.emitProgress();
          this.scheduleRun();
        }
        return added;
      } catch (error) {
        console.warn('[EmbeddingQueue] enqueueAllChaptersForRecompute 失败:', error);
        return 0;
      }
    });
  }

  // ==========================================================================
  // 暂停 / 恢复
  // ==========================================================================
  static pause(): void {
    if (this.userPaused) return;
    this.userPaused = true;
    this.updatePaused();
  }

  static resume(): void {
    // 只撤销用户暂停；同步 / 恢复闸门生效时队列保持暂停,闸门释放后才继续写 IndexedDB
    if (!this.userPaused) return;
    this.userPaused = false;
    this.updatePaused();
  }

  /** 暂停状态 = 用户暂停 ∨ 同步闸门 ∨ 前台翻译任务闸门；由暂停转为运行时调度 run */
  private static updatePaused(): void {
    const wasPaused = this.paused;
    this.paused = this.userPaused || this.syncGateActive || this.taskGateActive;
    this.emitProgress();
    if (wasPaused && !this.paused) this.scheduleRun();
  }

  static isPaused(): boolean {
    return this.paused;
  }

  static isRunning(): boolean {
    return this.processing;
  }

  /**
   * 同步/恢复期间的外部 gate：
   * - shouldPause=true 时无条件记为闸门生效,队列挂起;生效期间 resume() 不能放行
   * - shouldPause=false 时解除闸门;若用户通过 UI / 设置主动 pause 过则保持暂停
   */
  static applySyncGate(shouldPause: boolean): void {
    if (this.syncGateActive === shouldPause) return;
    this.syncGateActive = shouldPause;
    this.updatePaused();
  }

  /**
   * 前台翻译 / 润色 / 校对任务运行期间的外部 gate：
   * - shouldPause=true 时暂缓后台批量嵌入，避免与翻译任务竞争 WebGPU / CPU 与 IDB 带宽
   * - shouldPause=false 时解除闸门；若用户主动 pause 过或同步闸门仍在生效则保持暂停
   */
  static applyTaskGate(shouldPause: boolean): void {
    if (this.taskGateActive === shouldPause) return;
    this.taskGateActive = shouldPause;
    this.updatePaused();
  }

  /**
   * 尝试消费现有 pending。用户在 Settings 里重新开启本地嵌入或 Worker 恢复时调用。
   */
  static tryResume(): void {
    this.scheduleRun();
  }

  // ==========================================================================
  // 进度与分类型 ETA
  // ==========================================================================
  static getProgress(): EmbeddingQueueProgress {
    let pendingMem = 0;
    let pendingChap = 0;
    for (const item of this.pending) {
      if (item.kind === 'memory') pendingMem += 1;
      else pendingChap += 1;
    }
    let inFlightMem = 0;
    let inFlightChap = 0;
    for (const item of this.inFlight) {
      if (item.kind === 'memory') inFlightMem += 1;
      else inFlightChap += 1;
    }

    const memory: EmbeddingQueueBreakdown = {
      total: this.totalEnqueued.memory,
      completed: this.completed.memory,
      failed: this.failed.memory,
      inFlight: inFlightMem,
      pending: pendingMem,
      remaining: pendingMem + inFlightMem,
    };
    const chapter: EmbeddingQueueBreakdown = {
      total: this.totalEnqueued.chapter,
      completed: this.completed.chapter,
      failed: this.failed.chapter,
      inFlight: inFlightChap,
      pending: pendingChap,
      remaining: pendingChap + inFlightChap,
    };

    return {
      total: memory.total + chapter.total,
      completed: memory.completed + chapter.completed,
      failed: memory.failed + chapter.failed,
      inFlight: memory.inFlight + chapter.inFlight,
      pending: memory.pending + chapter.pending,
      remaining: memory.remaining + chapter.remaining,
      etaMs: this.estimateEtaMs(memory.remaining, chapter.remaining),
      running: this.processing,
      paused: this.paused,
      userPaused: this.userPaused,
      syncGated: this.syncGateActive,
      taskGated: this.taskGateActive,
      breakdown: { memory, chapter },
      currentTask: this.currentTask,
    };
  }

  private static estimateEtaMs(memoryRemaining: number, chapterRemaining: number): number | null {
    if (memoryRemaining === 0 && chapterRemaining === 0) return 0;
    let totalEta = 0;
    if (memoryRemaining > 0) {
      const perMem = averagePerItemMs(this.recentTimings.memory);
      if (perMem === null) return null;
      totalEta += perMem * memoryRemaining;
    }
    if (chapterRemaining > 0) {
      const perChap = averagePerItemMs(this.recentTimings.chapter);
      if (perChap === null) return null;
      totalEta += perChap * chapterRemaining;
    }
    return Math.round(totalEta);
  }

  private static recordTiming(kind: QueueKind, count: number, durationMs: number): void {
    if (count <= 0) return;
    const window = this.recentTimings[kind];
    window.push({ count, durationMs });
    if (window.length > ETA_WINDOW_SIZE) {
      window.shift();
    }
  }

  // ==========================================================================
  // 处理循环
  // ==========================================================================
  /**
   * 检查总电源 `enableLocalEmbedding` — 关闭时 run 直接退出,pending 保留待重开。
   */
  private static async isLocalEmbeddingEnabled(): Promise<boolean> {
    try {
      const { readEnableLocalEmbeddingFromDB } = await import('src/utils/settings-lookup');
      const { isLocalEmbeddingEffectivelyEnabled } = await import('src/utils/local-embedding');
      const value = await readEnableLocalEmbeddingFromDB();
      return isLocalEmbeddingEffectivelyEnabled(value);
    } catch {
      return false;
    }
  }

  private static async takeNextBatch(): Promise<{
    head: QueueItem;
    headBookId: string | null;
    batchItems: QueueItem[];
  }> {
    // 取下一批:同 kind + 同 bookId 连续合批(memory 合到 BATCH_SIZE;chapter 单个)。
    const head = this.pending[0]!;
    const headBookId = await this.resolveBookId(head);
    if (head.kind !== 'memory') {
      const item = this.pending.shift()!;
      this.inFlight = [item];
      return { head, headBookId, batchItems: [item] };
    }
    const take = Math.min(BATCH_SIZE, this.pending.length);
    const batchItems: QueueItem[] = [];
    for (let i = 0; i < take; i++) {
      const item = this.pending[i]!;
      if (item.kind !== 'memory') break;
      const itemBook = await this.resolveBookId(item);
      if (itemBook !== headBookId) break;
      batchItems.push(item);
    }
    this.pending.splice(0, batchItems.length);
    this.inFlight = [...batchItems];
    return { head, headBookId, batchItems };
  }

  /**
   * 结束当前 inFlight 批次：
   * - `requeued` 退回 pending 队首（不改变 totalEnqueued，若期间有 dirtyWhileInFlight 则合并其 force）
   * - 已完结项若期间命中 dirtyWhileInFlight，追加为一次新的 pending 任务（totalEnqueued += 1）
   */
  private static finishInFlight(batchItems: QueueItem[], requeued: QueueItem[]): void {
    this.inFlight = [];
    const requeuedKeys = new Set(requeued.map((item) => itemKey(item.kind, item.id)));

    if (requeued.length > 0) {
      for (const item of [...requeued].reverse()) {
        const key = itemKey(item.kind, item.id);
        const dirty = this.dirtyWhileInFlight.get(key);
        if (dirty) {
          if (dirty.force) item.force = true;
          if (dirty.bookId && item.bookId === undefined) item.bookId = dirty.bookId;
          this.dirtyWhileInFlight.delete(key);
        }
        if (!this.pending.some((p) => p.kind === item.kind && p.id === item.id)) {
          this.pending.unshift(item);
        }
      }
    }

    for (const item of batchItems) {
      const key = itemKey(item.kind, item.id);
      if (requeuedKeys.has(key)) continue;
      const dirty = this.dirtyWhileInFlight.get(key);
      if (!dirty) continue;
      this.dirtyWhileInFlight.delete(key);
      this.addItem(item.kind, item.id, dirty.bookId ?? undefined, { force: dirty.force });
    }
  }

  private static async runNextBatch(
    head: QueueItem,
    headBookId: string | null,
    batchItems: QueueItem[],
  ): Promise<void> {
    this.currentTask = {
      kind: head.kind,
      bookId: headBookId,
      itemCount: batchItems.length,
    };
    this.emitProgress();

    const startedAt = Date.now();
    const serviceRevision = this.serviceRevision;
    try {
      if (head.kind === 'memory') {
        const result = await this.processMemoryBatch(batchItems, serviceRevision);
        this.completed.memory += result.completed;
        this.failed.memory += result.failed;
        this.finishInFlight(batchItems, result.unpersisted);
        const durationMs = Date.now() - startedAt;
        if (result.completed > 0) {
          this.recordTiming('memory', result.completed, durationMs);
        }
        this.currentTask = null;
        if (result.unpersisted.length > 0) {
          if (result.completed > 0) {
            this.dispatch('batch-complete', {
              kind: 'memory',
              batchSize: result.completed,
              durationMs,
              remaining: this.pending.length,
            });
            notifyPeerTabs(headBookId);
          }
          this.emitProgress();
          return;
        }
        this.dispatch('batch-complete', {
          kind: 'memory',
          batchSize: batchItems.length,
          durationMs,
          remaining: this.pending.length,
        });
        notifyPeerTabs(headBookId);
        this.emitProgress();
        return;
      }

      const chapterCompleted = await this.processChapter(batchItems[0]!);
      if (!chapterCompleted) {
        this.finishInFlight(batchItems, batchItems);
        this.currentTask = null;
        this.emitProgress();
        return;
      }
      this.completed.chapter += 1;
      this.finishInFlight(batchItems, []);
      const durationMs = Date.now() - startedAt;
      this.recordTiming('chapter', 1, durationMs);
      this.currentTask = null;
      this.dispatch('batch-complete', {
        kind: 'chapter',
        batchSize: 1,
        durationMs,
        remaining: this.pending.length,
      });
      notifyPeerTabs(headBookId);
      this.emitProgress();
    } catch (error) {
      console.warn('[EmbeddingQueue] 批处理失败,继续下一批:', error);
      this.dispatch('error', { error, batchItems });
      if (!EmbeddingService.isReady() || this.serviceRevision !== serviceRevision) {
        this.finishInFlight(batchItems, batchItems);
        this.currentTask = null;
        this.emitProgress();
        return;
      }
      if (head.kind === 'memory') this.failed.memory += batchItems.length;
      else this.failed.chapter += 1;
      this.finishInFlight(batchItems, []);
      this.currentTask = null;
      this.dispatch('batch-complete', {
        kind: head.kind,
        batchSize: batchItems.length,
        durationMs: Date.now() - startedAt,
        remaining: this.pending.length,
      });
      this.emitProgress();
    }
  }

  private static async executeRunLoop(): Promise<void> {
    if (this.pending.length === 0 || this.paused) return;

    if (!(await this.isLocalEmbeddingEnabled())) {
      console.info('[EmbeddingQueue] 本地嵌入未启用,保留 pending 任务');
      return;
    }

    if (!EmbeddingService.isReady()) {
      await EmbeddingService.init();
    }
    if (!EmbeddingService.isReady()) {
      console.warn('[EmbeddingQueue] EmbeddingService 未就绪,等待下次触发');
      return;
    }

    while (this.pending.length > 0 && !this.paused) {
      if (!EmbeddingService.isReady()) break;
      if (!(await this.isLocalEmbeddingEnabled())) {
        console.info('[EmbeddingQueue] 本地嵌入被关闭,停止处理剩余 pending');
        break;
      }
      const { head, headBookId, batchItems } = await this.takeNextBatch();
      await this.runNextBatch(head, headBookId, batchItems);
      await new Promise((r) => setTimeout(r, 0));
    }

    if (this.pending.length === 0 && this.inFlight.length === 0) {
      this.resetSessionAndEmitIdle();
      notifyPeerTabs(null);
    }
  }

  private static async run(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    this.emitProgress();

    try {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
      if (locks && typeof locks.request === 'function') {
        await locks.request(EMBEDDING_QUEUE_LOCK, async () => {
          await this.executeRunLoop();
        });
      } else {
        await this.executeRunLoop();
      }
    } finally {
      this.processing = false;
      this.currentTask = null;
      this.emitProgress();
    }
  }

  /**
   * 处理一批 memory item。保证 completed + failed + unpersisted.length === batchItems.length。
   */
  private static async processMemoryBatch(
    batchItems: QueueItem[],
    serviceRevision: number,
  ): Promise<MemoryBatchResult> {
    let completed = 0;
    let failed = 0;
    const valid: MemoryBatchEntry[] = [];

    const loaded = await Promise.all(
      batchItems.map(async (item) => {
        try {
          const mem = await getMemoryByIdFromDB(item.id);
          return { item, mem };
        } catch {
          return { item, mem: null };
        }
      }),
    );

    for (const { item, mem } of loaded) {
      if (!mem) {
        completed += 1;
        continue;
      }
      if (!item.force && !isMemoryEmbeddingStale(mem)) {
        completed += 1;
        continue;
      }
      const segments = buildMemorySegments(mem);
      if (segments.length === 0) {
        completed += 1;
        continue;
      }
      valid.push({
        item,
        id: item.id,
        segments,
        text: { content: mem.content, summary: mem.summary },
      });
    }

    if (valid.length === 0) {
      return { completed, failed, unpersisted: [] };
    }

    const segmentJobs = valid.flatMap((memory) =>
      memory.segments.map((text) => ({ memoryId: memory.id, text })),
    );
    const vectorsByMemory = new Map<string, number[][]>();
    const inferenceFailedIds = new Set<string>();

    for (let index = 0; index < segmentJobs.length; index += BATCH_SIZE) {
      const batch = segmentJobs.slice(index, index + BATCH_SIZE);
      const vectors = await EmbeddingService.embedBatch(
        batch.map((job) => job.text),
        'document',
      );
      if (!EmbeddingService.isReady() || this.serviceRevision !== serviceRevision) {
        throw new Error('嵌入 Worker 已中断，保留记忆任务等待恢复');
      }
      batch.forEach((job, vectorIndex) => {
        const vector = vectors[vectorIndex];
        if (!vector) {
          inferenceFailedIds.add(job.memoryId);
          return;
        }
        const memoryVectors = vectorsByMemory.get(job.memoryId) ?? [];
        memoryVectors.push(Array.from(vector));
        vectorsByMemory.set(job.memoryId, memoryVectors);
      });
    }

    const unpersisted: QueueItem[] = [];
    for (let index = 0; index < valid.length; index++) {
      if (this.syncGateActive) {
        unpersisted.push(...valid.slice(index).map((entry) => entry.item));
        break;
      }
      const entry = valid[index]!;
      const embeddings = vectorsByMemory.get(entry.id);
      if (
        inferenceFailedIds.has(entry.id) ||
        !embeddings ||
        embeddings.length !== entry.segments.length
      ) {
        failed += 1;
        this.dispatch('error', {
          error: new Error(`记忆 ${entry.id} 向量推理返回空结果`),
          batchItems: [entry.item],
        });
        continue;
      }
      try {
        const written = await updateMemoryEmbeddingInDB(
          entry.id,
          embeddings,
          MEMORY_EMBEDDING_VERSION,
          entry.text,
        );
        if (!written) {
          unpersisted.push(entry.item);
          continue;
        }
        this.memoryPersistRetryCounts.delete(entry.id);
        completed += 1;
        const bookId = await lookupMemoryBookId(entry.id);
        if (bookId) {
          syncMemoryEmbeddingCaches(
            bookId,
            entry.id,
            embeddings,
            MEMORY_EMBEDDING_VERSION,
            entry.text,
          );
          dispatchMemoryChanged({ bookId, memoryId: entry.id, action: 'embedding-updated' });
        }
      } catch (error) {
        console.warn(`[EmbeddingQueue] 持久化 memory embedding 失败 (${entry.id}):`, error);
        const attempts = (this.memoryPersistRetryCounts.get(entry.id) ?? 0) + 1;
        if (attempts <= MAX_MEMORY_PERSIST_RETRIES) {
          this.memoryPersistRetryCounts.set(entry.id, attempts);
          unpersisted.push(entry.item);
        } else {
          this.memoryPersistRetryCounts.delete(entry.id);
          failed += 1;
          this.dispatch('error', { error, batchItems: [entry.item] });
        }
      }
    }

    return { completed, failed, unpersisted };
  }

  /**
   * 处理单个 chapter(内部切 chunk、batch embed、原子写入)
   */
  private static async processChapter(item: QueueItem): Promise<boolean> {
    return ChapterEmbeddingService.embedChapter(
      item.id,
      async () => !this.paused && (await this.isLocalEmbeddingEnabled()),
      { force: item.force },
    );
  }

  // ==========================================================================
  // 测试辅助
  // ==========================================================================
  static __resetForTesting(): void {
    this.pending = [];
    this.inFlight = [];
    this.dirtyWhileInFlight.clear();
    this.inflightScans.clear();
    this.processing = false;
    this.paused = false;
    this.userPaused = false;
    this.syncGateActive = false;
    this.taskGateActive = false;
    this.runScheduled = false;
    this.currentTask = null;
    this.serviceRevision = 0;
    this.totalEnqueued = createZeroKindCounters();
    this.completed = createZeroKindCounters();
    this.failed = createZeroKindCounters();
    this.recentTimings = createEmptyTimings();
    this.memoryPersistRetryCounts.clear();
  }
}
