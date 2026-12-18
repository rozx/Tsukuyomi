import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useBookDetailsStore } from 'src/stores/book-details';

const STORAGE_KEY = 'tsukuyomi-book-details-ui';

describe('useBookDetailsStore · 目录排序与滚动位置持久化', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('未设置时排序默认为 asc、滚动位置默认为 0', () => {
    const store = useBookDetailsStore();
    store.loadState();

    expect(store.getCatalogSortOrder('book-a')).toBe('asc');
    expect(store.getCatalogScrollTop('book-a')).toBe(0);
  });

  it('按书籍独立持久化排序偏好，且设回 asc 时清理冗余键', () => {
    const store = useBookDetailsStore();
    store.loadState();

    store.setCatalogSortOrder('book-a', 'desc');
    store.setCatalogSortOrder('book-b', 'asc');

    expect(store.getCatalogSortOrder('book-a')).toBe('desc');
    expect(store.getCatalogSortOrder('book-b')).toBe('asc');

    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, unknown>;
    expect(raw.catalogSortOrder).toEqual({ 'book-a': 'desc' });

    // 重新创建 Pinia 实例验证从 localStorage 恢复
    setActivePinia(createPinia());
    const reloaded = useBookDetailsStore();
    reloaded.loadState();
    expect(reloaded.getCatalogSortOrder('book-a')).toBe('desc');
    expect(reloaded.getCatalogSortOrder('book-b')).toBe('asc');

    reloaded.setCatalogSortOrder('book-a', 'asc');
    expect(reloaded.getCatalogSortOrder('book-a')).toBe('asc');
    const afterReset = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<
      string,
      unknown
    >;
    expect(afterReset.catalogSortOrder).toEqual({});
  });

  it('按书籍独立持久化滚动位置，四舍五入并忽略负数/非有限值', () => {
    const store = useBookDetailsStore();
    store.loadState();

    store.setCatalogScrollTop('book-a', 420.6);
    store.setCatalogScrollTop('book-b', -50);
    store.setCatalogScrollTop('book-c', Number.NaN);
    store.setCatalogScrollTop('book-d', Number.POSITIVE_INFINITY);

    expect(store.getCatalogScrollTop('book-a')).toBe(421);
    expect(store.getCatalogScrollTop('book-b')).toBe(0);
    expect(store.getCatalogScrollTop('book-c')).toBe(0);
    expect(store.getCatalogScrollTop('book-d')).toBe(0);

    setActivePinia(createPinia());
    const reloaded = useBookDetailsStore();
    reloaded.loadState();
    expect(reloaded.getCatalogScrollTop('book-a')).toBe(421);
    expect(reloaded.getCatalogScrollTop('book-b')).toBe(0);

    // 重置为 0 会删除该键
    reloaded.setCatalogScrollTop('book-a', 0);
    expect(reloaded.getCatalogScrollTop('book-a')).toBe(0);
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, unknown>;
    expect(raw.catalogScrollTop).toEqual({});
  });

  it('兼容旧版本 localStorage 数据并清洗损坏字段', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        expandedVolumes: { 'book-a': ['v1'] },
        selectedChapter: { 'book-a': 'c1' },
      }),
    );

    const legacy = useBookDetailsStore();
    legacy.loadState();
    expect(legacy.isVolumeExpanded('book-a', 'v1')).toBe(true);
    expect(legacy.getSelectedChapter('book-a')).toBe('c1');
    expect(legacy.getCatalogSortOrder('book-a')).toBe('asc');
    expect(legacy.getCatalogScrollTop('book-a')).toBe(0);

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        catalogSortOrder: { 'book-a': 'desc', 'book-bad': 'random', 'book-num': 123 },
        catalogScrollTop: {
          'book-a': 300.4,
          'book-neg': -10,
          'book-str': '500',
          'book-null': null,
        },
      }),
    );
    setActivePinia(createPinia());
    const sanitized = useBookDetailsStore();
    sanitized.loadState();
    expect(sanitized.getCatalogSortOrder('book-a')).toBe('desc');
    expect(sanitized.getCatalogSortOrder('book-bad')).toBe('asc');
    expect(sanitized.getCatalogSortOrder('book-num')).toBe('asc');
    expect(sanitized.getCatalogScrollTop('book-a')).toBe(300);
    expect(sanitized.getCatalogScrollTop('book-neg')).toBe(0);
    expect(sanitized.getCatalogScrollTop('book-str')).toBe(0);
    expect(sanitized.getCatalogScrollTop('book-null')).toBe(0);
  });

  it('localStorage 根值损坏为非对象时安全回退为空状态', () => {
    localStorage.setItem(STORAGE_KEY, 'null');
    const store = useBookDetailsStore();
    store.loadState();
    expect(store.getCatalogSortOrder('book-a')).toBe('asc');
    expect(store.getCatalogScrollTop('book-a')).toBe(0);
  });

  it('空 bookId 时忽略写入', () => {
    const store = useBookDetailsStore();
    store.loadState();
    store.setCatalogSortOrder('', 'desc');
    store.setCatalogScrollTop('', 120);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('未显式调用 loadState 时写入其他字段不得覆盖已持久化的滚动位置与排序', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        expandedVolumes: { 'book-a': ['v1'] },
        selectedChapter: {},
        showTranslationProgress: {},
        catalogSortOrder: { 'book-a': 'desc' },
        catalogScrollTop: { 'book-a': 888 },
      }),
    );

    const store = useBookDetailsStore();
    store.toggleVolume('book-a', 'v2');

    expect(store.getCatalogSortOrder('book-a')).toBe('desc');
    expect(store.getCatalogScrollTop('book-a')).toBe(888);
    expect(store.isVolumeExpanded('book-a', 'v1')).toBe(true);
    expect(store.isVolumeExpanded('book-a', 'v2')).toBe(true);
  });
});
