import type { AppLocale } from 'src/models/locale';
import type { Novel } from 'src/models/novel';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

/** 仅在内存中写入 UI 语言并标记已加载，避免 UI / Composable 单元测试触发 IndexedDB 读写。 */
export function seedUiLocale(locale: AppLocale): ReturnType<typeof useSettingsStore> {
  const settings = useSettingsStore();
  settings.settings.uiLocale = locale;
  settings.isLoaded = true;
  return settings;
}

/** 仅在内存中填充书库并标记已加载，避免触发 BookService / maintainLibraryChanges / IndexedDB。 */
export function seedBooks(books: Novel[]): ReturnType<typeof useBooksStore> {
  const store = useBooksStore();
  store.books = books;
  store.isLoaded = true;
  return store;
}
