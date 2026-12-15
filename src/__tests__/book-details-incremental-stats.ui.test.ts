import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import ToastService from 'primevue/toastservice';
import { createMemoryHistory, createRouter } from 'vue-router';
import { useBooksStore } from '../stores/books';
import { BookService } from '../services/book-service';
import { provideBookDetailsPage } from '../composables/book-details/useBookDetailsPage';
import * as chapterProgress from '../services/agent-base/chapters/chapter-progress';
import type * as NovelUtils from '../utils';
import type { Novel } from '../models/novel';

const counts = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('src/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof NovelUtils>();
  return {
    ...actual,
    getNovelCharCountAsync: (...args: Parameters<typeof actual.getNovelCharCountAsync>) => {
      counts.read(...args);
      return actual.getNovelCharCountAsync(...args);
    },
  };
});

let app: App | undefined;

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  counts.read.mockReset();
});

function createTwoChapterBook(): Novel {
  const now = new Date('2026-01-01T00:00:00Z');
  return {
    id: 'b-inc',
    title: '增量测试书',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    terminologies: [
      {
        id: 'term-1',
        name: '原文甲',
        translation: { id: 'tr-1', translation: '译文甲', aiModelId: 'm1', language: 'zh-CN' },
      },
    ],
    characterSettings: [
      {
        id: 'char-1',
        name: '原文乙',
        sex: undefined,
        translation: { id: 'cr-1', translation: '译文乙', aiModelId: 'm1', language: 'zh-CN' },
        aliases: [],
      },
    ],
    volumes: [
      {
        id: 'v1',
        title: { original: '卷一', translation: { id: 'vt1', translation: '', aiModelId: '' } },
        chapters: [
          {
            id: 'c1',
            title: {
              original: '第一章',
              translation: { id: 'ct1', translation: '', aiModelId: '' },
            },
            createdAt: now,
            lastEdited: now,
            content: [
              { id: 'p1', text: '原文甲', translations: [], selectedTranslationId: '' },
              { id: 'p2', text: '原文乙', translations: [], selectedTranslationId: '' },
            ],
          },
          {
            id: 'c2',
            title: {
              original: '第二章',
              translation: { id: 'ct2', translation: '', aiModelId: '' },
            },
            createdAt: now,
            lastEdited: now,
            content: [{ id: 'p3', text: '原文丙', translations: [], selectedTranslationId: '' }],
          },
        ],
      },
    ],
  };
}

describe('P0-1 书籍详情页纯译文写回增量统计', () => {
  it('单章纯译文写回跳过全书原文字数重算并仅增量更新该章进度，且保持术语角色引用稳定', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    await BookService.saveBook(createTwoChapterBook());
    const books = useBooksStore();
    await books.loadBooks();

    const fullProgressSpy = vi.spyOn(chapterProgress, 'countStoredChaptersProgress');

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/books/:id', component: { render: () => null } }],
    });
    await router.push('/books/b-inc');

    let details!: ReturnType<typeof provideBookDetailsPage>;
    app = createApp({
      setup() {
        details = provideBookDetailsPage();
        return () => null;
      },
    });
    app.use(pinia).use(router).use(ToastService).mount(document.createElement('div'));

    await vi.waitFor(() => expect(details.stats.value?.wordCount).toBe(9));
    await vi.waitFor(() => expect(details.continueReadingChapter.value?.id).toBe('c1'));
    expect(details.mobileBookProgress.value).toBe(0);
    const termsRefBefore = details.stableTerminologies.value;
    const charsRefBefore = details.stableCharacterSettings.value;

    counts.read.mockClear();
    fullProgressSpy.mockClear();

    // 写入第一章全部两段译文（2/3 ≈ 67%，下一未译章应推进到 c2）
    await books.editParagraphTranslations('b-inc', 'c1', 'zh-CN', [
      {
        type: 'append',
        paragraphId: 'p1',
        originalText: '原文甲',
        translation: { id: 't1', translation: '译文甲', aiModelId: 'm1', language: 'zh-CN' },
      },
      {
        type: 'append',
        paragraphId: 'p2',
        originalText: '原文乙',
        translation: { id: 't2', translation: '译文乙', aiModelId: 'm1', language: 'zh-CN' },
      },
    ]);

    await vi.waitFor(() => expect(details.mobileBookProgress.value).toBe(67));
    expect(details.continueReadingChapter.value?.id).toBe('c2');
    // 必须跳过整书字数重算与整书全量进度扫描
    expect(counts.read).not.toHaveBeenCalled();
    expect(fullProgressSpy).not.toHaveBeenCalled();
    // 术语和角色内容未变，引用必须保持完全一致以命中高亮 WeakMap 缓存
    expect(details.stableTerminologies.value).toBe(termsRefBefore);
    expect(details.stableCharacterSettings.value).toBe(charsRefBefore);

    // 切换目标语言时必须触发全量重算
    await books.updateBook('b-inc', { targetLanguage: 'en-US' });
    await vi.waitFor(() => expect(details.mobileBookProgress.value).toBe(0));
    expect(fullProgressSpy).toHaveBeenCalled();
  });
});
