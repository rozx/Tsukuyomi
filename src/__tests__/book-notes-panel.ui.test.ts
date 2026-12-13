import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, h, nextTick, ref } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, type RouteRecordRaw } from 'vue-router';
import PrimeVue from 'primevue/config';
import ToastService from 'primevue/toastservice';
import ConfirmationService from 'primevue/confirmationservice';
import Tooltip from 'primevue/tooltip';
import { createAppI18n } from '../i18n/vue';
import { useBooksStore } from '../stores/books';
import { useUiStore } from '../stores/ui';
import { MemoryService } from '../services/memory-service';
import { dispatchMemoryChanged } from '../services/memory-cache';
import { EmbeddingService } from '../services/embedding-service';
import type { Memory } from '../models/memory';
import type { Novel } from '../models/novel';
import routes from '../router/routes';
import { seedBooks, seedUiLocale } from './store-seed';
import {
  buildBookNotesRoute,
  buildLegacyBookSettingRedirect,
  isBookNotesTab,
  parseBookNotesTab,
  type BookNotesTab,
} from '../composables/book-details/book-notes-route';
import BookNotesPanel from '../components/novel/BookNotesPanel.vue';

const variantRef = vi.hoisted(() => ({
  current: null as { value: 'desktop' | 'tablet' | 'mobile' } | null,
}));
const initialVariant = vi.hoisted(() => ({ value: 'desktop' as 'desktop' | 'tablet' | 'mobile' }));
vi.mock('src/composables/useDeviceVariant', async () => {
  const { ref: vueRef } = await import('vue');
  return {
    useDeviceVariant: () => {
      if (!variantRef.current) {
        variantRef.current = vueRef(initialVariant.value);
      } else {
        variantRef.current.value = initialVariant.value;
      }
      return { variant: variantRef.current };
    },
  };
});

import BookDetailsPage from '../pages/BookDetailsPage.vue';

let app: App | undefined;

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  variantRef.current = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function makeBook(overrides: Partial<Novel> = {}): Novel {
  return {
    id: 'b1',
    title: 'Moonlit Chronicle',
    targetLanguage: 'zh-CN',
    createdAt: new Date(0),
    lastEdited: new Date(0),
    terminologies: [
      {
        id: 't1',
        name: '魔力炉',
        translation: { id: 'tt1', translation: '魔力炉', aiModelId: '' },
      },
      { id: 't2', name: '星塔', translation: { id: 'tt2', translation: '星塔', aiModelId: '' } },
    ],
    characterSettings: [
      {
        id: 'c1',
        name: 'レオン',
        sex: 'male',
        translation: { id: 'ct1', translation: '莱昂', aiModelId: '' },
        aliases: [],
      },
    ],
    volumes: [
      {
        id: 'v1',
        title: '第一卷',
        chapters: [{ id: 'ch1', title: '第一章', createdAt: new Date(0), lastEdited: new Date(0) }],
      },
    ],
    ...overrides,
  };
}

describe('book-notes-route 路由与 tab 解析工具', () => {
  it('校验合法的设定笔记页签值', () => {
    expect(isBookNotesTab('terms')).toBe(true);
    expect(isBookNotesTab('characters')).toBe(true);
    expect(isBookNotesTab('memory')).toBe(true);
    expect(isBookNotesTab('TERMS')).toBe(false);
    expect(isBookNotesTab('translation')).toBe(false);
    expect(isBookNotesTab('')).toBe(false);
    expect(isBookNotesTab(null)).toBe(false);
    expect(isBookNotesTab(undefined)).toBe(false);
  });

  it('解析 query.tab：支持大小写与数组参数，缺省或非法回退默认页签', () => {
    expect(parseBookNotesTab(undefined)).toBe('terms');
    expect(parseBookNotesTab(null)).toBe('terms');
    expect(parseBookNotesTab('')).toBe('terms');
    expect(parseBookNotesTab('invalid')).toBe('terms');
    expect(parseBookNotesTab('invalid', 'memory')).toBe('memory');
    expect(parseBookNotesTab('characters')).toBe('characters');
    expect(parseBookNotesTab('MEMORY')).toBe('memory');
    expect(parseBookNotesTab(['Characters', 'terms'])).toBe('characters');
    expect(parseBookNotesTab([null, 'memory'])).toBe('memory');
    expect(parseBookNotesTab(['bad', 'worse'])).toBe('terms');
  });

  it('构造新路径与旧路径重定向目标', () => {
    expect(buildBookNotesRoute('b1', 'characters')).toEqual({
      path: '/books/b1/settings/notes',
      query: { tab: 'characters' },
    });
    expect(
      buildLegacyBookSettingRedirect('b1', 'Memory', { from: 'bookmark', tab: 'old' }),
    ).toEqual({
      path: '/books/b1/settings/notes',
      query: { from: 'bookmark', tab: 'memory' },
    });
  });
});

describe('Vue Router 真实路由表：设定笔记路径与旧路径重定向', () => {
  function createAppRouter() {
    // 替换懒加载组件为轻量桩，仅验证 routes.ts 中的 path 与 redirect 规则
    const stub = { render: () => null };
    const stubRecord = (record: RouteRecordRaw): RouteRecordRaw => {
      if ('redirect' in record && record.redirect) {
        return { path: record.path, redirect: record.redirect };
      }
      if (record.children) {
        return {
          path: record.path,
          component: stub,
          children: record.children.map(stubRecord),
        };
      }
      return { path: record.path, component: stub };
    };
    return createRouter({
      history: createMemoryHistory(),
      routes: routes.map(stubRecord),
    });
  }

  it.each(['terms', 'characters', 'memory'] as const)(
    '旧路径 /books/b1/settings/%s 重定向到 /books/b1/settings/notes?tab=%s',
    async (legacyTab) => {
      const router = createAppRouter();
      await router.push(`/books/b1/settings/${legacyTab}?ref=ext`);
      expect(router.currentRoute.value.path).toBe('/books/b1/settings/notes');
      expect(router.currentRoute.value.params.setting).toBe('notes');
      expect(router.currentRoute.value.query).toEqual({ ref: 'ext', tab: legacyTab });
    },
  );

  it('新路径 /books/b1/settings/notes 及 translation / update 均正常匹配', async () => {
    const router = createAppRouter();
    await router.push('/books/b1/settings/notes?tab=memory');
    expect(router.currentRoute.value.path).toBe('/books/b1/settings/notes');
    expect(router.currentRoute.value.params.setting).toBe('notes');
    expect(router.currentRoute.value.query.tab).toBe('memory');

    await router.push('/books/b1/settings/translation');
    expect(router.currentRoute.value.params.setting).toBe('translation');

    await router.push('/books/b1/settings/update');
    expect(router.currentRoute.value.params.setting).toBe('update');
  });
});

function makeMemory(id: string, content: string, summary: string): Memory {
  return {
    id,
    bookId: 'b1',
    content,
    summary,
    createdAt: 1,
    updatedAt: 1,
    lastAccessedAt: 1,
  };
}

describe('BookNotesPanel 合并面板组件', () => {
  async function mountNotesPanel(
    initialTab: BookNotesTab = 'terms',
    locale: 'zh-CN' | 'en-US' = 'zh-CN',
  ) {
    const pinia = createPinia();
    setActivePinia(pinia);
    seedUiLocale(locale);
    const book = makeBook();
    seedBooks([book]);
    const memories: Memory[] = [
      makeMemory('m1', '魔力炉在北塔', '魔力炉'),
      makeMemory('m2', '莱昂使用敬语', '莱昂语气'),
      makeMemory('m3', '星塔位于首都', '星塔'),
    ];
    vi.spyOn(MemoryService, 'getAllBookMemories').mockImplementation(() =>
      Promise.resolve([...memories]),
    );
    vi.spyOn(MemoryService, 'countBookMemories').mockImplementation(() =>
      Promise.resolve(memories.length),
    );
    vi.spyOn(MemoryService, 'createMemory').mockImplementation((_bookId, content, summary) => {
      const created = makeMemory(`m${memories.length + 1}`, content, summary);
      memories.push(created);
      dispatchMemoryChanged({ bookId: 'b1', memoryId: created.id, action: 'created' });
      return Promise.resolve(created);
    });

    const activeTab = ref<BookNotesTab>(initialTab);
    const onTabChange = vi.fn((tab: BookNotesTab) => {
      activeTab.value = tab;
    });

    const host = document.body.appendChild(document.createElement('div'));
    app = createApp({
      setup: () => () =>
        h(BookNotesPanel, {
          book: useBooksStore().getBookById('b1') ?? null,
          activeTab: activeTab.value,
          'onUpdate:activeTab': onTabChange,
        }),
    });
    app
      .use(pinia)
      .use(createAppI18n(locale))
      .use(PrimeVue)
      .use(ToastService)
      .use(ConfirmationService)
      .directive('tooltip', Tooltip)
      .mount(host);
    await flush();
    return { host, activeTab, onTabChange };
  }

  it('显示统一标题、三页签及实时数量角标，内嵌子面板不重复显示 panel-header', async () => {
    const { host } = await mountNotesPanel('terms');

    expect(host.querySelectorAll('.panel-header')).toHaveLength(1);
    expect(host.querySelector('h1.panel-title')?.textContent?.trim()).toBe('设定笔记');

    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(3);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]!.textContent).toContain('术语');
    expect(tabs[0]!.textContent).toContain('2');
    expect(tabs[1]!.textContent).toContain('角色');
    expect(tabs[1]!.textContent).toContain('1');
    expect(tabs[2]!.textContent).toContain('记忆');
    await vi.waitFor(() => {
      expect(tabs[2]!.textContent).toContain('3');
    });

    // 新增记忆后，记忆角标实时更新
    await MemoryService.createMemory('b1', '新记忆内容', '新记忆');
    await vi.waitFor(() => {
      expect(tabs[2]!.textContent).toContain('4');
    });
  });

  it('点击与键盘方向键切换页签，并只渲染当前子面板（无重复标题区、单页不显分页器、按钮带文字）', async () => {
    const { host, onTabChange } = await mountNotesPanel('terms');
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const initialDesc = host.querySelector('.notes-panel-header .panel-desc')?.textContent?.trim();

    expect(host.querySelector('.terminology-panel')).not.toBeNull();
    expect(host.querySelector('.character-setting-panel')).toBeNull();
    expect(host.querySelector('.p-paginator')).toBeNull();

    tabs[1]!.click();
    await flush();
    expect(onTabChange).toHaveBeenLastCalledWith('characters');
    expect(host.querySelector('.character-setting-panel')).not.toBeNull();
    expect(host.querySelectorAll('.panel-header')).toHaveLength(1);
    expect(host.querySelector('.notes-panel-header .panel-desc')?.textContent?.trim()).toBe(
      initialDesc,
    );
    expect(host.querySelector('.p-paginator')).toBeNull();

    // 键盘 ArrowRight 从角色切到记忆
    tabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flush();
    expect(onTabChange).toHaveBeenLastCalledWith('memory');
    expect(host.querySelector('.memory-panel')).not.toBeNull();
    expect(host.querySelectorAll('.panel-header')).toHaveLength(1);
    expect(host.querySelector('.p-paginator')).toBeNull();
    const memoryActionLabels = [
      ...host.querySelectorAll<HTMLButtonElement>('.toolbar-actions button'),
    ].map((btn) => btn.textContent?.trim());
    expect(memoryActionLabels).toEqual(['向量化', '导出', '导入', '添加记忆']);

    // 键盘 Home 回到术语，End 到记忆
    tabs[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await flush();
    expect(onTabChange).toHaveBeenLastCalledWith('terms');

    tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await flush();
    expect(onTabChange).toHaveBeenLastCalledWith('memory');
  });

  it('英文界面显示 Notes & lore 且不出现中文界面文字', async () => {
    const { host } = await mountNotesPanel('terms', 'en-US');
    expect(host.querySelector('h1.panel-title')?.textContent?.trim()).toBe('Notes & lore');
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((el) => el.textContent)).toEqual([
      expect.stringContaining('Terms'),
      expect.stringContaining('Characters'),
      expect.stringContaining('Memory'),
    ]);
  });
});

describe('BookDetailsPage 三端设定笔记整合', () => {
  async function mountBookDetails(
    device: 'desktop' | 'tablet' | 'mobile',
    initialPath: string,
    locale: 'zh-CN' | 'en-US' = 'zh-CN',
  ) {
    initialVariant.value = device;
    const pinia = createPinia();
    setActivePinia(pinia);
    seedUiLocale(locale);
    const ui = useUiStore();
    ui.setDeviceType(device === 'mobile' ? 'phone' : device);
    seedBooks([makeBook()]);
    vi.spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue([
      makeMemory('m1', '记忆正文', '记忆摘要'),
    ]);
    vi.spyOn(MemoryService, 'countBookMemories').mockResolvedValue(1);

    // 使用与真实 routes.ts 一致的书籍设置路由与重定向
    const bookRoutes: RouteRecordRaw[] = routes[0]!
      .children!.filter((r) => r.path.startsWith('books/:id'))
      .map((r): RouteRecordRaw => {
        const fullPath = `/${r.path}`;
        if ('redirect' in r && r.redirect) {
          return { path: fullPath, redirect: r.redirect };
        }
        return { path: fullPath, component: BookDetailsPage };
      });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [...bookRoutes, { path: '/:path(.*)*', component: { render: () => null } }],
    });
    await router.push(initialPath);
    await router.isReady();

    document.body.appendChild(document.createElement('div')).id = 'tablet-sysbar-leading';
    const host = document.body.appendChild(document.createElement('div'));
    app = createApp({ template: '<router-view />' });
    app
      .use(pinia)
      .use(router)
      .use(createAppI18n(locale))
      .use(PrimeVue)
      .use(ToastService)
      .use(ConfirmationService)
      .directive('tooltip', Tooltip)
      .mount(host);
    await flush();
    return { host, router, ui };
  }

  it('桌面端：侧栏展开态与折叠态仅保留 3 个设置项，点击设定笔记切到合并页并记住上次 Tab', async () => {
    const { host, router, ui } = await mountBookDetails('desktop', '/books/b1');

    // 展开态检查
    ui.bookSettingsMenuExpanded = true;
    await flush();
    const expandedItems = [...host.querySelectorAll<HTMLButtonElement>('.settings-menu-item')];
    expect(expandedItems.map((el) => el.textContent?.trim())).toEqual([
      '翻译设置',
      '设定笔记',
      '检查更新',
    ]);

    // 折叠态检查（3 个设置图标 + 1 个展开箭头；限定折叠态容器避免命中 Transition 离场节点）
    ui.bookSettingsMenuExpanded = false;
    await flush();
    const collapsedLabels = [
      ...host.querySelectorAll<HTMLButtonElement>(
        '.settings-menu-items--collapsed .settings-menu-item',
      ),
    ].map((el) => el.getAttribute('aria-label'));
    expect(collapsedLabels).toEqual(['翻译设置', '设定笔记', '检查更新', '展开设置菜单']);

    // 点击「设定笔记」进入合并页，默认术语 Tab
    const notesBtn = host.querySelector<HTMLButtonElement>(
      '.settings-menu-items--collapsed button[aria-label="设定笔记"]',
    )!;
    notesBtn.click();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe('/books/b1/settings/notes?tab=terms');
    });
    expect(host.querySelector('.workspace-context-label')?.textContent?.trim()).toBe('设定笔记');
    expect(host.querySelector('.book-notes-panel')).not.toBeNull();
    expect(host.querySelector('.terminology-panel')).not.toBeNull();

    // 切到「角色」Tab，同步 URL
    const charTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) =>
      el.textContent?.includes('角色'),
    )!;
    charTab.click();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe('/books/b1/settings/notes?tab=characters');
    });
    expect(host.querySelector('.character-setting-panel')).not.toBeNull();

    // 切去翻译设置再点回设定笔记，保留上次的「角色」Tab
    host
      .querySelector<HTMLButtonElement>(
        '.settings-menu-items--collapsed button[aria-label="翻译设置"]',
      )!
      .click();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.path).toBe('/books/b1/settings/translation');
    });

    host
      .querySelector<HTMLButtonElement>(
        '.settings-menu-items--collapsed button[aria-label="设定笔记"]',
      )!
      .click();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe('/books/b1/settings/notes?tab=characters');
    });
    expect(host.querySelector('.character-setting-panel')).not.toBeNull();
  });

  it('桌面端：访问旧路径 /settings/memory 自动重定向并激活记忆 Tab；非法 tab 回退术语', async () => {
    const { host, router } = await mountBookDetails('desktop', '/books/b1/settings/memory');
    expect(router.currentRoute.value.fullPath).toBe('/books/b1/settings/notes?tab=memory');
    expect(host.querySelector('.memory-panel')).not.toBeNull();

    await router.push('/books/b1/settings/notes?tab=not-a-tab');
    await flush();
    expect(host.querySelector('.terminology-panel')).not.toBeNull();
  });

  it('手机端：保持四段标签不嵌套二级 Tab，切换同步到统一路由，旧路径重定向生效', async () => {
    const { host, router } = await mountBookDetails('mobile', '/books/b1/settings/characters');
    expect(router.currentRoute.value.fullPath).toBe('/books/b1/settings/notes?tab=characters');
    expect(host.querySelector('.book-notes-panel')).toBeNull();
    expect(host.querySelector('.character-setting-panel')).not.toBeNull();

    const segButtons = [...host.querySelectorAll<HTMLButtonElement>('.mbd-seg-btn')];
    expect(segButtons).toHaveLength(4);
    expect(segButtons[2]!.classList.contains('mbd-seg-btn-active')).toBe(true);

    // 点击手机端「记忆」分段，路由同步到 ?tab=memory
    segButtons[3]!.click();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe('/books/b1/settings/notes?tab=memory');
    });
    expect(host.querySelector('.memory-panel')).not.toBeNull();

    // 点击手机端「章节」分段，回到书籍主路径
    segButtons[0]!.click();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.path).toBe('/books/b1');
    });
  });

  it('平板端：侧栏仅保留 3 个设置项并复用设定笔记合并页', async () => {
    const { host, router, ui } = await mountBookDetails('tablet', '/books/b1');
    ui.bookSettingsMenuExpanded = true;
    await flush();

    const expandedItems = [
      ...host.querySelectorAll<HTMLButtonElement>('.settings-menu-expanded .settings-menu-item'),
    ];
    expect(expandedItems.map((el) => el.textContent?.trim())).toEqual([
      '翻译设置',
      '设定笔记',
      '检查更新',
    ]);

    expandedItems[1]!.click();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe('/books/b1/settings/notes?tab=terms');
    });
    expect(host.querySelector('.book-notes-panel')).not.toBeNull();
  });

  it('跨断点切换（桌面 → 手机）保留当前激活的设定笔记页签', async () => {
    const { host, ui } = await mountBookDetails('desktop', '/books/b1/settings/notes?tab=memory');
    expect(host.querySelector('.book-notes-panel')).not.toBeNull();
    expect(host.querySelector('.memory-panel')).not.toBeNull();

    // 切换到手机断点
    ui.setDeviceType('phone');
    variantRef.current!.value = 'mobile';
    await flush();

    expect(host.querySelector('.book-notes-panel')).toBeNull();
    expect(host.querySelector('.memory-panel')).not.toBeNull();
    const segButtons = [...host.querySelectorAll<HTMLButtonElement>('.mbd-seg-btn')];
    expect(segButtons[3]!.classList.contains('mbd-seg-btn-active')).toBe(true);
  });
});
