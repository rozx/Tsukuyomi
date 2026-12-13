import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, defineComponent, h, nextTick, onMounted, ref } from 'vue';
import type { App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia } from 'pinia';
import { useSettingsStore } from '../stores/settings';
import { useUiStore } from '../stores/ui';
import { createAppI18n } from '../i18n/vue';

const variant = vi.hoisted(() => ({ current: undefined as unknown as { value: string } }));

vi.mock('src/composables/useDeviceVariant', async () => {
  const { ref: vueRef } = await import('vue');
  variant.current = vueRef('desktop');
  return { useDeviceVariant: () => ({ variant: variant.current }) };
});
vi.mock('src/composables/main-layout/useMainLayoutShell', () => ({
  useMainLayoutShell: () => ({
    handleToastClose: () => undefined,
    quickStartGuideVisible: false,
    dismissQuickStartGuide: () => undefined,
  }),
}));
// 变体外壳和全局弹窗与本测试无关，只保留每个变体里的页面出口
function shell(name: string) {
  return {
    default: defineComponent({
      setup: () => () =>
        h('div', { class: `shell-${name}` }, [
          h('div', { id: `route-outlet-${name}`, class: 'route-outlet' }),
        ]),
    }),
  };
}
vi.mock('src/layouts/main-layout/MainLayoutDesktop.vue', () => shell('desktop'));
vi.mock('src/layouts/main-layout/MainLayoutTablet.vue', () => shell('tablet'));
vi.mock('src/layouts/main-layout/MainLayoutMobile.vue', () => shell('mobile'));
vi.mock('src/components/dialogs/AskUserDialog.vue', () => ({ default: { render: () => null } }));
vi.mock('src/components/dialogs/QuickStartGuideDialog.vue', () => ({
  default: { render: () => null },
}));

vi.mock('src/components/novel/ReadingSky.vue', () => ({
  __esModule: true,
  default: defineComponent({
    props: { panelOpen: Boolean, tablet: Boolean, mobile: Boolean },
    setup: (props) => () =>
      h('div', {
        class: 'test-sky',
        'data-panel': props.panelOpen,
        'data-tablet': props.tablet,
        'data-mobile': props.mobile,
      }),
  }),
}));

const { default: MainLayout } = await import('src/layouts/MainLayout.vue');

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  variant.current.value = 'desktop';
  document.body.innerHTML = '';
});

async function flush() {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('主布局的页面出口', () => {
  it('背景跟随右侧助手和常驻导入对话，切换时复用原画布', async () => {
    variant.current.value = 'desktop';
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:any(.*)*', component: { render: () => h('main') } }],
    });
    await router.push('/books/1');
    const pinia = createPinia();
    const ui = useUiStore(pinia);
    const host = document.body.appendChild(document.createElement('div'));
    app = createApp(MainLayout);
    app.use(pinia).use(router).use(createAppI18n('zh-CN')).mount(host);
    await flush();
    const sky = host.querySelector<HTMLElement>('.test-sky')!;
    expect(sky.dataset.panel).toBe('false');
    ui.openRightPanel();
    await flush();
    expect(sky.dataset.panel).toBe('true');
    ui.closeRightPanel();
    await flush();
    expect(sky.dataset.panel).toBe('false');
    await router.push('/import');
    await flush();
    expect(host.querySelector('.test-sky')).toBe(sky);
    expect(sky.dataset.panel).toBe('true');
    variant.current.value = 'tablet';
    await router.push('/');
    await flush();
    ui.openRightPanel();
    await flush();
    expect(host.querySelector<HTMLElement>('.test-sky')!.dataset.panel).toBe('true');
    variant.current.value = 'desktop';
  });

  it('桌面、平板与手机共用一层星空，关闭与完全透明时不显示', async () => {
    variant.current.value = 'desktop';
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:any(.*)*', component: { render: () => h('main') } }],
    });
    await router.push('/');
    const host = document.body.appendChild(document.createElement('div'));
    const pinia = createPinia();
    app = createApp(MainLayout);
    app.use(pinia).use(router).use(createAppI18n('zh-CN')).mount(host);
    await flush();
    const sky = host.querySelector('.test-sky');
    expect(sky).not.toBeNull();
    await router.push('/books');
    await flush();
    expect(host.querySelector('.test-sky')).toBe(sky);
    variant.current.value = 'tablet';
    await flush();
    expect(host.querySelectorAll('.test-sky')).toHaveLength(1);
    expect(host.querySelector<HTMLElement>('.test-sky')?.dataset.tablet).toBe('true');
    const settings = useSettingsStore(pinia);
    settings.settings.readingBackground = { ...settings.readingBackground, enabled: false };
    await flush();
    expect(host.querySelector('.test-sky')).toBeNull();
    settings.settings.readingBackground = {
      ...settings.readingBackground,
      enabled: true,
      transparency: 100,
    };
    await flush();
    expect(host.querySelector('.test-sky')).toBeNull();
    settings.settings.readingBackground.transparency = 0;
    await flush();
    expect(host.querySelector('.test-sky')).not.toBeNull();
    variant.current.value = 'mobile';
    await flush();
    const mobileSky = host.querySelector<HTMLElement>('.test-sky');
    expect(mobileSky).not.toBeNull();
    expect(mobileSky?.dataset.mobile).toBe('true');
    settings.settings.readingBackground = { ...settings.readingBackground, enabled: false };
    await flush();
    expect(host.querySelector('.test-sky')).toBeNull();
    variant.current.value = 'desktop';
  });

  it('断点切换只移动页面 DOM，页面组件不重新挂载，状态保留', async () => {
    let mounts = 0;
    const Page = defineComponent({
      setup() {
        const count = ref(0);
        onMounted(() => mounts++);
        return () =>
          h('button', { class: 'page', onClick: () => count.value++ }, `点击 ${count.value}`);
      },
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: Page }],
    });
    await router.push('/');
    const host = document.createElement('div');
    document.body.appendChild(host);
    app = createApp(MainLayout);
    app.use(createPinia()).use(router).use(createAppI18n('zh-CN'));
    app.mount(host);
    await flush();

    expect(host.querySelector('#route-outlet-desktop .page')).not.toBeNull();
    host.querySelector<HTMLButtonElement>('.page')!.click();
    await flush();

    variant.current.value = 'mobile';
    await flush();
    expect(host.querySelector('.shell-desktop')).toBeNull();
    expect(host.querySelector('#route-outlet-mobile .page')?.textContent).toBe('点击 1');

    variant.current.value = 'tablet';
    await flush();
    expect(host.querySelector('#route-outlet-tablet .page')?.textContent).toBe('点击 1');
    expect(mounts).toBe(1);
    host.remove();
  });
});
