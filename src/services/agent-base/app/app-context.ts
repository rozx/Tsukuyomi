import { isLocalEmbeddingAvailable } from '../tooling/tool-availability';
import { APP_VERSION } from 'src/constants/version';
import type { AppLocale } from 'src/models/locale';
import type { Novel, Paragraph } from 'src/models/novel';
import { getLanguageTranslation, getNameTranslation } from 'src/services/localization/selection';
import { titleOriginal } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useSettingsStore } from 'src/stores/settings';
import { isElectron } from 'src/utils/platform';
import { findChapterInBook, loadChapterParagraphs } from '../library/book-access';

/**
 * 基底 · 应用上下文：用户在哪个页面、打开了哪本书哪一章、选中了哪个段落，以及界面语言、
 * 版本与运行环境。工具只把这份快照呈现成自己的字段名，不自己去读各个 store。
 */

type SimplePageKind = 'home' | 'books' | 'book_import' | 'ai_models' | 'agent_mcp' | 'settings';

/** 用户所在的页面（与 src/router/routes.ts 对应） */
export type AppPage =
  | { kind: 'unknown'; path: string | null }
  | { kind: SimplePageKind; path: string }
  | { kind: 'help'; path: string; helpDocId?: string }
  | { kind: 'import'; path: string; importTaskId?: string }
  | { kind: 'book'; path: string; bookId: string }
  | { kind: 'book_settings'; path: string; bookId: string; section: string };

const SIMPLE_PAGES: Record<string, 'home' | 'books' | 'ai_models' | 'agent_mcp' | 'settings'> = {
  '': 'home',
  books: 'books',
  ai: 'ai_models',
  mcp: 'agent_mcp',
  settings: 'settings',
};

/** 这些页面的子路径也算作该页面：它们可能展示密钥或令牌，不能因为路径多一段就认不出来 */
const SENSITIVE_ROOT_PAGES: Record<string, 'ai_models' | 'agent_mcp' | 'settings'> = {
  ai: 'ai_models',
  mcp: 'agent_mcp',
  settings: 'settings',
};

/** 这些页面可能展示 API 密钥、同步令牌或 MCP 认证令牌，认不出的页面也默认不暴露划选的文字 */
const SENSITIVE_SELECTION_PAGES = new Set<AppPage['kind']>([
  'agent_mcp',
  'settings',
  'ai_models',
  'unknown',
]);

/** 把应用内路径翻译成「用户在哪个页面」（大小写不敏感）；没有接入路由时路径为 null */
export function describeAppPage(rawPath: string | null): AppPage {
  if (rawPath === null) return { kind: 'unknown', path: null };
  const path = rawPath.split(/[?#]/)[0] ?? '';
  const segments = path.split('/').filter((segment) => segment.length > 0);
  const [first = '', second, third, fourth] = segments;
  const firstLower = first.toLowerCase();

  if (firstLower in SENSITIVE_ROOT_PAGES) {
    return { kind: SENSITIVE_ROOT_PAGES[firstLower]!, path };
  }
  if (segments.length <= 1 && firstLower in SIMPLE_PAGES) {
    return { kind: SIMPLE_PAGES[firstLower]!, path };
  }
  if (firstLower === 'help') {
    return { kind: 'help', path, ...(second ? { helpDocId: second } : {}) };
  }
  if (firstLower === 'import') {
    return { kind: 'import', path, ...(second ? { importTaskId: second } : {}) };
  }
  if (firstLower === 'books' && second) {
    if (second.toLowerCase() === 'new') return { kind: 'book_import', path };
    if (third?.toLowerCase() === 'settings' && fourth) {
      return { kind: 'book_settings', path, bookId: second, section: fourth.toLowerCase() };
    }
    if (segments.length === 2) return { kind: 'book', path, bookId: second };
  }
  return { kind: 'unknown', path };
}

/** 界面语言（用户在设置里选的） */
export function getUiLocale(): AppLocale {
  return useSettingsStore().uiLocale;
}

/** 用户正打开的书与章节、选中与鼠标所在的段落 */
export interface OpenContext {
  currentBookId: string | null;
  currentChapterId: string | null;
  hoveredParagraphId: string | null;
  selectedParagraphId: string | null;
}

/**
 * 读取用户正打开的位置（只有这几个 ID，不读正文）。聊天助手开始一次执行时取一次，执行期间
 * 不再跟着界面变；应用上下文的快照（readAppContext）也从这里取位置。
 */
export function readOpenContext(): OpenContext {
  return useContextStore().getContext;
}

function readSelectedText(maxLength: number): string | null {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
  const text = window.getSelection()?.toString().trim() ?? '';
  if (!text) return null;
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** 打开着的章节里的一个段落：原文与书的目标语言下选用的译文 */
export interface ParagraphInView {
  id: string;
  chapterId: string;
  /** 在章节全部段落（含空段落）里的序号 */
  index: number;
  text: string;
  translation: string | null;
}

/** 打开着的章节及其进度；空段落不计入 */
export interface OpenChapterView {
  id: string;
  titleOriginal: string;
  titleTranslation: string;
  paragraphCount: number;
  translatedCount: number;
}

export interface AppContextSnapshot {
  page: AppPage;
  currentBookId: string | null;
  currentBookTitle: string | null;
  currentChapterId: string | null;
  /** 当前章节在打开的书里找不到时为 null（currentChapterId 照常给出） */
  currentChapter: OpenChapterView | null;
  selectedParagraphId: string | null;
  selectedParagraph: ParagraphInView | null;
  hoveredParagraph: ParagraphInView | null;
  /** 用户在页面上划选的文字；可能展示密钥的页面与认不出的页面不给 */
  selectedText: string | null;
  uiLocale: AppLocale;
  appVersion: string;
  /** 打开的书的目标语言；没有打开书时为简中 */
  targetLanguage: AppLocale;
  isElectron: boolean;
  booksLoaded: boolean;
  bookCount: number;
  localEmbeddingEnabled: boolean;
}

function describeParagraph(
  paragraphs: readonly Paragraph[],
  paragraphId: string | null,
  chapterId: string,
  language: AppLocale,
): ParagraphInView | null {
  if (!paragraphId) return null;
  const index = paragraphs.findIndex((p) => p.id === paragraphId);
  if (index < 0) return null;
  const paragraph = paragraphs[index]!;
  return {
    id: paragraph.id,
    chapterId,
    index,
    text: paragraph.text,
    translation: getLanguageTranslation(paragraph, language)?.translation || null,
  };
}

/** 用户当前打开的章节，以及其中选中 / 鼠标所在的段落 */
async function describeOpenChapter(
  book: Novel | undefined,
  chapterId: string | null,
  selectedParagraphId: string | null,
  hoveredParagraphId: string | null,
): Promise<Pick<AppContextSnapshot, 'currentChapter' | 'selectedParagraph' | 'hoveredParagraph'>> {
  const empty = { currentChapter: null, selectedParagraph: null, hoveredParagraph: null };
  if (!book || !chapterId) return empty;
  const chapter = findChapterInBook(book, chapterId);
  if (!chapter) return empty;

  const language = book.targetLanguage ?? 'zh-CN';
  const paragraphs = await loadChapterParagraphs(chapter);
  const nonEmpty = paragraphs.filter((p) => p.text.trim().length > 0);
  return {
    currentChapter: {
      id: chapter.id,
      titleOriginal: titleOriginal(chapter.title),
      titleTranslation:
        typeof chapter.title === 'object'
          ? (getNameTranslation(chapter.title, language)?.translation ?? '')
          : '',
      paragraphCount: nonEmpty.length,
      translatedCount: nonEmpty.filter((p) =>
        Boolean(getLanguageTranslation(p, language)?.translation.trim()),
      ).length,
    },
    selectedParagraph: describeParagraph(paragraphs, selectedParagraphId, chapter.id, language),
    hoveredParagraph: describeParagraph(paragraphs, hoveredParagraphId, chapter.id, language),
  };
}

/**
 * 读取应用上下文的快照。
 * @param options.path 用户当前所在的应用内路径；没有接入路由时为 null
 * @param options.maxSelectedTextLength 划选的文字最多带回的长度，超出时截断并加省略号
 */
export async function readAppContext(options: {
  path: string | null;
  maxSelectedTextLength: number;
}): Promise<AppContextSnapshot> {
  const { currentBookId, currentChapterId, selectedParagraphId, hoveredParagraphId } =
    readOpenContext();
  const settingsStore = useSettingsStore();
  const booksStore = useBooksStore();
  const currentBook = currentBookId ? booksStore.getBookById(currentBookId) : undefined;
  const openChapter = await describeOpenChapter(
    currentBook,
    currentChapterId,
    selectedParagraphId,
    hoveredParagraphId,
  );
  const page = describeAppPage(options.path);

  return {
    page,
    currentBookId,
    currentBookTitle: currentBook?.title ?? null,
    currentChapterId,
    ...openChapter,
    selectedParagraphId,
    selectedText: SENSITIVE_SELECTION_PAGES.has(page.kind)
      ? null
      : readSelectedText(options.maxSelectedTextLength),
    uiLocale: settingsStore.uiLocale,
    appVersion: APP_VERSION,
    targetLanguage: currentBook?.targetLanguage ?? 'zh-CN',
    isElectron: isElectron(),
    booksLoaded: booksStore.isLoaded,
    bookCount: booksStore.books.length,
    localEmbeddingEnabled: isLocalEmbeddingAvailable(),
  };
}
