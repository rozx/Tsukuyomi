import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { TranslationService } from '../services/ai';
import { BookService } from '../services/book-service';
import { ChapterContentService } from '../services/chapter-content-service';
import { BookExecutionGuard } from '../services/book-execution-guard';
import { deferred, webLocksFixture } from './web-locks-fixture';
import {
  chapterTranslationFixture,
  translationChapter,
  waitForQueueItem,
} from './chapter-translation-fixture';
import { useTaskQueueStore } from '../stores/task-queue';

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function setup() {
  const chapter = translationChapter('chapter-a', '11111111');
  chapter.content!.push(...translationChapter('unused', '22222222').content!);
  const fixture = await chapterTranslationFixture([chapter]);
  dispose = fixture.dispose;
  return { ...fixture, ...fixture.mount(chapter) };
}
const load = () => ChapterContentService.loadChapterContent('chapter-a');
const result = { text: '', actions: [] };

describe('useChapterTranslation - 整章翻译按批落盘', () => {
  it('独占提交时，单段入口拒绝启动，整章任务在队列中等待书籍空闲而不失败', async () => {
    vi.stubGlobal('navigator', { locks: webLocksFixture() });
    const { service } = await setup();
    const started = deferred();
    const finish = deferred();
    const commit = BookExecutionGuard.commit('fixture-book', async () => {
      started.resolve();
      await finish.promise;
    });
    await started.promise;
    const model = vi.spyOn(TranslationService, 'translate').mockResolvedValue(result);
    try {
      await service.translateAllParagraphs();
      await service.retranslateParagraph('11111111');
      await service.polishParagraph('11111111');
      await service.proofreadParagraph('11111111');
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      expect(model).not.toHaveBeenCalled();
      expect(await load()).toHaveLength(2);
      const waiting = useTaskQueueStore().items.find((item) => item.kind === 'translation');
      expect(waiting?.status).toBe('queued');
      expect(waiting?.waitingReason).toBe('book-busy');
    } finally {
      finish.resolve();
      await commit;
    }
  });

  it('取消不会在结果保存入口返回之前释放书籍占用', async () => {
    vi.stubGlobal('navigator', { locks: webLocksFixture() });
    const { service } = await setup();
    const saving = deferred();
    const finishSave = deferred();
    const edit = BookService.editParagraphTranslations.bind(BookService);
    vi.spyOn(BookService, 'editParagraphTranslations').mockImplementation(async (...args) => {
      const saved = await edit(...args);
      saving.resolve();
      await finishSave.promise;
      return saved;
    });
    vi.spyOn(TranslationService, 'translate').mockImplementation(
      async (_paragraphs, _model, options) => {
        await options?.onParagraphTranslation?.([{ id: '11111111', translation: 'First result' }]);
        return result;
      },
    );
    const running = waitForQueueItem(service.translateAllParagraphs());
    await saving.promise;
    try {
      await service.cancelTranslation();
      await expect(BookExecutionGuard.commit('fixture-book', async () => {})).rejects.toThrow(
        'TARGET_BUSY',
      );
      expect((await load())?.[0]?.translations[0]?.translation).toBe('First result');
    } finally {
      finishSave.resolve();
      await running;
    }
    await expect(
      BookExecutionGuard.commit('fixture-book', async () => {}),
    ).resolves.toBeUndefined();
  });

  it('每批段落回调完成时结果已落盘，第二批保留第一批', async () => {
    const { service } = await setup();
    let firstPersisted = false;
    vi.spyOn(TranslationService, 'translate').mockImplementation(
      async (_paragraphs, _model, options) => {
        await options?.onParagraphTranslation?.([{ id: '11111111', translation: 'First result' }]);
        firstPersisted =
          (await load())?.[0]?.translations.some((value) => value.translation === 'First result') ??
          false;
        await options?.onParagraphTranslation?.([{ id: '22222222', translation: 'Second result' }]);
        return result;
      },
    );
    await waitForQueueItem(service.translateAllParagraphs());
    expect(firstPersisted).toBe(true);
    const content = await load();
    expect(content?.[0]?.translations[0]?.translation).toBe('First result');
    expect(content?.[1]?.translations[0]?.translation).toBe('Second result');
  });

  it('每批结果落盘只刷新一次书库：写入本身已刷新，整章与单段入口都不再读第二遍', async () => {
    const { service, books, loaded } = await setup();
    const refresh = vi.spyOn(books, 'refreshBookFromStorage');
    const refreshesPerBatch: number[] = [];
    vi.spyOn(TranslationService, 'translate').mockImplementation(
      async (paragraphs, _model, options) => {
        const before = refresh.mock.calls.length;
        await options?.onParagraphTranslation?.([
          { id: paragraphs[0]!.id, translation: `Result ${refreshesPerBatch.length}` },
        ]);
        refreshesPerBatch.push(refresh.mock.calls.length - before);
        return result;
      },
    );
    await waitForQueueItem(service.translateAllParagraphs());
    await service.retranslateParagraph('22222222');
    expect(refreshesPerBatch).toEqual([1, 1]);
    // 少读一遍之后，阅读页拿到的仍是写入之后的正文
    expect(loaded.value?.content?.[1]?.translations.at(-1)?.translation).toBe('Result 1');
  });

  it('翻译中途抛出时，已完成批次在异常发生前落盘', async () => {
    const { service } = await setup();
    let persistedBeforeAbort = false;
    vi.spyOn(TranslationService, 'translate').mockImplementation(
      async (_paragraphs, _model, options) => {
        await options?.onParagraphTranslation?.([{ id: '11111111', translation: 'First result' }]);
        persistedBeforeAbort =
          (await load())?.[0]?.translations.some((value) => value.translation === 'First result') ??
          false;
        throw new Error('请求已取消');
      },
    );
    await waitForQueueItem(service.translateAllParagraphs());
    expect(persistedBeforeAbort).toBe(true);
    expect((await load())?.[0]?.translations[0]?.translation).toBe('First result');
  });
});
