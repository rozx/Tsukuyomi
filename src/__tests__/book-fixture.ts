import { createPinia, setActivePinia } from 'pinia';
import { useBooksStore } from '../stores/books';
import { useAIModelsStore } from '../stores/ai-models';
import { LibraryPersistence } from '../services/library-persistence';
import { getDB } from '../utils/indexed-db';
import type { Chapter, Novel, Paragraph } from '../models/novel';

export function translationChapter(id: string, paragraphId: string): Chapter {
  const paragraph: Paragraph = {
    id: paragraphId,
    text: `source ${paragraphId}`,
    translations: [],
    selectedTranslationId: '',
  };
  return { id, title: '', content: [paragraph], createdAt: new Date(0), lastEdited: new Date(0) };
}

/**
 * 仅初始化 Pinia、默认模型与测试书籍，不加载 Vue / PrimeVue / useChapterTranslation。
 * 通过 LibraryPersistence 直接落库，跳过与夹具初始化无关的派生维护（向量防抖、全文索引失效等）。
 */
export async function bookFixture(chapters: Chapter[]) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const enabled = { enabled: true, temperature: 0.7 };
  useAIModelsStore().models = [
    {
      id: 'fixture-model',
      name: 'Fixture',
      provider: 'openai',
      model: 'fixture',
      enabled: true,
      apiKey: '',
      baseUrl: '',
      temperature: 0.7,
      maxInputTokens: 10000,
      maxOutputTokens: 1000,
      limitsSource: 'manual',
      lastEdited: new Date(0),
      isDefault: {
        translation: enabled,
        proofreading: enabled,
        termsTranslation: enabled,
        assistant: enabled,
      },
    },
  ];
  const books = useBooksStore();
  const book: Novel = {
    id: 'fixture-book',
    title: 'Fixture',
    targetLanguage: 'en-US',
    createdAt: new Date(0),
    lastEdited: new Date(0),
    volumes: [{ id: 'fixture-volume', title: '', chapters }],
  };
  books.books.push(book);
  books.isLoaded = true;
  await LibraryPersistence.saveBooks(await getDB(), [book]);
  return { pinia, books };
}
