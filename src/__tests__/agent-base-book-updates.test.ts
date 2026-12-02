import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookSyncChangeset } from 'src/models/book-sync';
import type { Novel } from 'src/models/novel';
import { applyBookUpdates, checkBookUpdates } from 'src/services/agent-base/library/book-updates';
import { addChaptersToBook, createBookWithChapters } from 'src/services/agent-base/library/library';
import { BookSyncService } from 'src/services/book-sync/book-sync-service';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

type Session = Awaited<ReturnType<typeof BookSyncService.openSession>>;

function changeset(overrides: Partial<BookSyncChangeset> = {}): BookSyncChangeset {
  return {
    baseRevision: 1,
    new: [],
    updated: [],
    skipped: [],
    failed: [],
    unchecked: [],
    checked: [],
    dateUnchanged: [],
    dateNewer: [],
    status: 'ready',
    ...overrides,
  };
}

const NEW_1 = {
  url: 'https://example.com/n/11/',
  title: '第十一話',
  groupKey: 'g',
  target: { newTitle: '正文' },
};
const NEW_2 = {
  url: 'https://example.com/n/12/',
  title: '第十二話',
  groupKey: 'g',
  target: { newTitle: '正文' },
};
const UPDATED_1 = {
  url: 'https://example.com/n/3/',
  title: '第三話',
  chapterId: 'ch-3',
  paragraphs: [],
  changes: [],
  revised: 2,
  inserted: 1,
  removed: 0,
  clearedVersions: 4,
};
const CHECK_FAILURE = { url: 'https://example.com/n/5/', code: 'FETCH_FAILED', message: '超时' };
const APPLY_FAILURE = { url: NEW_2.url, code: 'FETCH_FAILED', message: '503' };

function fakeSession(quick: BookSyncChangeset, deep: BookSyncChangeset = quick) {
  const session = {
    quickCheck: vi.fn(() => Promise.resolve(quick)),
    deepCheck: vi.fn(() => Promise.resolve(deep)),
    apply: vi.fn((selection: { urls: string[] }) =>
      Promise.resolve({
        bookId: 'ignored',
        revision: 2,
        status: 'success' as 'success' | 'partial' | 'failed',
        appliedUrls: [...selection.urls],
        failed: [] as (typeof APPLY_FAILURE)[],
      }),
    ),
  };
  const open = vi
    .spyOn(BookSyncService, 'openSession')
    .mockResolvedValue(session as unknown as Session);
  return { session, open };
}

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });

describe('基底 · 连载更新（检查来源站点、导入更新）', () => {
  let book: Novel;

  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    const created = await createBookWithChapters({
      title: '更新检查测试书',
      targetLanguage: 'zh-CN',
      chapters: [{ title: '第一章', text: '第一段\n第二段' }],
    });
    if (!created.ok) throw new Error(created.reason);
    book = created.book;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const check = (deep = false) => checkBookUpdates(book, 'zh-CN', { deep, latestCount: 2 });

  describe('检查更新', () => {
    it('快速检查：列出站点上的新章节、日期较新但还没比对的章节数，并带上本地进度', async () => {
      const { session, open } = fakeSession(
        changeset({
          new: [NEW_1, NEW_2],
          dateNewer: [UPDATED_1.url],
          skipped: [{ url: 'https://example.com/n/0/', title: '公告' }],
          failed: [CHECK_FAILURE],
        }),
      );
      const result = await check();
      expect(open).toHaveBeenCalledWith({ target: { bookId: book.id } });
      expect(session.quickCheck).toHaveBeenCalledTimes(1);
      expect(session.deepCheck).not.toHaveBeenCalled();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.hasUpdates).toBe(true);
      expect(result.newChapters).toEqual([NEW_1, NEW_2]);
      expect(result.updatedChapters).toEqual([]);
      expect(result.pendingCompareCount).toBe(1);
      expect(result.skippedCount).toBe(1);
      expect(result.failed).toEqual([CHECK_FAILURE]);
      expect(result.localProgress.summary.untranslatedChapters).toBe(1);
      expect(result.localProgress.latest).toHaveLength(1);
    });

    it('深度检查比对正文，带回有改动的章节', async () => {
      const { session } = fakeSession(changeset(), changeset({ updated: [UPDATED_1] }));
      const result = await check(true);
      expect(session.deepCheck).toHaveBeenCalledTimes(1);
      expect(session.quickCheck).not.toHaveBeenCalled();
      expect(result.ok && result.updatedChapters).toEqual([UPDATED_1]);
      expect(result.ok && result.hasUpdates).toBe(true);
    });

    it('站点没有任何变化时没有更新；只有日期较新的章节也算有更新', async () => {
      fakeSession(changeset());
      const unchanged = await check();
      expect(unchanged.ok && unchanged.hasUpdates).toBe(false);
      fakeSession(changeset({ dateNewer: [UPDATED_1.url] }));
      const dated = await check();
      expect(dated.ok && dated.hasUpdates).toBe(true);
    });

    it('本地进度按书库里最新的这本书统计（检查之后刚加进来的章节也算）', async () => {
      fakeSession(changeset());
      // 传进来的是加章节之前的那一份
      await addChaptersToBook(book, { chapters: [{ title: '第二章', text: '正文' }] });
      const result = await check();
      expect(result.localProgress.summary.untranslatedChapters).toBe(2);
    });

    it('没有更新来源、来源失效、站点连不上：各自带回原因，仍带上本地进度', async () => {
      vi.spyOn(BookSyncService, 'openSession').mockRejectedValue(
        withCode('no recipe', 'RECIPE_MISSING'),
      );
      const missing = await check();
      expect(missing).toMatchObject({ ok: false, reason: 'SOURCE_MISSING' });
      expect(missing.localProgress.summary.untranslatedChapters).toBe(1);

      vi.restoreAllMocks();
      const invalidFailure = { code: 'CATALOG_EMPTY', message: '目录解析不到章节', url: '' };
      fakeSession(changeset({ status: 'invalid', failed: [invalidFailure] }));
      const invalid = await check();
      expect(invalid).toMatchObject({
        ok: false,
        reason: 'SOURCE_INVALID',
        failure: invalidFailure,
      });
      expect(invalid.localProgress.summary.untranslatedChapters).toBe(1);

      vi.restoreAllMocks();
      vi.spyOn(BookSyncService, 'openSession').mockRejectedValue(new Error('network down'));
      const offline = await check();
      expect(offline).toMatchObject({ ok: false, reason: 'FAILED', message: 'network down' });
      expect(offline.ok === false && offline.reason === 'FAILED' && offline.code).toBeUndefined();
      expect(offline.localProgress.summary.untranslatedChapters).toBe(1);
    });

    it('检查途中出错：带回错误自带的代码与信息', async () => {
      const { session } = fakeSession(changeset());
      session.quickCheck.mockRejectedValue(withCode('额度用尽', 'QUOTA_EXCEEDED'));
      expect(await check()).toMatchObject({
        ok: false,
        reason: 'FAILED',
        code: 'QUOTA_EXCEEDED',
        message: '额度用尽',
      });
      session.quickCheck.mockRejectedValue('字符串错误');
      expect(await check()).toMatchObject({ ok: false, reason: 'FAILED', message: '字符串错误' });
    });
  });

  describe('导入更新', () => {
    it('默认只导入站点上的新章节（快速检查）；includeUpdated 时深度检查并一并应用有改动的章节', async () => {
      const quick = changeset({ new: [NEW_1, NEW_2], dateNewer: [UPDATED_1.url] });
      const deep = changeset({ new: [NEW_1, NEW_2], updated: [UPDATED_1] });
      const { session } = fakeSession(quick, deep);

      const onlyNew = await applyBookUpdates(book.id, { includeUpdated: false });
      expect(session.quickCheck).toHaveBeenCalledTimes(1);
      expect(session.apply).toHaveBeenLastCalledWith({ urls: [NEW_1.url, NEW_2.url] });
      expect(onlyNew).toMatchObject({
        ok: true,
        status: 'success',
        appliedUrls: [NEW_1.url, NEW_2.url],
        skippedUpdatedCount: 1,
        failed: [],
      });

      const withUpdated = await applyBookUpdates(book.id, { includeUpdated: true });
      expect(session.deepCheck).toHaveBeenCalledTimes(1);
      expect(session.apply).toHaveBeenLastCalledWith({
        urls: [NEW_1.url, NEW_2.url, UPDATED_1.url],
      });
      expect(withUpdated).toMatchObject({ ok: true, skippedUpdatedCount: 0 });
    });

    it('指定网址时只导入这些，顺序按检查结果；不在检查结果里的网址或空列表被拒绝', async () => {
      const { session } = fakeSession(changeset({ new: [NEW_1, NEW_2], updated: [UPDATED_1] }));
      await applyBookUpdates(book.id, { includeUpdated: false, urls: [NEW_2.url, NEW_1.url] });
      expect(session.apply).toHaveBeenLastCalledWith({ urls: [NEW_1.url, NEW_2.url] });

      session.apply.mockClear();
      // 没有 includeUpdated 时，有改动的章节不在可导入之列
      expect(
        await applyBookUpdates(book.id, {
          includeUpdated: false,
          urls: [NEW_1.url, UPDATED_1.url],
        }),
      ).toEqual({ ok: false, reason: 'UNKNOWN_URLS', unknownUrls: [UPDATED_1.url] });
      expect(await applyBookUpdates(book.id, { includeUpdated: false, urls: [] })).toEqual({
        ok: false,
        reason: 'UNKNOWN_URLS',
        unknownUrls: [],
      });
      expect(session.apply).not.toHaveBeenCalled();
    });

    it('没有可导入的章节：已是最新；检查阶段有章节没能比对时算部分完成', async () => {
      const { session } = fakeSession(changeset({ dateNewer: [UPDATED_1.url] }));
      expect(await applyBookUpdates(book.id, { includeUpdated: false })).toEqual({
        ok: true,
        status: 'up_to_date',
        appliedUrls: [],
        book: undefined,
        appliedChapterIds: new Set(),
        skippedUpdatedCount: 1,
        failed: [],
      });
      expect(session.apply).not.toHaveBeenCalled();

      fakeSession(changeset({ failed: [CHECK_FAILURE] }));
      expect(await applyBookUpdates(book.id, { includeUpdated: false })).toMatchObject({
        ok: true,
        status: 'partial',
        failed: [CHECK_FAILURE],
      });
    });

    it('导入成功但检查阶段有失败时算部分完成，两个阶段的失败都列出', async () => {
      const { session } = fakeSession(changeset({ new: [NEW_1, NEW_2], failed: [CHECK_FAILURE] }));
      expect(await applyBookUpdates(book.id, { includeUpdated: false })).toMatchObject({
        ok: true,
        status: 'partial',
        failed: [CHECK_FAILURE],
      });

      session.apply.mockResolvedValue({
        bookId: book.id,
        revision: 2,
        status: 'failed',
        appliedUrls: [NEW_1.url],
        failed: [APPLY_FAILURE],
      });
      expect(await applyBookUpdates(book.id, { includeUpdated: false })).toMatchObject({
        ok: true,
        status: 'failed',
        appliedUrls: [NEW_1.url],
        failed: [CHECK_FAILURE, APPLY_FAILURE],
      });
    });

    it('导入之后刷新书库，带回这本书和导入进来的章节（按来源网址认出）', async () => {
      const { session } = fakeSession(changeset({ new: [NEW_1] }));
      session.apply.mockImplementation(async (selection) => {
        // 模拟导入：把新章节写进这本书
        await addChaptersToBook(useBooksStore().getBookById(book.id)!, {
          chapters: [{ title: NEW_1.title, text: '正文', webUrl: NEW_1.url }],
        });
        return {
          bookId: book.id,
          revision: 2,
          status: 'success',
          appliedUrls: [...selection.urls],
          failed: [],
        };
      });
      const result = await applyBookUpdates(book.id, { includeUpdated: false });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.book?.id).toBe(book.id);
      const imported = result
        .book!.volumes!.flatMap((vol) => vol.chapters ?? [])
        .filter((ch) => ch.webUrl === NEW_1.url);
      expect(imported).toHaveLength(1);
      expect([...result.appliedChapterIds]).toEqual([imported[0]!.id]);
    });

    it('没有更新来源、来源失效、导入途中出错：带回原因', async () => {
      vi.spyOn(BookSyncService, 'openSession').mockRejectedValue(
        withCode('no recipe', 'RECIPE_MISSING'),
      );
      expect(await applyBookUpdates(book.id, { includeUpdated: false })).toEqual({
        ok: false,
        reason: 'SOURCE_MISSING',
      });

      vi.restoreAllMocks();
      fakeSession(changeset({ status: 'invalid' }));
      expect(await applyBookUpdates(book.id, { includeUpdated: false })).toEqual({
        ok: false,
        reason: 'SOURCE_INVALID',
        failure: undefined,
      });

      vi.restoreAllMocks();
      const { session } = fakeSession(changeset({ new: [NEW_1] }));
      session.apply.mockRejectedValue(withCode('书已被修改', 'REVISION_CONFLICT'));
      expect(await applyBookUpdates(book.id, { includeUpdated: false })).toEqual({
        ok: false,
        reason: 'FAILED',
        code: 'REVISION_CONFLICT',
        message: '书已被修改',
      });
    });
  });
});
