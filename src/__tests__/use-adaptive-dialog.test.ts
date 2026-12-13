import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, h, nextTick, ref } from 'vue';
import type { App, Slots } from 'vue';
import './setup';
import { useUiStore } from '../stores/ui';
import { useAdaptiveDialog } from '../composables/useAdaptiveDialog';
import AdaptiveDialog from '../components/layout/AdaptiveDialog.vue';

vi.mock('primevue/dialog', () => ({
  default: {
    name: 'PrimeDialogStub',
    props: ['visible', 'header', 'style', 'class'],
    setup(
      props: { visible?: boolean; header?: string; style?: Record<string, string>; class?: string },
      { slots }: { slots: Slots },
    ) {
      return () =>
        h(
          'div',
          {
            'data-testid': 'prime-dialog',
            'data-header': props.header,
            'data-style': JSON.stringify(props.style ?? {}),
            'data-class': props.class ?? '',
          },
          [slots.default?.(), slots.footer?.()],
        );
    },
  },
}));

vi.mock('src/components/layout/MobileBottomSheet.vue', () => ({
  default: {
    name: 'MobileBottomSheetStub',
    props: ['visible', 'title'],
    setup(props: { visible?: boolean; title?: string }, { slots }: { slots: Slots }) {
      return () =>
        h('div', { 'data-testid': 'mobile-sheet', 'data-title': props.title }, [
          slots.default?.(),
          slots.footer?.({ close: () => undefined }),
        ]);
    },
  },
}));

let app: App | undefined;

describe('useAdaptiveDialog', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = '';
  });

  it('在平板端未配置平板宽高与桌面高度时，应继承 desktopWidth（上限 92vw）并自适应内容高度（上限 92vh）', () => {
    const uiStore = useUiStore();
    uiStore.deviceType = 'tablet';

    const { dialogStyle, isTablet, isPhone } = useAdaptiveDialog({
      desktopWidth: '25rem',
    });

    expect(isTablet.value).toBe(true);
    expect(isPhone.value).toBe(false);
    expect(dialogStyle.value).toEqual({
      width: '25rem',
      maxWidth: '92vw',
      maxHeight: '92vh',
    });
    expect('height' in dialogStyle.value).toBe(false);
  });

  it('在平板端配置了 desktopHeight 但未配置 tabletHeight 时，应继承 desktopHeight 并受 92vh 上限保护', () => {
    const uiStore = useUiStore();
    uiStore.deviceType = 'tablet';

    const { dialogStyle } = useAdaptiveDialog({
      desktopWidth: '900px',
      desktopHeight: '90vh',
    });

    expect(dialogStyle.value).toEqual({
      width: '900px',
      maxWidth: '92vw',
      height: '90vh',
      maxHeight: '92vh',
    });
  });

  it('在平板端显式传入 tabletWidth / tabletHeight 时，应优先使用显式值并放宽上限至 96vw / 96vh', () => {
    const uiStore = useUiStore();
    uiStore.deviceType = 'tablet';

    const { dialogStyle } = useAdaptiveDialog({
      desktopWidth: '900px',
      desktopHeight: '90vh',
      tabletWidth: '94vw',
      tabletHeight: 'auto',
    });

    expect(dialogStyle.value).toEqual({
      width: '94vw',
      maxWidth: '96vw',
      height: 'auto',
      maxHeight: '96vh',
    });
  });

  it('在桌面端应使用 desktopWidth（上限 96vw），仅在传入 desktopHeight 时设置固定高度', () => {
    const uiStore = useUiStore();
    uiStore.deviceType = 'desktop';

    const compact = useAdaptiveDialog({ desktopWidth: '40rem' });
    expect(compact.dialogStyle.value).toEqual({
      width: '40rem',
      maxWidth: '96vw',
    });

    const tall = useAdaptiveDialog({ desktopWidth: '900px', desktopHeight: '90vh' });
    expect(tall.dialogStyle.value).toEqual({
      width: '900px',
      maxWidth: '96vw',
      height: '90vh',
    });
  });

  it('在手机端应返回全屏尺寸与全屏样式类名', () => {
    const uiStore = useUiStore();
    uiStore.deviceType = 'phone';

    const { dialogStyle, dialogClass, isPhone } = useAdaptiveDialog({ desktopWidth: '40rem' });

    expect(isPhone.value).toBe(true);
    expect(dialogClass.value).toBe('adaptive-dialog-fullscreen');
    expect(dialogStyle.value).toEqual({
      width: '100vw',
      maxWidth: '100vw',
      height: '100dvh',
      maxHeight: '100dvh',
    });
  });

  it('AdaptiveDialog 在平板端应自动继承 desktop-width 且不强撑 92vh，并响应 prop 与设备类型变更', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const uiStore = useUiStore();
    uiStore.deviceType = 'tablet';

    const desktopWidth = ref('30rem');
    const desktopHeight = ref<string | undefined>(undefined);

    app = createApp({
      setup: () => () =>
        h(AdaptiveDialog, {
          visible: true,
          header: '添加章节',
          desktopWidth: desktopWidth.value,
          ...(desktopHeight.value ? { desktopHeight: desktopHeight.value } : {}),
        }),
    });
    app.use(pinia).mount(document.body.appendChild(document.createElement('div')));
    await nextTick();

    const dialogEl = document.querySelector<HTMLElement>('[data-testid="prime-dialog"]');
    expect(dialogEl).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-sheet"]')).toBeNull();
    expect(JSON.parse(dialogEl!.dataset.style ?? '{}')).toEqual({
      width: '30rem',
      maxWidth: '92vw',
      maxHeight: '92vh',
    });

    desktopWidth.value = '42rem';
    desktopHeight.value = '85vh';
    await nextTick();
    expect(JSON.parse(dialogEl!.dataset.style ?? '{}')).toEqual({
      width: '42rem',
      maxWidth: '92vw',
      height: '85vh',
      maxHeight: '92vh',
    });

    uiStore.deviceType = 'phone';
    await nextTick();
    expect(document.querySelector('[data-testid="prime-dialog"]')).toBeNull();
    expect(document.querySelector('[data-testid="mobile-sheet"]')).not.toBeNull();
  });
});
