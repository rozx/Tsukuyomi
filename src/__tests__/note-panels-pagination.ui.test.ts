import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, h, nextTick, type App, type Component } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import { createAppI18n } from '../i18n/vue';
import type { CharacterSetting, Novel, Terminology } from '../models/novel';
import type { Memory } from '../models/memory';
import TerminologyPanel from '../components/novel/TerminologyPanel.vue';
import CharacterSettingPanel from '../components/novel/CharacterSettingPanel.vue';
import MemoryPanel from '../components/novel/MemoryPanel.vue';
import { MemoryService } from '../services/memory-service';
import { EmbeddingService } from '../services/embedding-service';
import { seedBooks, seedUiLocale } from './store-seed';

const toast = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({ useToastWithHistory: () => toast }));

let app: App | undefined;
let currentGridWidth = 1600;
let currentViewportHeight = 760;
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

function makeTerms(count: number): Terminology[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `term-${idx + 1}`,
    name: `术语 ${idx + 1}`,
    translation: { id: `tt-${idx + 1}`, translation: `Term ${idx + 1}`, aiModelId: '' },
  }));
}

function makeCharacters(count: number): CharacterSetting[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `char-${idx + 1}`,
    name: `角色 ${idx + 1}`,
    sex: undefined,
    translation: { id: `ct-${idx + 1}`, translation: `Char ${idx + 1}`, aiModelId: '' },
    aliases: [],
  }));
}

function makeMemories(bookId: string, count: number): Memory[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `mem-${idx + 1}`,
    bookId,
    summary: `记忆摘要 ${idx + 1}`,
    content: `记忆内容 ${idx + 1}`,
    createdAt: idx + 1,
    lastAccessedAt: idx + 1,
  }));
}

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

beforeEach(() => {
  currentGridWidth = 1600;
  currentViewportHeight = 760;
  resizeCallbacks.clear();

  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);

  const originalGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
    const style = originalGetComputedStyle(el, pseudo);
    if (el instanceof HTMLElement && el.classList.contains('panel-grid')) {
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'gridTemplateColumns') return '';
          if (prop === 'columnGap' || prop === 'rowGap') return '16px';
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    if (el instanceof HTMLElement && el.classList.contains('p-dataview-content')) {
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'paddingTop' || prop === 'paddingBottom') return '0px';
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
    if (this.classList.contains('panel-grid') || this.classList.contains('p-dataview-content')) {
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

async function mountPanel(
  panel: Component,
  options: {
    width: number;
    height?: number;
    book?: Partial<Novel>;
    memories?: Memory[];
  },
) {
  currentGridWidth = options.width;
  currentViewportHeight = options.height ?? 760;

  const pinia = createPinia();
  setActivePinia(pinia);
  seedUiLocale('zh-CN');

  const book: Novel = {
    id: 'book-1',
    title: '测试书',
    targetLanguage: 'zh-CN',
    createdAt: new Date(0),
    lastEdited: new Date(0),
    terminologies: [],
    characterSettings: [],
    ...options.book,
  };
  seedBooks([book]);

  if (options.memories) {
    vi.spyOn(MemoryService, 'getAllMemories').mockResolvedValue(options.memories);
  }

  const host = document.body.appendChild(document.createElement('div'));
  app = createApp({
    setup() {
      return () => h(panel, { book, embedded: true });
    },
  });
  app
    .use(pinia)
    .use(createAppI18n('zh-CN'))
    .use(PrimeVue)
    .use(ToastService)
    .use(ConfirmationService)
    .mount(host);

  await flush();

  return {
    host,
    resize: (width: number, height = currentViewportHeight) => {
      currentGridWidth = width;
      currentViewportHeight = height;
      for (const cb of [...resizeCallbacks]) {
        cb();
      }
    },
  };
}

function getPageButtons(host: HTMLElement) {
  return [...host.querySelectorAll<HTMLButtonElement>('.p-paginator-page')];
}

describe('设定笔记三面板（术语 / 角色 / 记忆）网格整行自适应分页', () => {
  it('TerminologyPanel：5 列宽屏下 98 条术语全部显示在第一页且不显分页器', async () => {
    // 1600px 宽对应 5 列（(1600 + 16) / (300 + 16) = 5.11），首档对齐为 100
    const { host } = await mountPanel(TerminologyPanel, {
      width: 1600,
      book: { terminologies: makeTerms(98) },
    });

    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(98);
    expect(host.querySelector('.p-paginator')).toBeNull();
  });

  it('TerminologyPanel：5 列 101 条时第一页满 20 行（100 条），下拉档位按列对齐且 resize 保持档位', async () => {
    const { host, resize } = await mountPanel(TerminologyPanel, {
      width: 1600,
      book: { terminologies: makeTerms(101) },
    });

    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(100);
    const pages = getPageButtons(host);
    expect(pages.map((b) => b.textContent?.trim())).toEqual(['1', '2']);
    expect(host.querySelector('.p-paginator-rpp-dropdown')?.textContent?.trim()).toBe('100');

    pages[1]!.click();
    await flush();
    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(1);

    // 打开下拉框选择第二档 145（全部 101 条归入第 1 页，但分页器仍保留以便切回 100）
    host.querySelector<HTMLElement>('.p-paginator-rpp-dropdown')?.click();
    await flush();
    const dropdownOptions = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(dropdownOptions.map((opt) => opt.textContent?.trim())).toEqual([
      '100',
      '145',
      '195',
      '290',
    ]);
    dropdownOptions[1]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await flush();

    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(101);
    expect(host.querySelector('.p-paginator')).not.toBeNull();

    // 切到 7 列宽屏后，保持第二档并自动切换为 7 列整倍数 147
    resize(2240);
    await flush();
    expect(host.querySelector('.p-paginator-rpp-dropdown')?.textContent?.trim()).toBe('147');
  });

  it('CharacterSettingPanel：7 列宽屏下 97 位角色不分页', async () => {
    // 2240px 宽对应 7 列（(2240 + 16) / (300 + 16) = 7.13），首档对齐为 98
    const { host } = await mountPanel(CharacterSettingPanel, {
      width: 2240,
      book: { characterSettings: makeCharacters(97) },
    });

    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(97);
    expect(host.querySelector('.p-paginator')).toBeNull();
  });

  it('CharacterSettingPanel：7 列宽屏下 99 位角色第一页满 14 行（98 位）', async () => {
    const { host } = await mountPanel(CharacterSettingPanel, {
      width: 2240,
      book: { characterSettings: makeCharacters(99) },
    });

    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(98);
    expect(getPageButtons(host).map((b) => b.textContent?.trim())).toEqual(['1', '2']);
  });

  it('MemoryPanel：7 列宽屏下 97 条记忆全部显示在第一页且不显分页器', async () => {
    const { host } = await mountPanel(MemoryPanel, {
      width: 2240,
      memories: makeMemories('book-1', 97),
    });

    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(97);
    expect(host.querySelector('.p-paginator')).toBeNull();
  });

  it('MemoryPanel：7 列 99 条在第二页缩窄到 5 列（首档 100）时自动回第一页并隐藏分页器', async () => {
    const { host, resize } = await mountPanel(MemoryPanel, {
      width: 2240,
      memories: makeMemories('book-1', 99),
    });

    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(98);
    const pages = getPageButtons(host);
    expect(pages).toHaveLength(2);
    pages[1]!.click();
    await flush();
    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(1);

    resize(1600);
    await flush();
    expect(host.querySelectorAll('.panel-grid > *')).toHaveLength(99);
    expect(host.querySelector('.p-paginator')).toBeNull();
  });
});
