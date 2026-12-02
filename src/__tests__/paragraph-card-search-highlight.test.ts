import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createAppI18n } from '../i18n/vue';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ToastService from 'primevue/toastservice';
import ParagraphCard from '../components/novel/ParagraphCard.vue';
import { readerSearchMatchOptions } from '../composables/book-details/useSearchReplace';
import { searchLoadedParagraphs } from '../services/agent-base/chapters/paragraph-search';
import { useBooksStore } from '../stores/books';
import type { Novel, Paragraph } from '../models/novel';

let app: App | undefined;
beforeEach(() =>
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  ),
);
afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const paragraphWith = (translation: string): Paragraph => ({
  id: 'p',
  text: '原文',
  selectedTranslationId: 'cn',
  translations: [{ id: 'cn', translation, language: 'zh-CN', aiModelId: '' }],
});

/** 挂载一张段落卡片，返回标出来的片段 */
async function highlighted(
  translation: string,
  searchQuery: string,
  bookFields: Partial<Novel> = {},
): Promise<string[]> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const book: Novel = {
    id: 'b',
    title: '书',
    targetLanguage: 'zh-CN',
    createdAt: new Date(0),
    lastEdited: new Date(0),
    ...bookFields,
  };
  useBooksStore().books = [book];
  const paragraph = paragraphWith(translation);
  const host = document.body.appendChild(document.createElement('div'));
  app = createApp({ render: () => h(ParagraphCard, { paragraph, bookId: 'b', searchQuery }) });
  app.use(pinia).use(PrimeVue).use(createAppI18n('zh-CN')).use(ToastService).mount(host);
  await nextTick();
  const marks = [...host.querySelectorAll('mark.search-highlight')].map(
    (mark) => mark.textContent ?? '',
  );
  // 查找结果列表用的是同一套选项：列出这一段，当且仅当卡片上标得出
  const listed = searchLoadedParagraphs([paragraph], 'zh-CN', {
    match: { kind: 'keywords', keywords: [searchQuery], ...readerSearchMatchOptions(book) },
    searchIn: 'translation',
  });
  expect(listed.length > 0).toBe(marks.length > 0);
  app.unmount();
  app = undefined;
  return marks;
}

describe('段落卡片标出查找结果：与查找结果列表用基底的同一套匹配', () => {
  it('不区分大小写标出每一处；没有查找词或没有命中时不标', async () => {
    expect(await highlighted('Moon over the moon', 'moon')).toEqual(['Moon', 'moon']);
    expect(await highlighted('Moon over the moon', '')).toEqual([]);
    expect(await highlighted('Moon over the moon', '星')).toEqual([]);
  });

  it('查找空白时把空白也标出来（列表里查得到，卡片上也看得到）', async () => {
    expect(await highlighted('月 光 石', ' ')).toEqual([' ', ' ']);
  });

  it('显示时规范化符号的书：照着看到的写法查找，另一种写法的标点同样标出', async () => {
    const normalized = { normalizeSymbolsOnDisplay: true };
    expect(await highlighted('他说，好', ',', normalized)).toEqual(['，']);
    // 没开规范化时严格按字面
    expect(await highlighted('他说，好', ',')).toEqual([]);
  });
});
