/**
 * 回归测试：本地嵌入没有生效时（设置关闭，或手机端强制关闭），记忆面板与记忆详情
 * 不应显示「向量化进行中」。
 *
 * 背景 bug：嵌入关闭时保存记忆仍会入队，队列只保留 pending、不会处理。
 * 记忆面板只看队列有没有 pending 就显示转圈的进度横幅，永远停在 0 / N；
 * 详情里的「向量化」按钮点下去入队后也一直转圈。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, h, nextTick, ref } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import messages from '../i18n';
import { translateText } from '../i18n/translate';
import MemoryDetailDialog from '../components/novel/MemoryDetailDialog.vue';
import MemoryPanel from '../components/novel/MemoryPanel.vue';
import { MemoryService } from '../services/memory-service';
import { dispatchMemoryChanged } from '../services/memory-cache';
import * as lookup from '../utils/memory-embedding-lookup';
import { EmbeddingQueue, type EmbeddingQueueProgress } from '../services/embedding-queue';
import { useSettingsStore } from '../stores/settings';
import { setPlatformOverride } from '../utils/platform';

const feedback = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({ useToastWithHistory: () => feedback }));

let app: App | undefined;
let pinia: Pinia;

it('三语记忆编辑提示只说明 AI 自行维护触发词，用户无需维护', () => {
  for (const locale of ['zh-CN', 'zh-TW', 'en-US'] as const) {
    const hint = translateText(locale, 'memoryUi.retrievalHint');
    expect(hint).toMatch(/AI (助手|助理|assistant)/i);
    expect(hint).toContain('@trigger');
    expect(hint).toMatch(/无需手动|無需手動|no manual/i);
    expect(hint).not.toMatch(/可以请|可以請|ask the/i);
  }
});

const book = {
  id: 'b',
  title: '用户书名',
  targetLanguage: 'zh-CN' as const,
  createdAt: new Date(),
  lastEdited: new Date(),
};

/** 队列里有 3 条待处理、没有在跑：嵌入关闭时保存记忆后的样子 */
const pendingProgress: EmbeddingQueueProgress = {
  total: 3,
  completed: 0,
  failed: 0,
  inFlight: 0,
  pending: 3,
  remaining: 3,
  etaMs: null,
  running: false,
  paused: false,
  userPaused: false,
  syncGated: false,
  taskGated: false,
  breakdown: {
    memory: { total: 3, completed: 0, failed: 0, inFlight: 0, pending: 3, remaining: 3 },
    chapter: { total: 0, completed: 0, failed: 0, inFlight: 0, pending: 0, remaining: 0 },
  },
  currentTask: null,
};

const unembeddedMemory = {
  id: 'memory01',
  bookId: 'b',
  summary: '用户摘要',
  content: '用户记忆正文',
  createdAt: 1000,
  lastAccessedAt: 1000,
};

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(EmbeddingQueue, 'getProgress').mockReturnValue(pendingProgress);
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  setPlatformOverride(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  feedback.add.mockClear();
  document.body.innerHTML = '';
});

const setEmbedding = (enabled: boolean, { mobile = false } = {}) => {
  useSettingsStore().settings.enableLocalEmbedding = enabled;
  setPlatformOverride({ is: { mobile } });
};

const mount = (render: () => ReturnType<typeof h>) => {
  app = createApp({ setup: () => render });
  // 与测试共用 beforeEach 里激活的 pinia，设置的开关才能被组件读到
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale: 'en-US', messages }))
    .use(PrimeVue)
    .use(ToastService)
    .use(ConfirmationService)
    .mount(document.body.appendChild(document.createElement('div')));
};

const progressText = 'Embedding progress: 0 / 3 memories';
const reembedButton = () =>
  document.querySelector<HTMLButtonElement>('button[title="Rebuild this book’s embeddings"]');
const embedButton = () =>
  [...document.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Generate an embedding for this memory',
  );

describe('本地嵌入未生效时的记忆界面', () => {
  it('嵌入关闭：记忆面板不显示向量化进度，重新向量化按钮不可用', async () => {
    setEmbedding(false);
    mount(() => h(MemoryPanel, { book }));
    await nextTick();
    expect(document.body.textContent).toContain('Memory management');
    expect(document.body.textContent).not.toContain(progressText);
    expect(reembedButton()?.disabled).toBe(true);
  });

  it('手机端（设置开着也强制关闭）：记忆面板不显示向量化进度', async () => {
    setEmbedding(true, { mobile: true });
    mount(() => h(MemoryPanel, { book }));
    await nextTick();
    expect(document.body.textContent).toContain('Memory management');
    expect(document.body.textContent).not.toContain(progressText);
  });

  it('嵌入开启：队列有待处理时仍显示向量化进度', async () => {
    setEmbedding(true);
    mount(() => h(MemoryPanel, { book }));
    await nextTick();
    expect(document.body.textContent).toContain(progressText);
  });

  it('嵌入关闭：记忆详情不提供「向量化」按钮', async () => {
    setEmbedding(false);
    mount(() => h(MemoryDetailDialog, { visible: true, bookId: 'b', memory: unembeddedMemory }));
    await nextTick();
    expect(document.body.textContent).toContain('用户记忆正文');
    expect(embedButton()).toBeUndefined();
  });

  it('嵌入开启：未向量化的记忆详情提供「向量化」按钮', async () => {
    setEmbedding(true);
    mount(() => h(MemoryDetailDialog, { visible: true, bookId: 'b', memory: unembeddedMemory }));
    await nextTick();
    expect(embedButton()).toBeDefined();
  });
});

it('详情在本条向量写回时刷新状态和模型，迟到结果不能串到另一条', async () => {
  setEmbedding(true);
  const saved = {
    ...unembeddedMemory,
    embeddingModel: lookup.MEMORY_EMBEDDING_VERSION,
    embeddings: [[1, 0]],
  };
  const read = vi.spyOn(lookup, 'getMemoryByIdFromDB').mockResolvedValue(saved);
  const memory = ref(unembeddedMemory);
  mount(() => h(MemoryDetailDialog, { visible: true, bookId: 'b', memory: memory.value }));
  await nextTick();
  const notify = (bookId: string) =>
    dispatchMemoryChanged({ action: 'embedding-updated', bookId, memoryId: saved.id });
  const edit = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === translateText('en-US', 'memoryUi.edit'),
  );
  edit!.click();
  await nextTick();
  const draft = document.querySelector<HTMLTextAreaElement>('textarea')!;
  draft.value = '未保存草稿';
  draft.dispatchEvent(new Event('input', { bubbles: true }));
  notify('other');
  expect(read).not.toHaveBeenCalled();
  notify('b');
  await vi.waitFor(() => expect(embedButton()).toBeUndefined());
  expect(document.body.textContent).toContain(saved.embeddingModel);
  expect(document.querySelector('textarea')?.value).toBe('未保存草稿');
  [...document.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === translateText('en-US', 'memoryUi.cancel'))!
    .click();
  await nextTick();

  const late = Promise.withResolvers<typeof saved>();
  read.mockReturnValueOnce(late.promise);
  notify('b');
  memory.value = { ...unembeddedMemory, id: 'other' };
  await nextTick();
  late.resolve(saved);
  await late.promise;
  await nextTick();
  expect(embedButton()).toBeDefined();
  expect(document.body.textContent).not.toContain(saved.embeddingModel);
});

it('本书向量变化合并刷新活动搜索，忽略访问事件和其他书籍', async () => {
  setEmbedding(true);
  vi.useFakeTimers();
  try {
    vi.spyOn(MemoryService, 'getAllMemories').mockResolvedValue([]);
    const search = vi
      .spyOn(MemoryService, 'searchMemories')
      .mockResolvedValueOnce([])
      .mockResolvedValue([unembeddedMemory]);
    mount(() => h(MemoryPanel, { book }));
    await nextTick();
    const input = document.querySelector<HTMLInputElement>('input.search-input')!;
    input.value = '剧情';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(350);
    dispatchMemoryChanged({ bookId: 'other', action: 'embedding-updated' });
    dispatchMemoryChanged({ bookId: 'b', action: 'accessed' });
    await vi.advanceTimersByTimeAsync(600);
    expect(search).toHaveBeenCalledTimes(1);
    dispatchMemoryChanged({ bookId: 'b', action: 'updated' });
    dispatchMemoryChanged({ bookId: 'b', action: 'embedding-updated' });
    await vi.advanceTimersByTimeAsync(600);
    expect(search).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain(unembeddedMemory.summary);
    dispatchMemoryChanged({ bookId: 'b', action: 'deleted' });
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(600);
    expect(search).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('切书后旧列表的迟到回调不会覆盖当前书', async () => {
  const previous = Promise.withResolvers<(typeof unembeddedMemory)[]>();
  vi.spyOn(MemoryService, 'getAllMemories')
    .mockReturnValueOnce(previous.promise)
    .mockResolvedValue([{ ...unembeddedMemory, bookId: 'next', summary: '新书摘要' }]);
  const current = ref(book);
  mount(() => h(MemoryPanel, { book: current.value }));
  await nextTick();
  current.value = { ...book, id: 'next' };
  await vi.waitFor(() => expect(document.body.textContent).toContain('新书摘要'));
  previous.resolve([unembeddedMemory]);
  await previous.promise;
  await nextTick();
  expect(document.body.textContent).toContain('新书摘要');
  expect(document.body.textContent).not.toContain(unembeddedMemory.summary);
});

it('连续输入时旧的重排请求不能覆盖后来的结果', async () => {
  setEmbedding(true);
  vi.useFakeTimers();
  try {
    let resolveOld!: (rows: (typeof unembeddedMemory)[]) => void;
    const first = new Promise<(typeof unembeddedMemory)[]>((resolve) => {
      resolveOld = resolve;
    });
    vi.spyOn(MemoryService, 'getAllMemories').mockResolvedValue([]);
    vi.spyOn(MemoryService, 'searchMemories')
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce([{ ...unembeddedMemory, summary: '新的结果' }]);
    mount(() => h(MemoryPanel, { book }));
    await nextTick();
    const input = document.querySelector<HTMLInputElement>('input.search-input')!;
    for (const query of ['旧', '新']) {
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await nextTick();
      await vi.advanceTimersByTimeAsync(350);
    }
    expect(document.body.textContent).toContain('新的结果');
    resolveOld([unembeddedMemory]);
    await vi.advanceTimersByTimeAsync(1);
    expect(document.body.textContent).toContain('新的结果');
  } finally {
    vi.useRealTimers();
  }
});
