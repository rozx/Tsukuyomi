/**
 * 回归测试：平板章节工具栏 ⋮ 溢出菜单里打开另一个弹层，弹层要保持打开。
 *
 * 背景 bug：PrimeVue Popover 在 document 上常驻一个 click 冒泡监听（dismissable）。
 * 菜单项的 command 在点击事件派发途中就打开了 Popover，同一次点击随后冒泡到 document，
 * 点击目标是菜单项——既不在弹层里，也不在锚点 ⋮ 按钮里——被当成「点了外面」立刻关掉，
 * 弹层闪一下就没了。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref } from 'vue';
import type { App } from 'vue';
import { createI18n } from 'vue-i18n';
import PrimeVue from 'primevue/config';
import Popover from 'primevue/popover';
import TieredMenu from 'primevue/tieredmenu';
import messages from '../i18n';
import ChapterToolbarTablet from '../components/novel/ChapterToolbarTablet.vue';

type ToggleEventName =
  | 'onToggleTermPopover'
  | 'onToggleCharacterPopover'
  | 'onToggleMemoryPopover'
  | 'onToggleKeyboardShortcuts';

interface PopoverLike {
  toggle: (event: Event) => void;
  visible: boolean;
}

let app: App | undefined;

beforeEach(() => {
  // jsdom 缺这两个：Popover 打开时监听内容尺寸，TieredMenu 挂载时监听断点
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const toolbarProps = {
  selectedChapter: null,
  book: null,
  canUndo: false,
  canRedo: false,
  selectedChapterParagraphs: [],
  translatedCharCount: 0,
  modelName: 'model',
  translationStatus: { hasNone: true, hasAll: false },
  translationButtonLabel: 'translate',
  translationButtonMenuItems: [],
  isTranslatingChapter: false,
  isPolishingChapter: false,
  isSearchVisible: false,
  usedTermCount: 7,
  usedCharacterCount: 5,
  usedMemoryCount: 2,
};

/** 与页面一样：工具栏的事件直接调用弹层的 toggle(event) */
const mountWithPopover = (eventName: ToggleEventName) => {
  const popover = ref<PopoverLike | null>(null);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h('div', [
          h(ChapterToolbarTablet, {
            ...toolbarProps,
            [eventName]: (event: Event) => popover.value?.toggle(event),
          }),
          h(Popover, { ref: popover }, () => h('div', { class: 'test-popover-body' }, 'body')),
        ]),
    }),
  );
  app
    .use(createI18n({ legacy: false, locale: 'zh-CN', messages }))
    .use(PrimeVue)
    .mount(document.body.appendChild(document.createElement('div')));
  return popover;
};

/** 等点击派发完、延后的任务与渲染都跑完 */
const settle = async () => {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
};

/** 点 ⋮ 打开溢出菜单，再点文字为 label 的菜单项（用真实的冒泡 click） */
const clickOverflowItem = async (label: string) => {
  await nextTick();
  const overflowButton = document.querySelector<HTMLButtonElement>('button[title="更多操作"]');
  expect(overflowButton).not.toBeNull();
  overflowButton!.click();
  await nextTick();

  const item = [...document.querySelectorAll<HTMLElement>('.p-menu-item-content')].find((el) =>
    el.textContent?.includes(label),
  );
  expect(item).toBeDefined();
  item!.click();
  await settle();
};

describe('平板 ⋮ 溢出菜单打开的弹层', () => {
  it.each([
    ['术语', 'onToggleTermPopover'],
    ['角色', 'onToggleCharacterPopover'],
    ['记忆', 'onToggleMemoryPopover'],
    ['键盘快捷键', 'onToggleKeyboardShortcuts'],
  ] as const)('点「%s」打开的 Popover 不会被同一次点击关掉', async (label, eventName) => {
    const popover = mountWithPopover(eventName);
    await clickOverflowItem(label);
    expect(popover.value?.visible).toBe(true);
  });

  it('Popover 锚定到 ⋮ 按钮，之后点外面仍会关闭', async () => {
    const popover = mountWithPopover('onToggleTermPopover');
    await clickOverflowItem('术语');
    expect(popover.value?.visible).toBe(true);

    document.body.click();
    await settle();
    expect(popover.value?.visible).toBe(false);
  });

  it('点「导出章节」打开的导出菜单保持打开', async () => {
    const exportMenu = ref<{ toggle: (event: Event) => void; visible: boolean } | null>(null);
    app = createApp(
      defineComponent({
        setup: () => () =>
          h('div', [
            h(ChapterToolbarTablet, {
              ...toolbarProps,
              onToggleExport: (event: Event) => exportMenu.value?.toggle(event),
            }),
            h(TieredMenu, { ref: exportMenu, popup: true, model: [{ label: '导出原文' }] }),
          ]),
      }),
    );
    app
      .use(createI18n({ legacy: false, locale: 'zh-CN', messages }))
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));

    await clickOverflowItem('导出章节');
    expect(exportMenu.value?.visible).toBe(true);
  });
});
