import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, createApp, ref } from 'vue';
import type { App, Ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import ToastService from 'primevue/toastservice';
import './setup';
import type { Chapter, Novel, Paragraph } from '../models/novel';
import { ChapterContentService } from '../services/chapter-content-service';
import { useBooksStore } from '../stores/books';
import { useSettingsStore } from '../stores/settings';
import { useToastHistoryStore } from '../stores/toast-history';
import { useParagraphTranslation } from '../composables/book-details/useParagraphTranslation';
import { useSearchReplace } from '../composables/book-details/useSearchReplace';

let app: App | undefined;
beforeEach(() => {
  // jsdom 没有实现 scrollIntoView；没有虚拟滚动时查找会用它把命中段落滚入视口
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function paragraph(id: string, translation?: string): Paragraph {
  return translation === undefined
    ? { id, text: `原文-${id}`, selectedTranslationId: '', translations: [] }
    : {
        id,
        text: `原文-${id}`,
        selectedTranslationId: `tr-${id}`,
        translations: [{ id: `tr-${id}`, translation, language: 'zh-CN', aiModelId: 'm' }],
      };
}

function createBook(content: Paragraph[], overrides: Partial<Novel> = {}): Novel {
  return {
    id: 'b',
    title: '书',
    targetLanguage: 'zh-CN',
    createdAt: new Date(0),
    lastEdited: new Date(0),
    volumes: [
      {
        id: 'v',
        title: '卷',
        chapters: [
          { id: 'c', title: '章', createdAt: new Date(0), lastEdited: new Date(0), content },
        ],
      },
    ],
    ...overrides,
  } as Novel;
}

/** 在页面上放一个正在编辑的段落（编辑框里是还没保存的文字） */
function mountEditingTextarea(paragraphId: string, value: string): HTMLTextAreaElement {
  const card = document.createElement('div');
  card.id = `paragraph-${paragraphId}`;
  const wrapper = document.createElement('div');
  wrapper.className = 'paragraph-translation-edit';
  const textarea = document.createElement('textarea');
  textarea.value = value;
  wrapper.appendChild(textarea);
  card.appendChild(wrapper);
  document.body.appendChild(card);
  return textarea;
}

interface Harness {
  search: ReturnType<typeof useSearchReplace>;
  chapter: Ref<Chapter>;
  editingId: Ref<string | null>;
  saveState: ReturnType<typeof vi.fn>;
  summaries: () => string[];
  stored: (paragraphId: string) => Promise<string | undefined>;
}

/** 用真实的书库、存储与段落保存挂起查找替换；updateParagraph 给出时代替真实的段落保存 */
async function setup(
  content: Paragraph[],
  options: {
    book?: Partial<Novel>;
    chapter?: Partial<Chapter>;
    updateParagraph?: (id: string, text: string) => Promise<boolean>;
  } = {},
): Promise<Harness> {
  const pinia = createPinia();
  setActivePinia(pinia);
  await useSettingsStore().setUiLocale('zh-CN');
  const books = useBooksStore();
  const novel = createBook(content, options.book);
  await books.addBook(novel);
  const chapter = ref({ ...novel.volumes![0]!.chapters![0]!, ...options.chapter }) as Ref<Chapter>;
  const saveState = vi.fn();
  let harness: Pick<Harness, 'search' | 'editingId'> | undefined;
  app = createApp({
    setup() {
      const book = computed(() => books.getBookById('b'));
      const editor = useParagraphTranslation(book, chapter);
      harness = {
        editingId: editor.currentlyEditingParagraphId,
        search: useSearchReplace(
          book,
          chapter,
          computed(() => chapter.value.content ?? []),
          options.updateParagraph ?? editor.updateParagraphTranslation,
          editor.currentlyEditingParagraphId,
          saveState,
          editor.updateSelectedChapterWithContent,
        ),
      };
      return () => null;
    },
  });
  app.use(pinia).use(ToastService).mount(document.createElement('div'));
  return {
    ...harness!,
    chapter,
    saveState,
    summaries: () => useToastHistoryStore().historyItems.map((item) => item.summary),
    stored: async (paragraphId) =>
      (await ChapterContentService.loadChapterContent('c'))
        ?.find((entry) => entry.id === paragraphId)
        ?.translations.at(-1)?.translation,
  };
}

const matchedIds = (harness: Harness) =>
  harness.search.searchMatches.value.map((match) => match.id);

describe('界面的查找替换（查找、计划与写入都经由基底）', () => {
  describe('查找', () => {
    it('按字面、不区分大小写地查当前选用的译文，给出命中段落及其序号；可以查找空格', async () => {
      const harness = await setup([
        paragraph('p1', 'The Moon rises.'),
        paragraph('p2', '1+1=2 (ok)'),
        paragraph('p3'),
        paragraph('p4', 'moonlight and a.c'),
      ]);
      harness.search.searchQuery.value = 'moon';
      expect(harness.search.searchMatches.value).toEqual([
        { index: 0, id: 'p1' },
        { index: 3, id: 'p4' },
      ]);
      expect(harness.search.currentSearchMatchIndex.value).toBe(-1);
      // 正则里有特殊含义的字符按字面
      harness.search.searchQuery.value = '(ok)';
      expect(matchedIds(harness)).toEqual(['p2']);
      harness.search.searchQuery.value = 'a.c';
      expect(matchedIds(harness)).toEqual(['p4']);
      harness.search.searchQuery.value = '.*';
      expect(matchedIds(harness)).toEqual([]);
      harness.search.searchQuery.value = ' ';
      expect(matchedIds(harness)).toEqual(['p1', 'p2', 'p4']);
      harness.search.searchQuery.value = '';
      expect(matchedIds(harness)).toEqual([]);
    });

    it('显示时规范化符号的书：同一标点的半角与全角写法视为相同；没开启或英文译文时严格按字面', async () => {
      const content = [paragraph('p1', '你好,世界'), paragraph('p2', '你好，世界')];
      const loose = await setup(content, { book: { normalizeSymbolsOnDisplay: true } });
      loose.search.searchQuery.value = '好，世';
      expect(matchedIds(loose)).toEqual(['p1', 'p2']);
      app?.unmount();

      const strict = await setup(content);
      strict.search.searchQuery.value = '好，世';
      expect(matchedIds(strict)).toEqual(['p2']);
      app?.unmount();

      const english = await setup(
        [
          {
            id: 'p1',
            text: '原文',
            selectedTranslationId: '',
            translations: [
              { id: 'en', translation: 'Hi，there', language: 'en-US', aiModelId: '' },
            ],
            selectedTranslations: {
              'en-US': { value: 'en', revision: { counter: 1, actorId: 'a' }, updatedAt: 1 },
            },
          },
        ],
        { book: { normalizeSymbolsOnDisplay: true, targetLanguage: 'en-US' } },
      );
      english.search.searchQuery.value = 'hi,';
      expect(matchedIds(english)).toEqual([]);
      english.search.searchQuery.value = 'hi，';
      expect(matchedIds(english)).toEqual(['p1']);
    });

    it('正在编辑的段落以编辑框里还没保存的文字为准', async () => {
      const harness = await setup([paragraph('p1', '已保存：苹果'), paragraph('p2', '苹果')]);
      mountEditingTextarea('p1', '编辑中：香蕉');
      harness.editingId.value = 'p1';
      harness.search.searchQuery.value = '苹果';
      expect(matchedIds(harness)).toEqual(['p2']);
      harness.search.searchQuery.value = '香蕉';
      expect(matchedIds(harness)).toEqual(['p1']);
    });

    it('上一个 / 下一个在命中之间循环', async () => {
      const harness = await setup([
        paragraph('p1', '甲'),
        paragraph('p2', '乙'),
        paragraph('p3', '甲'),
      ]);
      harness.search.searchQuery.value = '甲';
      harness.search.nextMatch();
      expect(harness.search.currentSearchMatchIndex.value).toBe(0);
      harness.search.nextMatch();
      expect(harness.search.currentSearchMatchIndex.value).toBe(1);
      harness.search.nextMatch();
      expect(harness.search.currentSearchMatchIndex.value).toBe(0);
      harness.search.prevMatch();
      expect(harness.search.currentSearchMatchIndex.value).toBe(1);
    });
  });

  describe('替换当前', () => {
    it('把当前命中段落里的每一处都换掉，交给段落保存；替换内容按字面，不解释 $ 占位符', async () => {
      const updateParagraph = vi.fn(() => Promise.resolve(true));
      const harness = await setup([paragraph('p1', '月光石'), paragraph('p2', 'Moon、moon')], {
        updateParagraph,
      });
      harness.search.searchQuery.value = 'moon';
      harness.search.replaceQuery.value = '[$&]$$';
      harness.search.currentSearchMatchIndex.value = 0;
      await harness.search.replaceCurrent();
      expect(updateParagraph.mock.calls).toEqual([['p2', '[$&]$$、[$&]$$']]);
      expect(harness.summaries()).toEqual(['已替换']);
    });

    it('保存被拒绝或替换前后没有变化时不报告成功', async () => {
      const updateParagraph = vi.fn(() => Promise.resolve(false));
      const harness = await setup([paragraph('p1', 'moon')], { updateParagraph });
      harness.search.searchQuery.value = 'moon';
      harness.search.replaceQuery.value = 'sun';
      harness.search.currentSearchMatchIndex.value = 0;
      await harness.search.replaceCurrent();
      expect(updateParagraph).toHaveBeenCalledTimes(1);
      harness.search.replaceQuery.value = 'moon';
      await harness.search.replaceCurrent();
      expect(updateParagraph).toHaveBeenCalledTimes(1);
      expect(harness.summaries()).toEqual([]);
    });

    it('整段译文都被换掉时照样交给段落保存（单段替换可以把译文清空）', async () => {
      const updateParagraph = vi.fn(() => Promise.resolve(true));
      const harness = await setup([paragraph('p1', '苹果')], { updateParagraph });
      harness.search.searchQuery.value = '苹果';
      harness.search.currentSearchMatchIndex.value = 0;
      await harness.search.replaceCurrent();
      expect(updateParagraph.mock.calls).toEqual([['p1', '']]);
    });

    it('正在编辑的段落：在编辑框里的文字上替换，并把结果同步回编辑框', async () => {
      const updateParagraph = vi.fn(() => Promise.resolve(true));
      const harness = await setup([paragraph('p1', '已保存：苹果')], { updateParagraph });
      const textarea = mountEditingTextarea('p1', '编辑中：香蕉和香蕉');
      harness.editingId.value = 'p1';
      harness.search.searchQuery.value = '香蕉';
      harness.search.replaceQuery.value = '橘子';
      harness.search.currentSearchMatchIndex.value = 0;
      await harness.search.replaceCurrent();
      expect(updateParagraph.mock.calls).toEqual([['p1', '编辑中：橘子和橘子']]);
      expect(textarea.value).toBe('编辑中：橘子和橘子');
    });

    it('不保留缩进的章节：每行开头的空白不参与替换；保留缩进时整段照换', async () => {
      const content = [paragraph('p1', '\u3000\u3000第一行\u3000完\n\u3000第二行')];
      const updateParagraph = vi.fn(() => Promise.resolve(true));
      const hidden = await setup(content, { chapter: { preserveIndents: false }, updateParagraph });
      hidden.search.searchQuery.value = '\u3000';
      hidden.search.currentSearchMatchIndex.value = 0;
      await hidden.search.replaceCurrent();
      expect(updateParagraph.mock.calls).toEqual([['p1', '\u3000\u3000第一行完\n\u3000第二行']]);
      app?.unmount();

      updateParagraph.mockClear();
      const kept = await setup(content, { updateParagraph });
      kept.search.searchQuery.value = '\u3000';
      kept.search.currentSearchMatchIndex.value = 0;
      await kept.search.replaceCurrent();
      expect(updateParagraph.mock.calls).toEqual([['p1', '第一行完\n第二行']]);
    });
  });

  describe('全部替换', () => {
    it('就地改写各命中段落选用的版本，刷新打开着的章节，记下撤销点并提示改了几段', async () => {
      const harness = await setup([
        paragraph('p1', 'Moon and moon'),
        paragraph('p2', '无关'),
        paragraph('p3', 'moon'),
        paragraph('p4'),
      ]);
      harness.search.searchQuery.value = 'moon';
      harness.search.replaceQuery.value = '$1月';
      await harness.search.replaceAll();
      expect(harness.saveState).toHaveBeenCalledWith('批量替换');
      expect(await harness.stored('p1')).toBe('$1月 and $1月');
      expect(await harness.stored('p2')).toBe('无关');
      expect(await harness.stored('p3')).toBe('$1月');
      const saved = (await ChapterContentService.loadChapterContent('c'))!;
      expect(saved.map((entry) => entry.translations.length)).toEqual([1, 1, 1, 0]);
      expect(saved[0]!.translations[0]!.id).toBe('tr-p1');
      // 打开着的章节换成了写入后的正文，查找结果随之更新
      expect(harness.chapter.value.content![0]!.translations[0]!.translation).toBe('$1月 and $1月');
      expect(matchedIds(harness)).toEqual([]);
      expect(harness.summaries()).toEqual(['已替换 2 处内容']);
    });

    it('正在编辑的段落以编辑框为准，写入后退出编辑；会变成空白的段落不动，也不计入条数', async () => {
      const harness = await setup([paragraph('p1', '苹果'), paragraph('p2', '已保存：梨')]);
      const textarea = mountEditingTextarea('p2', '编辑中：苹果派');
      harness.editingId.value = 'p2';
      harness.search.searchQuery.value = '苹果';
      harness.search.replaceQuery.value = '';
      await harness.search.replaceAll();
      expect(await harness.stored('p1')).toBe('苹果');
      expect(await harness.stored('p2')).toBe('编辑中：派');
      expect(textarea.value).toBe('编辑中：派');
      expect(harness.editingId.value).toBeNull();
      expect(harness.summaries()).toEqual(['已替换 1 处内容']);
    });

    it('存储里的原文已经变了时整批拒绝：什么也不写，提示失败而不是成功', async () => {
      const harness = await setup([paragraph('p1', 'moon'), paragraph('p2', 'moon')]);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await ChapterContentService.saveChapterContent(
        'c',
        [{ ...paragraph('p1', 'moon'), text: '修订后的原文' }, paragraph('p2', 'moon')],
        { bookId: 'b' },
      );
      harness.search.searchQuery.value = 'moon';
      harness.search.replaceQuery.value = 'sun';
      await harness.search.replaceAll();
      expect(await harness.stored('p1')).toBe('moon');
      expect(await harness.stored('p2')).toBe('moon');
      expect(harness.summaries()).toEqual(['批量替换失败']);
    });

    it('没有命中或替换前后没有变化时什么也不写', async () => {
      const harness = await setup([paragraph('p1', 'moon')]);
      harness.search.searchQuery.value = 'sun';
      await harness.search.replaceAll();
      expect(harness.saveState).not.toHaveBeenCalled();
      harness.search.searchQuery.value = 'moon';
      harness.search.replaceQuery.value = 'moon';
      await harness.search.replaceAll();
      expect(await harness.stored('p1')).toBe('moon');
      expect(harness.summaries()).toEqual([]);
    });
  });
});
