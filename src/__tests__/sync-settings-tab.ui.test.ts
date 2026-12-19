import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { getActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import SyncSettingsTab from '../components/settings/SyncSettingsTab.vue';
import { createAppI18n } from '../i18n/vue';
import { useCloudSyncStore } from '../stores/cloud-sync';
import { useSettingsStore } from '../stores/settings';

let app: App | undefined;

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function mountSyncSettingsTab() {
  const host = document.createElement('div');
  document.body.append(host);
  app = createApp({ render: () => h(SyncSettingsTab, { visible: true }) });
  app
    .use(getActivePinia()!)
    .use(createAppI18n('zh-CN'))
    .use(PrimeVue)
    .use(ConfirmationService)
    .use(ToastService)
    .mount(host);
  return host;
}

async function flushUi() {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

describe('SyncSettingsTab N 选 1 同步方式选择', () => {
  it('默认不启用时只展示同步方式选择器与已关闭说明，不同时堆叠 Cloud 与 Gist 面板', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    await settingsStore.loadSettings();
    cloudStore.isInitialized = true;

    const host = mountSyncSettingsTab();
    await flushUi();

    expect(host.querySelector('[data-sync-provider="none"]')?.getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(host.querySelector('[data-sync-provider="cloud"]')).not.toBeNull();
    expect(host.querySelector('[data-sync-provider="gist"]')).not.toBeNull();
    expect(host.textContent).toContain('当前未启用同步');
    expect(host.textContent).not.toContain('Gist 同步设置');
    expect(host.textContent).not.toContain('登录并解锁');
  });

  it('在 Tsukuyomi Cloud 与 GitHub Gist 之间单选切换时互斥展示对应配置且无多余开关或 API 地址', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    await settingsStore.loadSettings();
    cloudStore.isInitialized = true;

    const host = mountSyncSettingsTab();
    await flushUi();

    // 切换至 Tsukuyomi Cloud
    host.querySelector<HTMLButtonElement>('[data-sync-provider="cloud"]')?.click();
    await vi.waitFor(() => {
      expect(settingsStore.settings.syncProvider).toBe('cloud');
      expect(host.textContent).toContain('Tsukuyomi Cloud（端到端加密云同步）');
      expect(host.querySelector<HTMLButtonElement>('[data-sync-provider="gist"]')?.disabled).toBe(
        false,
      );
    });

    expect(settingsStore.gistSync.enabled).toBe(false);
    expect(host.textContent).not.toContain('后端服务地址');
    expect(host.textContent).not.toContain('Gist 同步设置');

    // 切换至 GitHub Gist
    host.querySelector<HTMLButtonElement>('[data-sync-provider="gist"]')?.click();
    await vi.waitFor(() => {
      expect(settingsStore.settings.syncProvider).toBe('gist');
      expect(host.textContent).toContain('Gist 同步设置');
      expect(host.querySelector<HTMLButtonElement>('[data-sync-provider="none"]')?.disabled).toBe(
        false,
      );
    });

    expect(settingsStore.gistSync.enabled).toBe(true);
    expect(host.textContent).not.toContain('Tsukuyomi Cloud（端到端加密云同步）');
    // 已通过顶部 N 选 1 启用，不再重复渲染「启用 Gist 同步」独立开关
    expect(host.querySelector('#gist-enabled')).toBeNull();

    // 切回不启用
    host.querySelector<HTMLButtonElement>('[data-sync-provider="none"]')?.click();
    await vi.waitFor(() => {
      expect(settingsStore.settings.syncProvider).toBe('none');
      expect(host.textContent).toContain('当前未启用同步');
    });

    expect(settingsStore.gistSync.enabled).toBe(false);
    expect(host.textContent).not.toContain('Gist 同步设置');
  });
});
