import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  createSaveNewBookHandler,
  saveBookFormChanges,
} from '../composables/shared/useBookImportActions';
import type { Novel } from '../models/novel';
import { useBooksStore } from '../stores/books';

/**
 * 书籍表单（BookDialog）的新增与编辑经由基底：与 Agent 的建书、update_book_info 用同一套
 * 校验与规范化，界面只把结果写成提示。
 */

const now = new Date(0);

async function addBook(overrides: Partial<Novel> = {}): Promise<Novel> {
  const book: Novel = {
    id: 'form-book',
    title: '旧书名',
    author: '旧作者',
    tags: ['旧标签'],
    cover: { url: 'https://example.com/old.png' },
    createdAt: now,
    lastEdited: now,
    volumes: [{ id: 'v1', title: '第一卷', chapters: [] }],
    ...overrides,
  };
  await useBooksStore().addBook(book);
  return useBooksStore().getBookById(book.id)!;
}

describe('编辑书籍表单经由基底保存', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('只写表单带来的字段：书名去首尾空白，标签与别名去空项和重复项', async () => {
    const book = await addBook();
    const saved = await saveBookFormChanges(book, {
      title: ' 新书名 ',
      tags: ['奇幻', ' 奇幻 ', ''],
      alternateTitles: ['别名', '别名'],
    });
    expect(saved).toMatchObject({ ok: true, title: '新书名' });
    expect(useBooksStore().getBookById(book.id)).toMatchObject({
      title: '新书名',
      tags: ['奇幻'],
      alternateTitles: ['别名'],
      author: '旧作者',
    });
  });

  it('没有带书名时不动书名；带着 cover 键但值为空表示清除封面', async () => {
    const book = await addBook();
    const saved = await saveBookFormChanges(book, { cover: undefined });
    expect(saved).toMatchObject({ ok: true, title: '旧书名' });
    expect(useBooksStore().getBookById(book.id)?.cover).toBeUndefined();
    expect(useBooksStore().getBookById(book.id)?.title).toBe('旧书名');
  });

  it('卷章只在表单清空时才写入；撤销只恢复这次改到的字段', async () => {
    const book = await addBook();
    const kept = await saveBookFormChanges(book, {
      author: '新作者',
      volumes: [{ id: 'stale', title: '过期的卷', chapters: [] }],
    });
    expect(
      useBooksStore()
        .getBookById(book.id)
        ?.volumes?.map((vol) => vol.id),
    ).toEqual(['v1']);
    if (!kept.ok) throw new Error('应当保存成功');
    await useBooksStore().updateBook(book.id, { description: '之后写入的简介' });
    await kept.revert();
    expect(useBooksStore().getBookById(book.id)).toMatchObject({
      author: '旧作者',
      description: '之后写入的简介',
    });

    const cleared = await saveBookFormChanges(useBooksStore().getBookById(book.id)!, {
      volumes: [],
    });
    expect(useBooksStore().getBookById(book.id)?.volumes).toEqual([]);
    if (!cleared.ok) throw new Error('应当保存成功');
    await cleared.revert();
    expect(
      useBooksStore()
        .getBookById(book.id)
        ?.volumes?.map((vol) => vol.id),
    ).toEqual(['v1']);
  });

  it('书名为空或来源网址不是 http(s) 时不写入，带回原因', async () => {
    const book = await addBook();
    expect(await saveBookFormChanges(book, { title: '  ' })).toEqual({
      ok: false,
      reason: 'TITLE_REQUIRED',
    });
    expect(await saveBookFormChanges(book, { webUrl: ['example.com/book'] })).toEqual({
      ok: false,
      reason: 'INVALID_WEB_URL',
    });
    expect(useBooksStore().getBookById(book.id)).toMatchObject({ title: '旧书名' });
    expect(useBooksStore().getBookById(book.id)?.webUrl).toBeUndefined();
  });

  it('beforeWrite：校验通过、写入之前调用一次；没通过时不调用', async () => {
    const book = await addBook();
    const beforeWrite = vi.fn(() => {
      // 调用时还没有写入
      expect(useBooksStore().getBookById(book.id)?.author).not.toBe('新作者');
    });
    await saveBookFormChanges(book, { title: '  ' }, { beforeWrite });
    expect(beforeWrite).not.toHaveBeenCalled();
    await saveBookFormChanges(book, { author: '新作者' }, { beforeWrite });
    expect(beforeWrite).toHaveBeenCalledTimes(1);
    expect(useBooksStore().getBookById(book.id)?.author).toBe('新作者');
  });
});

describe('新增书籍表单经由基底建书', () => {
  beforeEach(() => setActivePinia(createPinia()));

  function handler() {
    const add = vi.fn();
    const afterImport = vi.fn();
    const addCover = vi.fn();
    const save = createSaveNewBookHandler({
      getUiLocale: () => 'zh-CN',
      coverHistoryStore: { addCover } as never,
      toast: { add } as never,
      onAfterImport: afterImport,
    });
    return { save, add, afterImport, addCover };
  }

  it('建书后关闭弹窗、记下封面，提示可撤销（撤销即删掉这本书）', async () => {
    const { save, add, afterImport, addCover } = handler();
    await save({
      title: ' 新书 ',
      author: ' 作者 ',
      tags: ['奇幻', '奇幻'],
      webUrl: ['https://example.com/a'],
      cover: { url: 'https://example.com/c.png' },
    });
    const created = useBooksStore().books.find((book) => book.title === '新书');
    expect(created).toMatchObject({
      author: '作者',
      tags: ['奇幻'],
      webUrl: ['https://example.com/a'],
      targetLanguage: 'zh-CN',
    });
    expect(afterImport).toHaveBeenCalledTimes(1);
    expect(addCover).toHaveBeenCalledWith({ url: 'https://example.com/c.png' });
    const toast = add.mock.calls[0]![0] as { severity: string; onRevert: () => Promise<void> };
    expect(toast.severity).toBe('success');
    await toast.onRevert();
    expect(useBooksStore().getBookById(created!.id)).toBeUndefined();
  });

  it('来源网址不合格时不建书、弹窗保持打开，并提示原因', async () => {
    const { save, add, afterImport } = handler();
    const before = useBooksStore().books.length;
    await save({ title: '新书', webUrl: ['ftp://example.com/a'] });
    expect(useBooksStore().books.length).toBe(before);
    expect(afterImport).not.toHaveBeenCalled();
    expect(add.mock.calls[0]![0]).toMatchObject({
      severity: 'error',
      summary: '保存失败',
      detail: '来源网址必须是 http 或 https 开头的完整网址',
    });
  });
});
