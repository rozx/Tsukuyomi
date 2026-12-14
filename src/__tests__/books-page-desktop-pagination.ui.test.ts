import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import { createAppI18n } from '../i18n/vue';
import type { Novel } from '../models/novel';
import { provideBooksPage, type BooksPageContext } from '../composables/books-page/useBooksPage';
import BooksPageDesktop from '../pages/books-page/BooksPageDesktop.vue';
import { seedBooks, seedUiLocale } from './store-seed';

const feedback = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({ useToastWithHistory: () => feedback }));

interface ResizeController {
  setSize: (width: number, height: number) => void;
  trigger: () => void;
}

let app: App | undefined;
let currentGridWidth = 2270;
let currentViewportHeight = 850;
let currentGridTemplateColumns = '';
const resizeCallbacks = new Set<() => void>();

class MockResizeObserver {
  private callback: ResizeObserverCallback;
  private targets = new Set<Element>();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    resizeCallbacks.add(this.notify);
  }

  observe(target: Element) {
    this.targets.add(target);
  }

  unobserve(target: Element) {
    this.targets.delete(target);
  }

  disconnect() {
    this.targets.clear();
    resizeCallbacks.delete(this.notify);
  }

  private notify = () => {
    if (this.targets.size === 0) return;
    const entries = [...this.targets].map(
      (target) =>
        ({
          target,
          contentRect: target.getBoundingClientRect(),
        }) as ResizeObserverEntry,
    );
    this.callback(entries, this as unknown as ResizeObserver);
  };
}

function makeBooks(count: number): Novel[] {
  const baseTime = new Date('2026-01-01T00:00:00Z').getTime();
  return Array.from({ length: count }, (_, idx) => ({
    id: `book-${idx + 1}`,
    title: `测试小说 ${idx + 1}`,
    author: `作者 ${idx + 1}`,
    targetLanguage: 'zh-CN',
    createdAt: new Date(baseTime + idx * 1000),
    lastEdited: new Date(baseTime + idx * 1000),
  }));
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

beforeEach(() => {
  currentGridWidth = 2270;
  currentViewportHeight = 850;
  currentGridTemplateColumns = '';
  resizeCallbacks.clear();

  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal('ResizeObserver', MockResizeObserver);

  const originalGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
    const style = originalGetComputedStyle(el, pseudo);
    if (el instanceof HTMLElement && el.classList.contains('library-grid')) {
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'gridTemplateColumns') return currentGridTemplateColumns;
          if (prop === 'columnGap' || prop === 'rowGap') return '12px';
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    if (el instanceof HTMLElement && el.classList.contains('p-dataview-content')) {
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'paddingTop') return '0px';
          if (prop === 'paddingBottom') return '16px';
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    return style;
  });

  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('library-grid') || this.classList.contains('p-dataview-content')) {
      return currentGridWidth;
    }
    return 0;
  });

  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('p-dataview-content')) {
      return currentViewportHeight;
    }
    return 0;
  });
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  resizeCallbacks.clear();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountDesktopLibrary(options: {
  bookCount: number;
  width?: number;
  height?: number;
  loaded?: boolean;
  gridTemplateColumns?: string;
}) {
  currentGridWidth = options.width ?? 2270;
  currentViewportHeight = options.height ?? 850;
  currentGridTemplateColumns = options.gridTemplateColumns ?? '';

  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = seedUiLocale('zh-CN');
  vi.spyOn(settingsStore, 'setBooksSortOption').mockImplementation((opt: string) => {
    settingsStore.settings.booksSortOption = opt;
    return Promise.resolve();
  });
  const booksStore = seedBooks(makeBooks(options.bookCount));
  if (options.loaded === false) {
    booksStore.isLoaded = false;
  }

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/books', component: { render: () => null } },
      { path: '/books/:id', component: { render: () => null } },
    ],
  });
  await router.push('/books');

  const i18n = createAppI18n('zh-CN');
  let ctx!: BooksPageContext;
  const host = document.body.appendChild(document.createElement('div'));

  app = createApp({
    setup() {
      ctx = provideBooksPage();
      return () => h(BooksPageDesktop);
    },
  });

  app
    .use(pinia)
    .use(router)
    .use(i18n)
    .use(PrimeVue)
    .use(ToastService)
    .use(ConfirmationService)
    .mount(host);

  await flush();

  const resize: ResizeController = {
    setSize(width: number, height: number) {
      currentGridWidth = width;
      currentViewportHeight = height;
      this.trigger();
    },
    trigger() {
      for (const cb of [...resizeCallbacks]) {
        cb();
      }
    },
  };

  return { host, ctx, booksStore, resize };
}

function getRenderedCards(host: HTMLElement) {
  return [...host.querySelectorAll('.library-book-card')];
}

function getPageButtons(host: HTMLElement) {
  return [...host.querySelectorAll<HTMLButtonElement>('.p-paginator-page')];
}

describe('BooksPageDesktop 网格整行自适应分页', () => {
  it('12 列宽屏下 21 本书全部显示在第一页，不会在第二行留空却出现第二页', async () => {
    // 2270px 宽对应 12 列（12*170 + 11*12 = 2172 <= 2270 < 2354），850px 高对应 2 行 => 每页 24 本
    const { host } = await mountDesktopLibrary({
      bookCount: 21,
      width: 2270,
      height: 850,
    });

    expect(getRenderedCards(host)).toHaveLength(21);
    expect(getPageButtons(host).map((btn) => btn.textContent?.trim())).toEqual(['1']);
  });

  it('12 列宽屏下 25 本书第一页铺满整 2 行（24 本），第 25 本才进入第二页', async () => {
    const { host } = await mountDesktopLibrary({
      bookCount: 25,
      width: 2270,
      height: 850,
    });

    expect(getRenderedCards(host)).toHaveLength(24);
    const pages = getPageButtons(host);
    expect(pages.map((btn) => btn.textContent?.trim())).toEqual(['1', '2']);

    pages[1]!.click();
    await flush();
    expect(getRenderedCards(host)).toHaveLength(1);
  });

  it('优先读取浏览器实际解析的 grid-template-columns 列数对齐分页', async () => {
    // 即使 DOM 宽度公式略有误差，浏览器真实渲染的 12 列轨道列表应直接作为依据
    const tracks12 = Array.from({ length: 12 }, () => '180px').join(' ');
    const { host } = await mountDesktopLibrary({
      bookCount: 24,
      width: 2100,
      height: 850,
      gridTemplateColumns: tracks12,
    });

    expect(getRenderedCards(host)).toHaveLength(24);
    expect(getPageButtons(host).map((btn) => btn.textContent?.trim())).toEqual(['1']);
  });

  it('6 列桌面宽度（1440px 窗口）下每页对齐为 24 本（4 满行），21 本不分页', async () => {
    // 1150px 宽对应 6 列（6*170 + 5*12 = 1080 <= 1150 < 1262）
    const { host } = await mountDesktopLibrary({
      bookCount: 21,
      width: 1150,
      height: 540,
    });

    expect(getRenderedCards(host)).toHaveLength(21);
    expect(getPageButtons(host)).toHaveLength(1);
  });

  it('7 列桌面宽度下每页对齐为 21 本（3 满行），22 本时第一页 21 本、第二页 1 本', async () => {
    // 1310px 宽对应 7 列（7*170 + 6*12 = 1262 <= 1310 < 1444）
    const { host } = await mountDesktopLibrary({
      bookCount: 22,
      width: 1310,
      height: 540,
    });

    expect(getRenderedCards(host)).toHaveLength(21);
    expect(getPageButtons(host)).toHaveLength(2);
  });

  it('4K 高屏（19 列、1780px 可视高）按可视高度至少展示 4 满行（76 本），不留底部空缺', async () => {
    const { host } = await mountDesktopLibrary({
      bookCount: 60,
      width: 3550,
      height: 1780,
    });

    expect(getRenderedCards(host)).toHaveLength(60);
    expect(getPageButtons(host)).toHaveLength(1);
  });

  it('在第二页拉宽窗口使每页容量增大时，自动对齐页首并避免卡片丢失或错页', async () => {
    // 初始 5 列（990px 宽）：每页 20 本；21 本书分 2 页
    const { host, resize } = await mountDesktopLibrary({
      bookCount: 21,
      width: 990,
      height: 540,
    });

    expect(getRenderedCards(host)).toHaveLength(20);
    const pagesBefore = getPageButtons(host);
    expect(pagesBefore).toHaveLength(2);

    // 切到第 2 页（first = 20），只看到 1 本书
    pagesBefore[1]!.click();
    await flush();
    expect(getRenderedCards(host)).toHaveLength(1);

    // 窗口拉宽到 12 列（每页 24 本）：总页数变为 1，first 自动对齐到 0，全部 21 本书可见
    resize.setSize(2270, 850);
    await flush();
    expect(getRenderedCards(host)).toHaveLength(21);
    expect(getPageButtons(host)).toHaveLength(1);
  });

  it('延迟加载完成以及搜索清空重挂载网格后，仍能正确测量列数并整行分页', async () => {
    const { host, ctx, booksStore } = await mountDesktopLibrary({
      bookCount: 21,
      width: 2270,
      height: 850,
      loaded: false,
    });

    // 加载中时未渲染网格
    expect(host.querySelector('.library-grid')).toBeNull();

    // 加载完成，挂载网格后立刻按 12 列计算 24 本/页
    booksStore.isLoaded = true;
    await flush();
    expect(getRenderedCards(host)).toHaveLength(21);
    expect(getPageButtons(host)).toHaveLength(1);

    // 搜索无结果导致网格卸载，随后清空搜索重挂载网格
    ctx.searchQuery.value = '不存在的书名';
    await flush();
    expect(host.querySelector('.library-grid')).toBeNull();

    ctx.searchQuery.value = '';
    await flush();
    expect(getRenderedCards(host)).toHaveLength(21);
    expect(getPageButtons(host)).toHaveLength(1);
  });

  it('在第二页修改搜索词或切换排序时回到第一页，删除末页唯一书籍时回退上一页', async () => {
    // 12 列 24 本/页，25 本书共 2 页
    const { host, ctx, booksStore } = await mountDesktopLibrary({
      bookCount: 25,
      width: 2270,
      height: 850,
    });

    getPageButtons(host)[1]!.click();
    await flush();
    expect(getRenderedCards(host)).toHaveLength(1);

    // 切换排序回到第 1 页
    ctx.selectedSort.value = 'title-asc';
    await flush();
    expect(getRenderedCards(host)).toHaveLength(24);

    // 切到第 2 页后修改搜索词（仍匹配全部 25 本），应重置回第 1 页
    getPageButtons(host)[1]!.click();
    await flush();
    expect(getRenderedCards(host)).toHaveLength(1);

    ctx.searchQuery.value = '测试小说';
    await flush();
    expect(getRenderedCards(host)).toHaveLength(24);

    // 再次切到第 2 页，删除第 25 本书后自动退回第 1 页（不再展示空页）
    getPageButtons(host)[1]!.click();
    await flush();
    expect(getRenderedCards(host)).toHaveLength(1);

    booksStore.books = booksStore.books.slice(0, 24);
    await flush();
    expect(getRenderedCards(host)).toHaveLength(24);
    expect(getPageButtons(host)).toHaveLength(1);
  });
});
