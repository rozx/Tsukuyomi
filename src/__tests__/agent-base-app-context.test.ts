import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION } from 'src/constants/version';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  describeAppPage,
  getUiLocale,
  readAppContext,
  readOpenContext,
} from 'src/services/agent-base/app/app-context';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useSettingsStore } from 'src/stores/settings';

/**
 * 应用上下文：用户在哪个页面、打开了哪本书哪一章、选中了哪个段落，以及界面语言、版本等。
 * 外部 Agent 的 get_app_context 只把这份快照呈现成自己的字段名。
 */

const now = new Date(0);

function paragraph(id: string, text: string, translation = ''): Paragraph {
  return {
    id,
    text,
    selectedTranslationId: translation ? `${id}-t` : '',
    translations: translation
      ? [{ id: `${id}-t`, translation, aiModelId: '', language: 'zh-CN' }]
      : [],
  } as Paragraph;
}

function chapter(id: string, original: string, content: Paragraph[]): Chapter {
  return {
    id,
    title: { original, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

function testBook(): Novel {
  return {
    id: 'app-context-book',
    title: '月下旅人',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: 'v1',
        title: { original: '第一卷', translation: { id: 't-v1', translation: '', aiModelId: '' } },
        chapters: [
          chapter('c1', '第1話', [
            paragraph('p0', '第一段原文'),
            paragraph('p1', '第二段原文', '第二段译文'),
            paragraph('p2', '   '),
          ]),
        ],
      },
    ],
  };
}

function resetContext() {
  const contextStore = useContextStore();
  contextStore.setCurrentBook(null);
  contextStore.setHoveredParagraph(null);
}

describe('基底 · 页面识别', () => {
  it('把应用内路径翻译成页面：首页、书库、书、书籍设置、帮助、导入', () => {
    expect(describeAppPage('/')).toEqual({ kind: 'home', path: '/' });
    expect(describeAppPage('/books')).toEqual({ kind: 'books', path: '/books' });
    expect(describeAppPage('/books/new')).toEqual({ kind: 'book_import', path: '/books/new' });
    expect(describeAppPage('/books/b1')).toEqual({ kind: 'book', path: '/books/b1', bookId: 'b1' });
    expect(describeAppPage('/books/b1/settings/Terms')).toEqual({
      kind: 'book_settings',
      path: '/books/b1/settings/Terms',
      bookId: 'b1',
      section: 'terms',
    });
    expect(describeAppPage('/help')).toEqual({ kind: 'help', path: '/help' });
    expect(describeAppPage('/help/import-guide')).toEqual({
      kind: 'help',
      path: '/help/import-guide',
      helpDocId: 'import-guide',
    });
    expect(describeAppPage('/import/task-1')).toEqual({
      kind: 'import',
      path: '/import/task-1',
      importTaskId: 'task-1',
    });
  });

  it('查询串与锚点不算在路径里；大小写不敏感', () => {
    expect(describeAppPage('/Books?tab=1#top')).toEqual({ kind: 'books', path: '/Books' });
  });

  it('可能展示密钥的页面连同子路径都算作该页面；没有接入路由或认不出的路径是 unknown', () => {
    expect(describeAppPage('/MCP/extra')).toEqual({ kind: 'agent_mcp', path: '/MCP/extra' });
    expect(describeAppPage('/settings')).toEqual({ kind: 'settings', path: '/settings' });
    expect(describeAppPage('/ai')).toEqual({ kind: 'ai_models', path: '/ai' });
    expect(describeAppPage('/unknown-route')).toEqual({ kind: 'unknown', path: '/unknown-route' });
    expect(describeAppPage('/books/b1/extra')).toEqual({
      kind: 'unknown',
      path: '/books/b1/extra',
    });
    expect(describeAppPage(null)).toEqual({ kind: 'unknown', path: null });
  });
});

describe('基底 · 应用上下文快照', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useSettingsStore().updateSettings({ uiLocale: 'zh-CN' });
    resetContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetContext();
  });

  it('界面语言取自设置', async () => {
    expect(getUiLocale()).toBe('zh-CN');
    await useSettingsStore().updateSettings({ uiLocale: 'en-US' });
    expect(getUiLocale()).toBe('en-US');
  });

  it('没有打开书时：书、章节、段落都为空，目标语言按默认的简中', async () => {
    const snapshot = await readAppContext({ path: '/books', maxSelectedTextLength: 2000 });
    expect(snapshot).toMatchObject({
      page: { kind: 'books', path: '/books' },
      currentBookId: null,
      currentBookTitle: null,
      currentChapterId: null,
      currentChapter: null,
      selectedParagraphId: null,
      selectedParagraph: null,
      hoveredParagraph: null,
      uiLocale: 'zh-CN',
      appVersion: APP_VERSION,
      targetLanguage: 'zh-CN',
      localEmbeddingEnabled: false,
    });
    expect(snapshot.bookCount).toBe(useBooksStore().books.length);
    expect(snapshot.booksLoaded).toBe(useBooksStore().isLoaded);
    expect(typeof snapshot.isElectron).toBe('boolean');
  });

  it('打开了一章并选中段落：给出章节进度（空段落不计）与选中、鼠标所在段落的原文和译文', async () => {
    await useBooksStore().addBook(testBook());
    const contextStore = useContextStore();
    contextStore.setCurrentBook('app-context-book');
    contextStore.setCurrentChapter('c1');
    contextStore.setSelectedParagraph('p1');
    contextStore.setHoveredParagraph('p0');

    const snapshot = await readAppContext({
      path: '/books/app-context-book',
      maxSelectedTextLength: 2000,
    });
    expect(snapshot.currentBookId).toBe('app-context-book');
    expect(snapshot.currentBookTitle).toBe('月下旅人');
    expect(snapshot.currentChapterId).toBe('c1');
    expect(snapshot.currentChapter).toEqual({
      id: 'c1',
      titleOriginal: '第1話',
      titleTranslation: '',
      paragraphCount: 2,
      translatedCount: 1,
    });
    expect(snapshot.selectedParagraphId).toBe('p1');
    expect(snapshot.selectedParagraph).toEqual({
      id: 'p1',
      chapterId: 'c1',
      index: 1,
      text: '第二段原文',
      translation: '第二段译文',
    });
    expect(snapshot.hoveredParagraph).toEqual({
      id: 'p0',
      chapterId: 'c1',
      index: 0,
      text: '第一段原文',
      translation: null,
    });
  });

  it('上下文里的章节或段落在书里找不到时：ID 照常给出，内容为空', async () => {
    await useBooksStore().addBook(testBook());
    const contextStore = useContextStore();
    contextStore.setCurrentBook('app-context-book');
    contextStore.setCurrentChapter('missing-chapter');
    const missingChapter = await readAppContext({ path: null, maxSelectedTextLength: 2000 });
    expect(missingChapter.currentChapterId).toBe('missing-chapter');
    expect(missingChapter.currentChapter).toBeNull();

    contextStore.setCurrentChapter('c1');
    contextStore.setSelectedParagraph('missing-paragraph');
    const missingParagraph = await readAppContext({ path: null, maxSelectedTextLength: 2000 });
    expect(missingParagraph.currentChapter?.id).toBe('c1');
    expect(missingParagraph.selectedParagraphId).toBe('missing-paragraph');
    expect(missingParagraph.selectedParagraph).toBeNull();
  });

  it('页面上划选的文字：去掉首尾空白，超过上限时截断并加省略号', async () => {
    try {
      vi.stubGlobal('window', {
        getSelection: () => ({ toString: () => '  划选的一句话  ' }) as Selection,
      });
      const full = await readAppContext({ path: '/books/b1', maxSelectedTextLength: 2000 });
      expect(full.selectedText).toBe('划选的一句话');

      const cut = await readAppContext({ path: '/books/b1', maxSelectedTextLength: 3 });
      expect(cut.selectedText).toBe('划选的…');

      vi.stubGlobal('window', {
        getSelection: () => ({ toString: () => '   ' }) as Selection,
      });
      const none = await readAppContext({ path: '/books/b1', maxSelectedTextLength: 2000 });
      expect(none.selectedText).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('可能展示密钥的页面与认不出的页面不带划选的文字', async () => {
    try {
      vi.stubGlobal('window', {
        getSelection: () => ({ toString: () => 'sk-secret-api-key-123456' }) as Selection,
      });
      for (const path of ['/mcp', '/MCP/extra', '/settings', '/AI', '/unknown-route', null]) {
        const snapshot = await readAppContext({ path, maxSelectedTextLength: 2000 });
        expect(snapshot.selectedText).toBeNull();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('基底 · 用户正打开的位置', () => {
  it('给出打开的书与章节、选中与鼠标所在的段落', () => {
    const contextStore = useContextStore();
    contextStore.setCurrentBook('book-1');
    contextStore.setCurrentChapter('chapter-1');
    contextStore.setSelectedParagraph('p-selected');
    contextStore.setHoveredParagraph('p-hovered');

    expect(readOpenContext()).toEqual({
      currentBookId: 'book-1',
      currentChapterId: 'chapter-1',
      hoveredParagraphId: 'p-hovered',
      selectedParagraphId: 'p-selected',
    });
  });

  it('什么都没打开时各项为 null', () => {
    useContextStore().setCurrentBook(null);
    expect(readOpenContext()).toMatchObject({ currentBookId: null, currentChapterId: null });
  });

  it('应用上下文快照里的位置就是它：同一处读取', async () => {
    const contextStore = useContextStore();
    contextStore.setCurrentBook('book-1');
    contextStore.setCurrentChapter('chapter-1');
    contextStore.setSelectedParagraph('p-selected');

    const snapshot = await readAppContext({ path: null, maxSelectedTextLength: 0 });
    const { currentBookId, currentChapterId, selectedParagraphId } = readOpenContext();
    expect(snapshot).toMatchObject({ currentBookId, currentChapterId, selectedParagraphId });
  });
});
