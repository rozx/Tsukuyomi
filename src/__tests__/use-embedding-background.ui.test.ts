import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, type Router } from 'vue-router';
import { createI18n } from 'vue-i18n';
import messages from '../i18n';
import {
  EmbeddingQueue,
  EMBEDDING_QUEUE_CHANNEL,
  type EmbeddingQueueProgress,
} from '../services/embedding-queue';
import { EmbeddingService } from '../services/embedding-service';
import { ChapterEmbeddingService } from '../services/chapter-embedding-service';
import { MemoryService } from '../services/memory-service';
import { bookMemoryCache, dispatchMemoryChanged } from '../services/memory-cache';
import { MEMORY_EMBEDDING_VERSION } from '../utils/memory-embedding-lookup';
import { useSettingsStore } from '../stores/settings';
import { useBooksStore } from '../stores/books';
import { createEmbeddingBackground } from '../composables/task-center/useEmbeddingBackground';
import { provideTaskCenter } from '../composables/task-center/useTaskCenter';
import TaskCenterEmbeddingSection from '../components/task-center/TaskCenterEmbeddingSection.vue';
import type { Memory } from '../models/memory';

type Listener = (event: CustomEvent) => void;
let queueListeners: Record<string, Listener> = {};

function progress(patch: Partial<EmbeddingQueueProgress> = {}): EmbeddingQueueProgress {
  const pending = patch.pending ?? 0;
  const inFlight = patch.inFlight ?? 0;
  const remaining = patch.remaining ?? pending + inFlight;
  return {
    total: 0,
    completed: 0,
    failed: 0,
    inFlight,
    pending,
    remaining,
    etaMs: 0,
    running: false,
    paused: false,
    userPaused: false,
    syncGated: false,
    taskGated: false,
    breakdown: {
      memory: { total: 0, completed: 0, failed: 0, inFlight: 0, pending: 0, remaining: 0 },
      chapter: { total: 0, completed: 0, failed: 0, inFlight: 0, pending: 0, remaining: 0 },
    },
    currentTask: null,
    ...patch,
  };
}

const emitProgress = async (patch: Partial<EmbeddingQueueProgress>) => {
  queueListeners.progress?.(new CustomEvent('progress', { detail: progress(patch) }));
  await nextTick();
};

const settle = async () => {
  await vi.advanceTimersByTimeAsync(150);
  await nextTick();
};

let app: App | undefined;
let chapterStatsSpy: ReturnType<typeof vi.spyOn>;
let memories: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  queueListeners = {};
  vi.spyOn(EmbeddingQueue, 'addEventListener').mockImplementation((type, listener) => {
    queueListeners[type] = listener;
    return () => delete queueListeners[type];
  });
  vi.spyOn(EmbeddingService, 'getStatus').mockReturnValue('ready');
  chapterStatsSpy = vi
    .spyOn(ChapterEmbeddingService, 'getBookEmbeddingStats')
    .mockResolvedValue({ embedded: 0, total: 3, stale: 0 });
  memories = vi.spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue([]);
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(path: string, options: { initial?: Partial<EmbeddingQueueProgress> } = {}) {
  vi.spyOn(EmbeddingQueue, 'getProgress').mockReturnValue(progress(options.initial));
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().settings.enableLocalEmbedding = true;
  const books = useBooksStore();
  books.books = (
    [
      ['b1', '当前书'],
      ['b2', '另一本书'],
    ] as const
  ).map(
    ([id, title]) =>
      ({
        id,
        title,
        createdAt: new Date(0),
        lastEdited: new Date(0),
        volumes: [
          {
            id: `${id}-v`,
            title: '卷一',
            chapters: ['c1', 'c2', 'c3'].map((chapter) => ({
              id: `${id}-${chapter}`,
              title: chapter,
              createdAt: new Date(0),
              lastEdited: new Date(0),
            })),
          },
        ],
      }) as never,
  );
  books.isLoaded = true;
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { render: () => null } },
      { path: '/books/:id', component: { render: () => null } },
      { path: '/settings', component: { render: () => null } },
    ],
  });
  await router.push(path);
  const visible = ref(false);
  let bg!: ReturnType<typeof createEmbeddingBackground>;
  app = createApp(
    defineComponent({
      setup() {
        bg = createEmbeddingBackground({ visible: () => visible.value });
        return () => null;
      },
    }),
  );
  app.use(pinia).use(router).mount(document.createElement('div'));
  await nextTick();
  return { bg, visible, router, settings: useSettingsStore() };
}

const memory = (id: string, embeddingModel: string | undefined, vector: boolean): Memory =>
  ({
    id,
    bookId: 'b1',
    summary: '短摘要',
    content: '短内容',
    embeddings: vector ? [[0.1, 0.2]] : undefined,
    embeddingModel,
  }) as unknown as Memory;

describe('后台向量化：队列状态', () => {
  it('初始状态由 getProgress 同步读取，之后随进度事件更新', async () => {
    const { bg } = await mount('/', { initial: { pending: 5, running: true, etaMs: 4000 } });
    expect(bg.progress.value.pending).toBe(5);
    expect(bg.progress.value.etaMs).toBe(4000);
    await emitProgress({ pending: 2, running: true });
    expect(bg.progress.value.pending).toBe(2);
  });

  it('运行期间批次间隙保留最后的任务，队列空闲后才清除', async () => {
    const task = { kind: 'chapter' as const, bookId: 'b1', itemCount: 8 };
    const { bg } = await mount('/books/b1', { initial: { running: true, currentTask: task } });
    expect(bg.currentTask.value).toEqual(task);
    await emitProgress({ running: true, currentTask: null });
    expect(bg.currentTask.value).toEqual(task);
    await emitProgress({ running: false, currentTask: null });
    expect(bg.currentTask.value).toBeNull();
  });

  it('处理别的书时标明书名', async () => {
    const task = { kind: 'memory' as const, bookId: 'b2', itemCount: 3 };
    const { bg, router } = await mount('/books/b1', {
      initial: { running: true, currentTask: task },
    });
    expect(bg.processingOtherBook.value).toBe(true);
    expect(bg.currentTaskBookTitle.value).toBe('另一本书');
    await router.push('/books/b2');
    await nextTick();
    expect(bg.processingOtherBook.value).toBe(false);
  });

  it('同步闸门与用户暂停分开反映', async () => {
    const { bg } = await mount('/', {
      initial: { pending: 3, paused: true, syncGated: true, userPaused: false },
    });
    expect(bg.syncGated.value).toBe(true);
    expect(bg.userPaused.value).toBe(false);
  });
});

describe('后台向量化：本书统计', () => {
  it('章节统计直接复用 getBookEmbeddingStats 单一事实源，记忆统计对齐 isMemoryEmbeddingStale', async () => {
    chapterStatsSpy.mockResolvedValue({ embedded: 1, total: 2, stale: 1 });
    memories.mockResolvedValue([
      memory('m1', MEMORY_EMBEDDING_VERSION, true),
      memory('m2', 'old-model', true),
      memory('m3', undefined, false),
    ]);
    const { bg, visible } = await mount('/books/b1');
    visible.value = true;
    await settle();
    expect(chapterStatsSpy).toHaveBeenCalledWith('b1');
    expect(bg.chapterStats.value).toEqual({ embedded: 1, total: 2 });
    expect(bg.memoryStats.value).toEqual({ embedded: 1, total: 3 });
    expect(bg.staleCounts.value).toEqual({ chapter: 1, memory: 1 });
  });

  it('只在可见时刷新：合并一批事件，忽略访问时间变化，隐藏后不再读取', async () => {
    const { visible } = await mount('/books/b1');
    await settle();
    expect(chapterStatsSpy).not.toHaveBeenCalled();
    expect(memories).not.toHaveBeenCalled();

    visible.value = true;
    await settle();
    expect(chapterStatsSpy).toHaveBeenCalledTimes(1);
    chapterStatsSpy.mockClear();
    memories.mockClear();
    for (let index = 0; index < 8; index++) {
      dispatchMemoryChanged({ bookId: 'b1', memoryId: `m${index}`, action: 'embedding-updated' });
    }
    await settle();
    expect(chapterStatsSpy).toHaveBeenCalledTimes(1);
    expect(memories).toHaveBeenCalledTimes(1);

    chapterStatsSpy.mockClear();
    dispatchMemoryChanged({ bookId: 'b1', action: 'accessed' });
    await settle();
    expect(chapterStatsSpy).not.toHaveBeenCalled();

    visible.value = false;
    dispatchMemoryChanged({ bookId: 'b1', action: 'embedding-updated' });
    queueListeners['batch-complete']?.(new CustomEvent('batch-complete'));
    await settle();
    expect(chapterStatsSpy).not.toHaveBeenCalled();
  });

  it('不在书籍页时不计算本书统计', async () => {
    const { bg, visible } = await mount('/settings');
    visible.value = true;
    await settle();
    expect(bg.bookId.value).toBeUndefined();
    expect(chapterStatsSpy).not.toHaveBeenCalled();
    expect(memories).not.toHaveBeenCalled();
  });

  it('收到其他标签页的 BroadcastChannel 统计变更通知时刷新当前书统计', async () => {
    const channelState: { onMessage: ((event: MessageEvent) => void) | null } = {
      onMessage: null,
    };
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor(public readonly name: string) {}
        set onmessage(cb: ((event: MessageEvent) => void) | null) {
          if (this.name === EMBEDDING_QUEUE_CHANNEL) channelState.onMessage = cb;
        }
        close() {}
      },
    );
    const { visible } = await mount('/books/b1');
    visible.value = true;
    await settle();
    expect(chapterStatsSpy).toHaveBeenCalledTimes(1);
    chapterStatsSpy.mockClear();

    channelState.onMessage?.(
      new MessageEvent('message', { data: { type: 'stats-changed', bookId: 'b1' } }),
    );
    await settle();
    expect(chapterStatsSpy).toHaveBeenCalledTimes(1);
  });

  it('收到其他标签页的通知时先失效本书记忆缓存，统计不再读到缓存里的旧向量', async () => {
    const channelState: { onMessage: ((event: MessageEvent) => void) | null } = {
      onMessage: null,
    };
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor(public readonly name: string) {}
        set onmessage(cb: ((event: MessageEvent) => void) | null) {
          if (this.name === EMBEDDING_QUEUE_CHANNEL) channelState.onMessage = cb;
        }
        close() {}
      },
    );
    // 本标签页的 60 秒书籍缓存仍是旧数据；另一标签页已把向量写进数据库
    bookMemoryCache.set('b1', {
      data: [memory('m1', undefined, false)],
      expiresAt: Date.now() + 60_000,
    });
    memories.mockImplementation((id: string) =>
      Promise.resolve(
        bookMemoryCache.get(id)?.data ?? [memory('m1', MEMORY_EMBEDDING_VERSION, true)],
      ),
    );
    try {
      const { bg, visible } = await mount('/books/b1');
      visible.value = true;
      await settle();
      expect(bg.memoryStats.value).toEqual({ embedded: 0, total: 1 });

      channelState.onMessage?.(
        new MessageEvent('message', { data: { type: 'stats-changed', bookId: 'b1' } }),
      );
      await settle();
      expect(bg.memoryStats.value).toEqual({ embedded: 1, total: 1 });
    } finally {
      bookMemoryCache.delete('b1');
    }
  });
});

describe('后台向量化：操作', () => {
  it('补齐缺失同时补章节与记忆，重建只补章节，暂停 / 继续作用于嵌入队列', async () => {
    const chapterBacklog = vi.spyOn(EmbeddingQueue, 'enqueueChapterBacklog').mockResolvedValue(0);
    const memoryBacklog = vi.spyOn(EmbeddingQueue, 'enqueueBacklog').mockResolvedValue(0);
    const recompute = vi
      .spyOn(EmbeddingQueue, 'enqueueAllChaptersForRecompute')
      .mockResolvedValue(0);
    const pause = vi.spyOn(EmbeddingQueue, 'pause').mockImplementation(() => undefined);
    const resume = vi.spyOn(EmbeddingQueue, 'resume').mockImplementation(() => undefined);
    const { bg } = await mount('/books/b1');

    await bg.backfill();
    expect(chapterBacklog).toHaveBeenCalledWith('b1');
    expect(memoryBacklog).toHaveBeenCalledWith('b1');
    await bg.rebuildChapters();
    expect(recompute).toHaveBeenCalledWith('b1');
    bg.pause();
    expect(pause).toHaveBeenCalled();
    bg.resume();
    expect(resume).toHaveBeenCalled();
  });

  it('扫描期间禁用操作防止重入，同步闸门生效时同样禁用操作', async () => {
    let releaseScan!: () => void;
    const scanBlock = new Promise<number>((resolve) => {
      releaseScan = () => resolve(2);
    });
    const chapterBacklog = vi
      .spyOn(EmbeddingQueue, 'enqueueChapterBacklog')
      .mockReturnValue(scanBlock);
    vi.spyOn(EmbeddingQueue, 'enqueueBacklog').mockResolvedValue(0);
    const { bg } = await mount('/books/b1');

    const pending = bg.backfill();
    expect(bg.scanning.value).toBe(true);
    expect(bg.actionsDisabled.value).toBe(true);
    // 扫描进行中再次点击被拦截
    void bg.backfill();
    expect(chapterBacklog).toHaveBeenCalledTimes(1);

    releaseScan();
    await pending;
    expect(bg.scanning.value).toBe(false);
    expect(bg.actionsDisabled.value).toBe(false);

    await emitProgress({ paused: true, syncGated: true });
    expect(bg.actionsDisabled.value).toBe(true);
  });

  it('用户主动暂停时点击补齐或重建会自动恢复队列执行', async () => {
    vi.spyOn(EmbeddingQueue, 'enqueueChapterBacklog').mockResolvedValue(3);
    vi.spyOn(EmbeddingQueue, 'enqueueBacklog').mockResolvedValue(0);
    const resume = vi.spyOn(EmbeddingQueue, 'resume').mockImplementation(() => undefined);
    const { bg } = await mount('/books/b1', {
      initial: { paused: true, userPaused: true, syncGated: false },
    });

    await bg.backfill();
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('重建旧向量只重建有旧向量的类型；有任务入队时隐藏提示，无任务入队则保留提示', async () => {
    chapterStatsSpy.mockResolvedValue({ embedded: 1, total: 2, stale: 1 });
    const chapterBacklog = vi.spyOn(EmbeddingQueue, 'enqueueChapterBacklog').mockResolvedValue(1);
    const memoryBacklog = vi.spyOn(EmbeddingQueue, 'enqueueBacklog').mockResolvedValue(0);
    const { bg, visible } = await mount('/books/b1');
    visible.value = true;
    await settle();
    expect(bg.showStale.value).toBe(true);

    await bg.rebuildStale();
    expect(chapterBacklog).toHaveBeenCalledWith('b1');
    expect(memoryBacklog).not.toHaveBeenCalled();
    expect(bg.showStale.value).toBe(false);

    // 队列结束回到空闲后复位，再次点重建但未入队 0 条时不应永久隐藏
    await emitProgress({ running: true, inFlight: 1, remaining: 1 });
    await emitProgress({ running: false, inFlight: 0, remaining: 0 });
    expect(bg.showStale.value).toBe(true);
    chapterBacklog.mockResolvedValueOnce(0);
    await bg.rebuildStale();
    expect(bg.showStale.value).toBe(true);
  });

  it('不在书籍页时补齐与重建不做任何事', async () => {
    const chapterBacklog = vi.spyOn(EmbeddingQueue, 'enqueueChapterBacklog').mockResolvedValue(0);
    const { bg } = await mount('/');
    bg.backfill();
    bg.rebuildChapters();
    expect(chapterBacklog).not.toHaveBeenCalled();
  });

  it('测试查询打开对话框，换书或离开书籍页时关闭；本地嵌入关闭时区不可用', async () => {
    const { bg, settings, router } = await mount('/books/b1');
    expect(bg.enabled.value).toBe(true);
    bg.openTestQuery();
    expect(bg.testQueryVisible.value).toBe(true);
    await router.push('/books/b2');
    await nextTick();
    expect(bg.testQueryVisible.value).toBe(false);
    settings.settings.enableLocalEmbedding = false;
    await nextTick();
    expect(bg.enabled.value).toBe(false);
  });
});

describe('后台向量化：嵌入设置', () => {
  it('「嵌入设置」带分区参数打开设置页，不改动会同步的「上次打开分区」', async () => {
    const { bg, router, settings } = await mount('/books/b1');
    const save = vi.spyOn(settings, 'setLastOpenedSettingsTab').mockResolvedValue();
    await bg.openSettings();
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query.tab).toBe('embedding');
    expect(save).not.toHaveBeenCalled();
  });
});

describe('后台向量化：chip 活动判断', () => {
  it('有待处理或正在处理且未暂停时为活动；任务中心从未打开也能判断', async () => {
    const { bg } = await mount('/', { initial: { pending: 4 } });
    expect(bg.active.value).toBe(true);
    await emitProgress({ running: true, pending: 0 });
    expect(bg.active.value).toBe(true);
    await emitProgress({ running: false, pending: 0 });
    expect(bg.active.value).toBe(false);
  });

  it('用户暂停、同步挂起或本地嵌入关闭时视为空闲', async () => {
    const { bg, settings } = await mount('/', { initial: { pending: 4 } });
    await emitProgress({ pending: 4, paused: true, userPaused: true });
    expect(bg.active.value).toBe(false);
    await emitProgress({ pending: 4, paused: true, syncGated: true });
    expect(bg.active.value).toBe(false);
    await emitProgress({ pending: 4 });
    expect(bg.active.value).toBe(true);
    settings.settings.enableLocalEmbedding = false;
    await nextTick();
    expect(bg.active.value).toBe(false);
  });
});

describe('后台向量化：TaskCenterEmbeddingSection 展示', () => {
  it('区头角标显示 remaining（最后 1 项进行中不归 0），并展示会话进度与失败数', async () => {
    vi.spyOn(EmbeddingQueue, 'getProgress').mockReturnValue(
      progress({
        total: 10,
        completed: 8,
        failed: 1,
        inFlight: 1,
        pending: 0,
        remaining: 1,
        running: true,
        currentTask: { kind: 'chapter', bookId: 'b1', itemCount: 1 },
      }),
    );
    const pinia = createPinia();
    setActivePinia(pinia);
    useSettingsStore().settings.enableLocalEmbedding = true;
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/books/:id', component: { render: () => null } }],
    });
    await router.push('/books/b1');
    const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages });
    const container = document.createElement('div');
    document.body.appendChild(container);
    app = createApp(
      defineComponent({
        setup() {
          const center = provideTaskCenter();
          center.setOpen(true);
          if (center.embeddingCollapsed.value) {
            center.toggleEmbeddingCollapsed();
          }
          return () => h(TaskCenterEmbeddingSection);
        },
      }),
    );
    app.use(pinia).use(router).use(i18n).mount(container);
    await nextTick();

    const headerCount = container.querySelector('.tc-sh-count')?.textContent?.trim();
    expect(headerCount).toBe('1');
    expect(container.textContent).toContain('8 / 10');
    expect(container.textContent).toContain('1 项失败');
    container.remove();
  });

  it('翻译任务闸门生效且非同步挂起时展示「翻译中，稍后继续」提示', async () => {
    vi.spyOn(EmbeddingQueue, 'getProgress').mockReturnValue(
      progress({
        pending: 3,
        remaining: 3,
        paused: true,
        userPaused: false,
        syncGated: false,
        taskGated: true,
      }),
    );
    const pinia = createPinia();
    setActivePinia(pinia);
    useSettingsStore().settings.enableLocalEmbedding = true;
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/books/:id', component: { render: () => null } }],
    });
    await router.push('/books/b1');
    const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages });
    const container = document.createElement('div');
    document.body.appendChild(container);
    app = createApp(
      defineComponent({
        setup() {
          const center = provideTaskCenter();
          center.setOpen(true);
          return () => h(TaskCenterEmbeddingSection);
        },
      }),
    );
    app.use(pinia).use(router).use(i18n).mount(container);
    await nextTick();

    expect(container.textContent).toContain('翻译中，稍后继续');
    container.remove();
  });
});
