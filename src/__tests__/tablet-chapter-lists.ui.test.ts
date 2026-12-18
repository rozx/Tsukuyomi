import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue';
import { createI18n } from 'vue-i18n';
import { createPinia, setActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ToastService from 'primevue/toastservice';
import { createMemoryHistory, createRouter } from 'vue-router';
import messages from '../i18n';
import type { Chapter, Novel, Paragraph, Volume } from '../models/novel';
import { useUiStore } from '../stores/ui';
import { useBooksStore } from '../stores/books';
import { useSettingsStore } from '../stores/settings';
import { provideBookDetailsPage } from '../composables/book-details/useBookDetailsPage';
import {
  createChapterBatch,
  provideChapterBatch,
} from '../composables/book-details/useChapterBatch';
import { provideBooksTabletPage } from '../composables/books-page/useBooksTabletPage';
import type * as BooksPageModule from 'src/composables/books-page/useBooksPage';
import type * as ChapterProgressModule from 'src/services/agent-base/chapters/chapter-progress';
import VolumesListTablet from '../components/novel/VolumesListTablet.vue';
import BooksTabletChapterTree from '../pages/books-page/BooksTabletChapterTree.vue';

const mockBooksPage = vi.hoisted(() => ({
  filteredBooks: null as ReturnType<typeof ref<Novel[]>> | null,
}));

vi.mock('src/composables/books-page/useBooksPage', async (importOriginal) => {
  const actual = await importOriginal<typeof BooksPageModule>();
  return {
    ...actual,
    injectBooksPage: () => ({
      filteredBooks: mockBooksPage.filteredBooks ?? ref([]),
      sortOptions: ref([]),
      selectedSort: ref('default'),
      sortMenuRef: ref(null),
      getTotalChapters: (b: Novel) =>
        (b.volumes ?? []).reduce((sum, v) => sum + (v.chapters?.length ?? 0), 0),
      addBook: vi.fn(),
      importBookFromWeb: vi.fn(),
      importBookFromJson: vi.fn(),
    }),
  };
});

vi.mock('src/services/agent-base/chapters/chapter-progress', async (importOriginal) => {
  const actual = await importOriginal<typeof ChapterProgressModule>();
  return {
    ...actual,
    countStoredChaptersProgress: vi.fn((ids: string[]) =>
      Promise.resolve(
        new Map(
          ids.map((id) => [
            id,
            id === 'c1'
              ? { total: 10, translated: 10 }
              : id === 'c2'
                ? { total: 10, translated: 6 }
                : { total: 10, translated: 0 },
          ]),
        ),
      ),
    ),
  };
});

const now = new Date(0);
const mkParagraph = (id: string, translated: boolean): Paragraph => ({
  id,
  text: `原文 ${id}`,
  selectedTranslationId: translated ? `t-${id}` : '',
  translations: translated
    ? [{ id: `t-${id}`, translation: `译文 ${id}`, aiModelId: 'm', language: 'zh-CN' }]
    : [],
});
const mkChapter = (id: string, title: string, content: Paragraph[] = []): Chapter => ({
  id,
  title: { original: title, translation: { id: `ct-${id}`, translation: '', aiModelId: '' } },
  content,
  contentLoaded: true,
  createdAt: now,
  lastEdited: now,
});
const mkVolume = (id: string, title: string, chapters: Chapter[]): Volume => ({
  id,
  title: { original: title, translation: { id: `vt-${id}`, translation: '', aiModelId: '' } },
  chapters,
});
const mkBook = (id: string, volumes: Volume[]): Novel => ({
  id,
  title: '测试小说',
  targetLanguage: 'zh-CN',
  createdAt: now,
  lastEdited: now,
  terminologies: [],
  characterSettings: [],
  volumes,
});

let activeApp: App | undefined;
afterEach(() => {
  activeApp?.unmount();
  activeApp = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function stubOrientation(portrait: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('portrait') ? portrait : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('VolumesListTablet · 平板阅读器侧栏目录', () => {
  const volumes = [
    mkVolume('v1', '第一卷', [
      mkChapter('c1', '第一章 已译完的章节标题'),
      mkChapter('c2', '第二章 正在翻译中的较长章节标题测试'),
      mkChapter('c3', '第三章 尚未翻译的章节'),
    ]),
  ];
  const book = mkBook('b1', volumes);

  function mountVolumesList(
    options: {
      managing?: boolean;
      selecting?: boolean;
      isPageLoading?: boolean;
      isLoadingChapterContent?: boolean;
      selectedChapterId?: string | null;
      reorderDisabled?: boolean;
    } = {},
  ) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const onNavigate = vi.fn();
    const onToggle = vi.fn();
    const expanded = ref(new Set(['v1']));
    const bookRef = ref<Novel | undefined>(book);
    const progressMap = new Map([
      ['c1', { total: 10, translated: 10 }],
      ['c2', { total: 10, translated: 6 }],
      ['c3', { total: 10, translated: 0 }],
    ]);

    const app = createApp(
      defineComponent({
        setup() {
          const batch = createChapterBatch(bookRef, () => progressMap);
          if (options.selecting) batch.selection.enter();
          provideChapterBatch(batch);
          return () =>
            h(VolumesListTablet, {
              volumes,
              book,
              selectedChapterId: options.selectedChapterId ?? 'c2',
              isPageLoading: options.isPageLoading ?? false,
              isLoadingChapterContent: options.isLoadingChapterContent ?? false,
              managing: options.managing ?? false,
              reorderDisabled: options.reorderDisabled ?? false,
              isVolumeExpanded: (id: string) => expanded.value.has(id),
              chapterStatus: (id: string) =>
                id === 'c1' ? 'done' : id === 'c2' ? 'inProgress' : 'pending',
              chapterStatusPercent: (id: string) => (id === 'c1' ? 100 : id === 'c2' ? 60 : 0),
              chapterStatusLabel: (id: string) =>
                id === 'c1' ? '100%' : id === 'c2' ? '60%' : '0%',
              chapterStatusTextColor: () => '#A3B7CF',
              volumeDoneCount: () => 1,
              hasProgressData: true,
              onToggleVolume: onToggle,
              onNavigateToChapter: onNavigate,
            });
        },
      }),
    );

    const el = document.body.appendChild(document.createElement('div'));
    app
      .use(pinia)
      .use(PrimeVue)
      .use(ToastService)
      .use(createI18n({ legacy: false, locale: 'zh-CN', messages }))
      .mount(el);
    activeApp = app;
    return { el, onNavigate, onToggle };
  }

  it('卷头不包含嵌套 button，普通模式隐藏行尾 ⋮ 且仅对翻译中章节展示百分比徽章', async () => {
    const { el, onNavigate } = mountVolumesList({ managing: false });
    await flush();

    // 无非法嵌套 button
    expect(el.querySelector('button button')).toBeNull();
    // 卷头显示旋转箭头与已译/总数
    const volRow = el.querySelector<HTMLElement>('.vt-row--vol');
    expect(volRow).not.toBeNull();
    expect(volRow?.getAttribute('aria-expanded')).toBe('true');
    expect(volRow?.textContent).toContain('1/3');
    // 普通模式不显示 ⋮ 按钮
    expect(el.querySelectorAll('.vt-row-more')).toHaveLength(0);
    // 渲染微型进度环
    expect(el.querySelectorAll('.cpr-ring')).toHaveLength(3);
    // 只有翻译中的 c2 显示百分比胶囊，done 和 pending 不占右侧宽度
    const pctPills = [...el.querySelectorAll('.vt-row-pct')].map((n) => n.textContent?.trim());
    expect(pctPills).toEqual(['60%']);

    // 点击章节行正常触发跳转
    el.querySelectorAll<HTMLElement>('.vt-row--chapter')[0]?.click();
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate.mock.calls[0]?.[0]?.id).toBe('c1');
  });

  it('管理模式显示卷与章节 ⋮ 按钮，且点击章节行主体不触发跳转', async () => {
    const { el, onNavigate } = mountVolumesList({ managing: true });
    await flush();

    // 1 个卷 + 3 个章节 = 4 个 ⋮ 按钮
    expect(el.querySelectorAll('.vt-row-more')).toHaveLength(4);
    expect(el.querySelector('button button')).toBeNull();

    // 管理模式下点击章节主体不触发跳转
    el.querySelectorAll<HTMLElement>('.vt-row--chapter')[0]?.click();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('页面加载中渲染骨架屏，切章加载中在目标章显示加载指示并阻止跳转', async () => {
    const loadingView = mountVolumesList({ isPageLoading: true });
    await flush();
    expect(loadingView.el.querySelector('.vt-loading')).not.toBeNull();
    expect(loadingView.el.querySelectorAll('.vt-row--vol')).toHaveLength(0);

    activeApp?.unmount();
    document.body.innerHTML = '';

    const chapLoading = mountVolumesList({
      isLoadingChapterContent: true,
      selectedChapterId: 'c2',
    });
    await flush();
    const rows = chapLoading.el.querySelectorAll<HTMLElement>('.vt-row--chapter');
    expect(rows[1]?.querySelector('.pi-spinner')).not.toBeNull();
    rows[1]?.click();
    expect(chapLoading.onNavigate).not.toHaveBeenCalled();
  });

  it('多选模式显示复选框与完成度徽章并隐藏 ⋮', async () => {
    const { el, onNavigate } = mountVolumesList({ selecting: true, managing: false });
    await flush();

    expect(el.querySelectorAll('.vt-row-more')).toHaveLength(0);
    expect(el.querySelectorAll('.cb-check')).toHaveLength(4);
    el.querySelectorAll<HTMLElement>('.vt-row--chapter')[0]?.click();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('倒序禁用重排时章节菜单中的上移与下移均处于禁用态', async () => {
    const { el } = mountVolumesList({ managing: true, reorderDisabled: true });
    await flush();

    // index 2 是中间章 c2 的 ⋮ 按钮（0=卷，1=c1，2=c2）
    const moreButtons = el.querySelectorAll<HTMLButtonElement>('.vt-row-more');
    moreButtons[2]?.click();
    await flush();

    const menuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const moveUp = menuItems.find((item) => item.textContent?.includes('上移'));
    const moveDown = menuItems.find((item) => item.textContent?.includes('下移'));
    expect(moveUp?.getAttribute('aria-disabled')).toBe('true');
    expect(moveDown?.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('useBookDetailsPage · 平板竖屏抽屉闭环与管理/多选互斥', () => {
  it('竖屏选章与切设置自动收起抽屉；返回章节列表打开目录；管理与多选互斥', async () => {
    stubOrientation(true);
    const pinia = createPinia();
    setActivePinia(pinia);
    await useSettingsStore().setUiLocale('zh-CN');
    useUiStore().setDeviceType('tablet');

    const c1 = mkChapter('c1', '第一章', [mkParagraph('p1', true)]);
    const c2 = mkChapter('c2', '第二章', [mkParagraph('p2', false)]);
    const book = mkBook('b1', [mkVolume('v1', '第一卷', [c1, c2])]);
    await useBooksStore().addBook(book);

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/books/:id', component: { render: () => null } },
        { path: '/books/:id/settings/:setting', component: { render: () => null } },
      ],
    });
    await router.push('/books/b1');

    let ctx!: ReturnType<typeof provideBookDetailsPage>;
    const app = createApp(
      defineComponent({
        setup() {
          ctx = provideBookDetailsPage();
          return () => h('div');
        },
      }),
    );
    app
      .use(pinia)
      .use(router)
      .use(PrimeVue)
      .use(ToastService)
      .use(createI18n({ legacy: false, locale: 'zh-CN', messages }))
      .mount(document.body.appendChild(document.createElement('div')));
    activeApp = app;
    await flush();

    // 竖屏打开抽屉后点选章节，抽屉自动关闭
    ctx.isTabletSidebarOpen.value = true;
    ctx.onNavigateToChapter(c2);
    expect(ctx.isTabletSidebarOpen.value).toBe(false);

    // 竖屏打开抽屉后切换各设置页，抽屉自动关闭
    ctx.isTabletSidebarOpen.value = true;
    ctx.navigateToTranslationSetting();
    expect(ctx.isTabletSidebarOpen.value).toBe(false);

    ctx.isTabletSidebarOpen.value = true;
    ctx.navigateToNotesSetting();
    expect(ctx.isTabletSidebarOpen.value).toBe(false);

    ctx.isTabletSidebarOpen.value = true;
    ctx.navigateToUpdateSetting();
    expect(ctx.isTabletSidebarOpen.value).toBe(false);

    // 返回章节列表会打开平板侧栏
    ctx.onNavigateToChapterList();
    expect(ctx.isTabletSidebarOpen.value).toBe(true);

    // 管理模式与批量多选互斥
    ctx.toggleTabletCatalogManage();
    expect(ctx.isTabletCatalogManaging.value).toBe(true);
    ctx.enterTabletBatchSelection();
    expect(ctx.isTabletCatalogManaging.value).toBe(false);
    expect(ctx.chapterBatch.selection.active.value).toBe(true);
    ctx.toggleTabletCatalogManage();
    expect(ctx.chapterBatch.selection.active.value).toBe(false);
    expect(ctx.isTabletCatalogManaging.value).toBe(true);
  });
});

describe('BooksTabletChapterTree · 平板书库详情按卷卡片与响应式网格', () => {
  async function mountLibraryTree(book: Novel) {
    stubOrientation(false);
    const pinia = createPinia();
    setActivePinia(pinia);
    mockBooksPage.filteredBooks = ref([book]);

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/books', component: { render: () => null } },
        { path: '/books/:id', component: { render: () => null } },
      ],
    });
    await router.push('/books');
    const pushSpy = vi.spyOn(router, 'push');

    let ctx!: ReturnType<typeof provideBooksTabletPage>;
    const app = createApp(
      defineComponent({
        setup() {
          ctx = provideBooksTabletPage();
          return () => h(BooksTabletChapterTree);
        },
      }),
    );
    const el = document.body.appendChild(document.createElement('div'));
    app
      .use(pinia)
      .use(router)
      .use(PrimeVue)
      .use(ToastService)
      .use(createI18n({ legacy: false, locale: 'zh-CN', messages }))
      .mount(el);
    activeApp = app;
    await flush();
    return { el, ctx, pushSpy };
  }

  it('默认仅展开首卷、卷可彻底收起为 0 章、支持全部展开/收起及新增卷/章入口', async () => {
    const book = mkBook('lib1', [
      mkVolume('v1', '第一卷', [
        mkChapter('c1', '第一章'),
        mkChapter('c2', '第二章'),
        mkChapter('c3', '第三章'),
        mkChapter('c4', '第四章'),
        mkChapter('c5', '第五章'),
        mkChapter('c6', '第六章'),
      ]),
      mkVolume('v2', '第二卷', [mkChapter('c7', '第七章'), mkChapter('c8', '第八章')]),
    ]);

    const { el, ctx, pushSpy } = await mountLibraryTree(book);

    // 渲染按卷卡片 + 卷内网格（不再使用 legacy 强制 5 章预览）
    expect(el.querySelectorAll('.tl-vol-card')).toHaveLength(2);
    expect(el.querySelectorAll('.tl-vol-grid')).toHaveLength(1);
    // 第一卷展开全部 6 章，第二卷彻底折叠为 0 章
    expect(el.querySelectorAll('.tl-chap-card')).toHaveLength(6);

    // 点击第一卷头彻底收起为 0 章
    el.querySelectorAll<HTMLElement>('.tl-vol-head')[0]?.click();
    await nextTick();
    expect(el.querySelectorAll('.tl-chap-card')).toHaveLength(0);

    // 点击「全部展开」展开全部 8 章
    el.querySelector<HTMLButtonElement>('[data-testid="tl-toggle-all-vols"]')?.click();
    await nextTick();
    expect(el.querySelectorAll('.tl-chap-card')).toHaveLength(8);

    // 再次点击「全部收起」收起全部卷
    el.querySelector<HTMLButtonElement>('[data-testid="tl-toggle-all-vols"]')?.click();
    await nextTick();
    expect(el.querySelectorAll('.tl-chap-card')).toHaveLength(0);

    // 新增卷 / 新增章入口触发对话框状态
    el.querySelector<HTMLButtonElement>('[data-testid="tl-add-vol"]')?.click();
    await nextTick();
    expect(ctx.chapterMgmt.showAddVolumeDialog.value).toBe(true);

    el.querySelector<HTMLButtonElement>('[data-testid="tl-add-chap"]')?.click();
    await nextTick();
    expect(ctx.chapterMgmt.showAddChapterDialog.value).toBe(true);

    // 展开首卷后，管理模式显示 ⋮ 且点击章节不导航
    el.querySelectorAll<HTMLElement>('.tl-vol-head')[0]?.click();
    await nextTick();
    el.querySelector<HTMLButtonElement>('[data-testid="tl-manage-btn"]')?.click();
    await nextTick();
    expect(el.querySelectorAll('.tl-tree-more-btn').length).toBeGreaterThan(0);
    el.querySelector<HTMLElement>('.tl-chap-card')?.click();
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('通过新增卷/新增章对话保存回调实际写入书籍并关闭对话框', async () => {
    const initialBook = mkBook('lib-save', [mkVolume('v1', '第一卷', [mkChapter('c1', '第一章')])]);
    stubOrientation(false);
    const pinia = createPinia();
    setActivePinia(pinia);
    await useSettingsStore().setUiLocale('zh-CN');
    const booksStore = useBooksStore();
    await booksStore.addBook(initialBook);
    mockBooksPage.filteredBooks = ref(booksStore.books);

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/books', component: { render: () => null } },
        { path: '/books/:id', component: { render: () => null } },
      ],
    });
    await router.push('/books');

    let ctx!: ReturnType<typeof provideBooksTabletPage>;
    const app = createApp(
      defineComponent({
        setup() {
          ctx = provideBooksTabletPage();
          return () => h(BooksTabletChapterTree);
        },
      }),
    );
    const el = document.body.appendChild(document.createElement('div'));
    app
      .use(pinia)
      .use(router)
      .use(PrimeVue)
      .use(ToastService)
      .use(createI18n({ legacy: false, locale: 'zh-CN', messages }))
      .mount(el);
    activeApp = app;
    await flush();

    // 模拟 AddVolumeDialog @save(title) 回调
    el.querySelector<HTMLButtonElement>('[data-testid="tl-add-vol"]')?.click();
    await nextTick();
    expect(ctx.chapterMgmt.showAddVolumeDialog.value).toBe(true);
    await ctx.chapterMgmt.handleAddVolume('第二卷 · 新篇章');
    await flush();
    expect(ctx.chapterMgmt.showAddVolumeDialog.value).toBe(false);
    const afterVol = booksStore.getBookById('lib-save');
    expect(afterVol?.volumes).toHaveLength(2);

    // 模拟 AddChapterDialog @save({ title, volumeId }) 回调
    el.querySelector<HTMLButtonElement>('[data-testid="tl-add-chap"]')?.click();
    await nextTick();
    expect(ctx.chapterMgmt.showAddChapterDialog.value).toBe(true);
    const newVolId = afterVol!.volumes![1]!.id;
    await ctx.chapterMgmt.handleAddChapter({ title: '序章 · 星夜', volumeId: newVolId });
    await flush();
    expect(ctx.chapterMgmt.showAddChapterDialog.value).toBe(false);
    const afterChap = booksStore.getBookById('lib-save');
    expect(afterChap?.volumes?.[1]?.chapters).toHaveLength(1);
  });
});
