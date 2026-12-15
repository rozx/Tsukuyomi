import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, nextTick, ref } from 'vue';
import type { App } from 'vue';
import { bookFixture, translationChapter } from './book-fixture';
import { getDB } from '../utils/indexed-db';
import { MemoryService } from '../services/memory-service';
import { dispatchMemoryChanged } from '../services/memory-cache';
import { EmbeddingService } from '../services/embedding-service';
import { setNameTranslation } from '../services/localization/selection';
import { getRelatedMemoriesForChunk } from '../services/ai/tasks/utils/context-builder';
import {
  getLastScoreBreakdowns,
  buildChapterSemanticQuery,
  clearLastScoreBreakdowns,
} from 'src/services/agent-base/chunk/chunk-memories';
import { useMemoryReferences } from '../composables/book-details/useMemoryReferences';
import type { Novel, Terminology, CharacterSetting } from '../models/novel';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  clearLastScoreBreakdowns();
});
async function fixture() {
  const chapter = translationChapter('c', '11111111');
  chapter.content![0]!.text = 'Shared source';
  chapter.title = setNameTranslation(
    { original: '原始名称', translation: { id: 'cn', translation: '简中标题秘密', aiModelId: '' } },
    'en-US',
    { id: 'en', translation: 'English heading', aiModelId: '' },
    { counter: 3, actorId: 'a' },
    0,
  );
  const { books, pinia } = await bookFixture([chapter]);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
  const en = await MemoryService.createMemory('fixture-book', 'English heading', 'English heading');
  const cn = await MemoryService.createMemory('fixture-book', '简中标题秘密', '简中标题秘密');
  const book = ref<Novel | undefined>(books.getBookById('fixture-book'));
  const selected = ref(chapter);
  const terms = ref<Terminology[]>([]);
  const characters = ref<CharacterSetting[]>([]);
  let preview!: ReturnType<typeof useMemoryReferences>;
  app = createApp({
    setup() {
      preview = useMemoryReferences(book, selected, terms, characters);
      return () => null;
    },
  });
  app.use(pinia).mount(document.createElement('div'));
  return { book, selected, terms, characters, preview, en, cn };
}
describe('页面记忆预览目标与请求归属', () => {
  it('预览回退不更新共享记忆访问时间或书籍修改序号', async () => {
    const { preview } = await fixture();
    const memory = await MemoryService.createMemory(
      'fixture-book',
      'Shared fallback',
      'Shared fallback',
    );
    const db = await getDB();
    const before = await db.get('memories', memory.id);
    const revision = await db.get('book-revisions', 'fixture-book');
    vi.spyOn(MemoryService, 'getAllBookMemories').mockRejectedValue(
      new Error('fixture scoring unavailable'),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(memory.id);
    expect(await db.get('memories', memory.id)).toEqual(before);
    expect(await db.get('book-revisions', 'fixture-book')).toEqual(revision);
  });

  it('评分读取失败时预览和实际注入回退相同的最近记忆', async () => {
    const { selected, preview } = await fixture();
    const memory = await MemoryService.createMemory(
      'fixture-book',
      '用户原有剧情内容',
      'Shared fallback',
    );
    vi.spyOn(MemoryService, 'getAllBookMemories').mockRejectedValue(
      new Error('fixture scoring unavailable'),
    );
    vi.spyOn(MemoryService, 'getRecentMemories').mockResolvedValue([memory]);
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toEqual([memory.id]);
    const prompt = await getRelatedMemoriesForChunk(
      'fixture-book',
      'Shared source',
      15,
      'c',
      [],
      [],
      buildChapterSemanticQuery(selected.value, 'en-US'),
      'en-US',
    );
    expect(prompt).toContain(`[${memory.id}] Shared fallback`);
    expect(getLastScoreBreakdowns('fixture-book')).toEqual({});
  });

  it('旧预览晚返回不能覆盖真实注入任务的评分旁路', async () => {
    const { book, selected, preview } = await fixture();
    const original = MemoryService.getAllBookMemories.bind(MemoryService);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    vi.spyOn(MemoryService, 'getAllBookMemories').mockImplementation(async (...args) => {
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
      }
      return original(...args);
    });
    const pending = preview.refreshReferencedMemories();
    await entered.promise;
    book.value = { ...book.value!, targetLanguage: 'zh-CN' };
    await getRelatedMemoriesForChunk(
      'fixture-book',
      'Shared source',
      15,
      'c',
      [],
      [],
      buildChapterSemanticQuery(selected.value, 'zh-CN'),
      'zh-CN',
    );
    const fresh = getLastScoreBreakdowns('fixture-book');
    expect(fresh).toBeDefined();
    release.resolve();
    await pending;
    expect(getLastScoreBreakdowns('fixture-book')).toEqual(fresh);
  });

  it('页面目标译名预览使用完整语言槽，实体改变和缺失目标都会刷新', async () => {
    const { book, selected, terms, preview } = await fixture();
    selected.value.title = '';
    const owner = setNameTranslation(
      {
        original: '原术语',
        translation: { id: 'term-cn', translation: '简中专名', aiModelId: '' },
      },
      'en-US',
      { id: 'term-en', translation: 'Silver blade', aiModelId: '' },
      { counter: 4, actorId: 'a' },
      0,
    );
    terms.value = [{ id: 'term', name: '原术语', ...owner }];
    const memory = await MemoryService.createMemory('fixture-book', 'Silver blade', 'Silver blade');
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(memory.id);
    book.value = { ...book.value!, targetLanguage: 'zh-TW' };
    await nextTick();
    expect(preview.usedMemoryReferences.value).toEqual([]);
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value).toEqual([]);
  });
  it('正文同长度修改或标题更新会废弃等待中的预览', async () => {
    const { selected, preview } = await fixture();
    const original = MemoryService.getAllBookMemories.bind(MemoryService);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(MemoryService, 'getAllBookMemories').mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    const pending = preview.refreshReferencedMemories();
    await entered.promise;
    selected.value.content![0]!.text = 'Other content';
    selected.value.title = 'Changed title';
    release.resolve();
    await pending;
    expect(preview.usedMemoryReferences.value).toEqual([]);
  });

  it('旧英文预览晚返回不能覆盖切目标后的新结果或加载状态', async () => {
    const { book, preview, cn } = await fixture();
    const original = MemoryService.getAllBookMemories.bind(MemoryService);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    vi.spyOn(MemoryService, 'getAllBookMemories').mockImplementation(async (...args) => {
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
      }
      return original(...args);
    });
    const pending = preview.refreshReferencedMemories();
    await entered.promise;
    book.value = { ...book.value!, targetLanguage: 'zh-CN' };
    await nextTick();
    await preview.refreshReferencedMemories();
    const fresh = structuredClone(preview.usedMemoryReferences.value.map((row) => ({ ...row })));
    expect(fresh.map((row) => row.memoryId)).toContain(cn.id);
    release.resolve();
    await pending;
    expect(preview.usedMemoryReferences.value).toEqual(fresh);
    expect(preview.isLoadingMemoryReferences.value).toBe(false);
  });
  it('切目标后旧请求在防抖窗口返回也不能展示旧目标预览', async () => {
    const { book, preview } = await fixture();
    const original = MemoryService.getAllBookMemories.bind(MemoryService);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(MemoryService, 'getAllBookMemories').mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    const pending = preview.refreshReferencedMemories();
    await entered.promise;
    book.value = { ...book.value!, targetLanguage: 'zh-TW' };
    await nextTick();
    release.resolve();
    await pending;
    expect(preview.usedMemoryReferences.value).toEqual([]);
  });
  it('页面卸载后未完成预览不再写入状态', async () => {
    const { preview } = await fixture();
    const original = MemoryService.getAllBookMemories.bind(MemoryService);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(MemoryService, 'getAllBookMemories').mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    const pending = preview.refreshReferencedMemories();
    await entered.promise;
    app!.unmount();
    app = undefined;
    release.resolve();
    await pending;
    expect(preview.usedMemoryReferences.value).toEqual([]);
    expect(preview.isLoadingMemoryReferences.value).toBe(false);
  });

  it('本书记忆向量写回后自动重查预览，无需等待章节队列空闲', async () => {
    const { preview, en } = await fixture();
    await preview.refreshReferencedMemories();
    const read = vi.spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue([]);
    vi.useFakeTimers();
    try {
      const notify = () =>
        dispatchMemoryChanged({
          action: 'embedding-updated',
          bookId: en.bookId,
          memoryId: en.id,
        });
      dispatchMemoryChanged({ action: 'accessed', bookId: en.bookId });
      dispatchMemoryChanged({ action: 'embedding-updated', bookId: 'other' });
      await vi.advanceTimersByTimeAsync(600);
      expect(read).not.toHaveBeenCalled();
      notify();
      notify();
      await vi.advanceTimersByTimeAsync(600);
      expect(read).toHaveBeenCalledTimes(1);
      expect(preview.usedMemoryReferences.value).toEqual([]);
      app!.unmount();
      app = undefined;
      notify();
      await vi.advanceTimersByTimeAsync(600);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('英文目标标题与实际预览评分一致，切目标自动刷新', async () => {
    const { book, preview, en, cn } = await fixture();
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(en.id);
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).not.toContain(cn.id);
    book.value = { ...book.value!, targetLanguage: 'zh-CN' };
    await nextTick();
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(cn.id);
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).not.toContain(en.id);
  });

  it('翻译中且弹窗未打开时延迟响应记忆变更事件，保留原计数并在解除延迟后合并刷新一次', async () => {
    const chapter = translationChapter('c-defer', '11111111');
    chapter.title = 'Shared source';
    chapter.content![0]!.text = 'Shared source';
    const { books, pinia } = await bookFixture([chapter]);
    vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
    const mem = await MemoryService.createMemory('fixture-book', 'Shared source', 'Shared source');
    const book = ref<Novel | undefined>(books.getBookById('fixture-book'));
    const selected = ref(chapter);
    const terms = ref<Terminology[]>([]);
    const characters = ref<CharacterSetting[]>([]);
    const deferRefresh = ref(false);
    let preview!: ReturnType<typeof useMemoryReferences>;
    app = createApp({
      setup() {
        preview = useMemoryReferences(book, selected, terms, characters, { deferRefresh });
        return () => null;
      },
    });
    app.use(pinia).mount(document.createElement('div'));
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(mem.id);

    const read = vi.spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue([mem]);
    vi.useFakeTimers();
    try {
      deferRefresh.value = true;
      await nextTick();
      dispatchMemoryChanged({ action: 'created', bookId: 'fixture-book', memoryId: 'm-new' });
      dispatchMemoryChanged({
        action: 'embedding-updated',
        bookId: 'fixture-book',
        memoryId: mem.id,
      });
      await vi.advanceTimersByTimeAsync(3000);
      // 延迟期间不触发全章重算，且原有预览计数不闪烁归零
      expect(read).not.toHaveBeenCalled();
      expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(mem.id);

      // 解除延迟（如打开弹窗或翻译结束）后合并刷新一次
      deferRefresh.value = false;
      await nextTick();
      await vi.advanceTimersByTimeAsync(600);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('后台向量队列运行期收到 embedding-updated 时不提前清零计数并延长合并防抖', async () => {
    const { preview, en } = await fixture();
    await preview.refreshReferencedMemories();
    expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(en.id);

    const { EmbeddingQueue } = await import('../services/embedding-queue');
    vi.spyOn(EmbeddingQueue, 'isRunning').mockReturnValue(true);
    const read = vi.spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue([]);
    vi.useFakeTimers();
    try {
      dispatchMemoryChanged({ action: 'embedding-updated', bookId: en.bookId, memoryId: en.id });
      // 不提前清零计数，600ms 内不会触发高频重算
      expect(preview.usedMemoryReferences.value.map((row) => row.memoryId)).toContain(en.id);
      await vi.advanceTimersByTimeAsync(600);
      expect(read).not.toHaveBeenCalled();
      // 超过长合并窗口后仅触发一次
      await vi.advanceTimersByTimeAsync(1600);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
