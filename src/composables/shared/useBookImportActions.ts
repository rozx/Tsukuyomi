import type { Novel } from 'src/models/novel';
import type { useBooksStore } from 'src/stores/books';
import type { useCoverHistoryStore } from 'src/stores/cover-history';
import type { useToastWithHistory } from 'src/composables/useToastHistory';
import type { AppLocale } from 'src/models/locale';
import type { MessageKey } from 'src/i18n/types';
import { translateText } from 'src/i18n/translate';
import {
  planBookDetailsUpdate,
  restoreBookDetails,
  saveBookDetails,
  type BookDetailsInput,
} from 'src/services/agent-base/book-info';
import { createBookWithChapters, deleteBook } from 'src/services/agent-base/library';

/**
 * 新增书籍的共享依赖。差异只来自"关闭哪个弹窗"，通过 `onAfterImport` 回调传入。
 * （从网站导入已改为 /books/new/web 同步工作区，由同步服务写入。）
 */
export interface CreateImportBookHandlerOptions {
  getUiLocale: () => AppLocale;
  /** 写入已改由基底完成，这里不再使用；调用方不再传入后即可删除 */
  booksStore?: ReturnType<typeof useBooksStore>;
  coverHistoryStore: ReturnType<typeof useCoverHistoryStore>;
  toast: ReturnType<typeof useToastWithHistory>;
  /** 保存成功后的副作用（例如 `showAddDialog.value = false`）。 */
  onAfterImport?: () => void;
}

type BookFormIssue = 'TITLE_REQUIRED' | 'INVALID_WEB_URL' | 'INVALID_CHAPTERS';

/** 书籍表单没通过基底校验时显示的说明 */
export function bookFormIssueKey(reason: BookFormIssue): MessageKey {
  if (reason === 'TITLE_REQUIRED') return 'bookDialogUi.titleRequired';
  if (reason === 'INVALID_WEB_URL') return 'bookDialogUi.invalidWebUrl';
  return 'bookDialogUi.saveRejected';
}

/** BookDialog 的表单数据对应到基底的书籍表单修改：只带表单里出现的字段 */
function toBookDetailsInput(formData: Partial<Novel>): BookDetailsInput {
  return {
    title: formData.title,
    author: formData.author,
    description: formData.description,
    tags: formData.tags,
    alternateTitles: formData.alternateTitles,
    webUrl: formData.webUrl,
    // 带着 cover 键但值为空，表示用户清除了封面
    ...('cover' in formData ? { cover: formData.cover ?? null } : {}),
    // 表单里卷章只有「全部清除」这一种改法
    ...(formData.volumes?.length === 0 ? { removeAllChapters: true } : {}),
  };
}

export type SaveBookFormResult =
  | { ok: false; reason: 'TITLE_REQUIRED' | 'INVALID_WEB_URL' }
  | {
      ok: true;
      /** 保存之后的书名 */
      title: string;
      /** 撤销这次保存：只恢复这次改到的字段 */
      revert: () => Promise<void>;
    };

/**
 * 保存编辑书籍的表单（书籍详情页与书库页共用）：校验与写入都由基底完成，
 * 与 Agent 的 update_book_info 用同一套规则。
 */
export async function saveBookFormChanges(
  book: Novel,
  formData: Partial<Novel>,
): Promise<SaveBookFormResult> {
  const plan = planBookDetailsUpdate(toBookDetailsInput(formData));
  if (!plan.ok) return plan;
  // 撤销回调会进入消息历史，之后可能在另一本书的页面触发，必须锁定被保存书籍的 id
  const bookId = book.id;
  const { previous, book: saved } = await saveBookDetails(book, plan);
  return { ok: true, title: saved.title, revert: () => restoreBookDetails(bookId, previous) };
}

/**
 * `handleSave` / `saveNewBook`（BookDialog 新增书籍）在 IndexPage / BooksPage 完全一致：
 * 把表单数据交给基底建书、加入封面历史、关闭新增弹窗、弹「添加成功」toast（可撤销）。
 * 表单没通过校验时提示原因，弹窗保持打开。
 */
export function createSaveNewBookHandler(options: CreateImportBookHandlerOptions) {
  const { coverHistoryStore, toast, onAfterImport } = options;

  return async function saveNewBook(formData: Partial<Novel>): Promise<void> {
    const locale = options.getUiLocale();
    const created = await createBookWithChapters({
      title: formData.title ?? '',
      author: formData.author,
      description: formData.description,
      tags: formData.tags,
      alternateTitles: formData.alternateTitles,
      webUrls: formData.webUrl,
      cover: formData.cover,
      // 手动新建的书以当时的界面语言为目标语言
      targetLanguage: locale,
    });
    if (!created.ok) {
      toast.add({
        severity: 'error',
        summary: translateText(locale, 'bookDialogUi.saveFailed'),
        detail: translateText(locale, bookFormIssueKey(created.reason)),
        life: 3000,
      });
      return;
    }
    const newBook = created.book;

    if (newBook.cover) {
      void coverHistoryStore.addCover(newBook.cover);
    }

    onAfterImport?.();
    toast.add({
      severity: 'success',
      summary: translateText(locale, 'appUi.bookAdded.summary'),
      detail: translateText(locale, 'appUi.bookAdded.detail', { title: newBook.title }),
      life: 3000,
      onRevert: async () => {
        await deleteBook(newBook.id);
      },
    });
  };
}
