import './setup';
import { createAppI18n } from '../i18n/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { getActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import CloudIncompleteConfirmDialog from 'src/components/dialogs/CloudIncompleteConfirmDialog.vue';
import {
  confirmIncompleteLocalFallback,
  confirmProviderSwitchWithIncomplete,
  useCloudIncompletePromptState,
} from 'src/composables/useCloudIncompletePrompt';
import { CloudIncompleteDataError, type CloudIncompleteSummary } from 'src/models/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';

let app: App | undefined;

async function flushUi() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function mountDialog() {
  const host = document.createElement('div');
  document.body.append(host);
  app = createApp({
    setup: () => () => h(CloudIncompleteConfirmDialog),
  });
  app.use(getActivePinia()!);
  app.use(PrimeVue);
  app.use(createAppI18n('zh-CN'));
  app.mount(host);
}

const SAMPLE_SUMMARY: CloudIncompleteSummary = {
  bookCount: 2,
  chapterCount: 5,
  memoryBookCount: 1,
  bookTitles: ['书籍甲', '书籍乙'],
  bookIds: ['b1', 'b2'],
};

beforeEach(async () => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  await useSettingsStore().loadSettings();
  await useSettingsStore().setUiLocale('zh-CN');
  useCloudIncompletePromptState().cancelPrompt();
});

afterEach(() => {
  useCloudIncompletePromptState().cancelPrompt();
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('CloudIncompleteConfirmDialog', () => {
  it('fallback 模式：展示缺漏摘要，勾选清除残留标记后点击继续返回 { proceed: true, clearMarkers: true }', async () => {
    mountDialog();
    const error = new CloudIncompleteDataError('cloud_disabled', SAMPLE_SUMMARY, '未登录');
    const decisionPromise = confirmIncompleteLocalFallback(error, 'export');
    await flushUi();

    expect(document.body.textContent).toContain('书籍甲');
    expect(document.body.textContent).toContain('5 章未缓存正文');

    const checkbox = document.querySelector<HTMLInputElement>('#cloud-incomplete-clear-markers');
    expect(checkbox).not.toBeNull();
    checkbox!.click();
    await flushUi();

    const proceedBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="cloud-incomplete-proceed-btn"]',
    );
    expect(proceedBtn).not.toBeNull();
    proceedBtn!.click();

    await expect(decisionPromise).resolves.toEqual({ proceed: true, clearMarkers: true });
  });

  it('switch 模式：批量拉齐展示进度并在完成后返回 hydrated', async () => {
    mountDialog();
    let finishHydrate!: () => void;
    const hydratePromise = new Promise<void>((resolve) => {
      finishHydrate = resolve;
    });
    const hydrateSpy = vi.fn(async (onProgress) => {
      onProgress({ phase: 'chapters', bookTitle: '书籍甲', completed: 2, total: 5 });
      await hydratePromise;
    });

    const decisionPromise = confirmProviderSwitchWithIncomplete(SAMPLE_SUMMARY, hydrateSpy);
    await flushUi();

    const hydrateBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="cloud-switch-hydrate-btn"]',
    );
    expect(hydrateBtn).not.toBeNull();
    hydrateBtn!.click();
    await flushUi();

    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    const progressRegion = document.querySelector(
      '[data-testid="cloud-switch-hydration-progress"]',
    );
    expect(progressRegion?.textContent).toContain('书籍甲');
    expect(progressRegion?.textContent).toContain('2/5');

    finishHydrate();
    await expect(decisionPromise).resolves.toBe('hydrated');
  });

  it('switch 模式：批量拉齐失败时保留弹窗展示错误，允许用户改选直接切换', async () => {
    mountDialog();
    const hydrateSpy = vi.fn().mockRejectedValueOnce(new Error('network down'));

    const decisionPromise = confirmProviderSwitchWithIncomplete(SAMPLE_SUMMARY, hydrateSpy);
    await flushUi();

    document.querySelector<HTMLButtonElement>('[data-testid="cloud-switch-hydrate-btn"]')!.click();
    await flushUi();

    const alertEl = document.querySelector('[role="alert"]');
    expect(alertEl).not.toBeNull();

    const directBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="cloud-switch-direct-btn"]',
    );
    expect(directBtn?.disabled).toBe(false);
    directBtn!.click();

    await expect(decisionPromise).resolves.toBe('switch-direct');
  });
});
