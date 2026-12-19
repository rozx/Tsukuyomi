import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, provide, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { getActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import SyncStatusBody from '../components/sync/SyncStatusBody.vue';
import { SyncPanelCloseKey } from '../components/sync/sync-panel-injection';
import { createAppI18n } from '../i18n/vue';
import { SyncType } from '../models/sync';
import { useCloudSyncStore } from '../stores/cloud-sync';
import { useSettingsStore } from '../stores/settings';

let app: App | undefined;

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function mountStatusBody(onClose = vi.fn()) {
  const host = document.createElement('div');
  document.body.append(host);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { render: () => null } },
      { path: '/settings', component: { render: () => null } },
    ],
  });
  await router.push('/');
  await router.isReady();

  app = createApp(
    defineComponent({
      setup() {
        provide(SyncPanelCloseKey, onClose);
        return () => h(SyncStatusBody);
      },
    }),
  );
  app
    .use(getActivePinia()!)
    .use(router)
    .use(createAppI18n('zh-CN'))
    .use(PrimeVue)
    .use(ConfirmationService)
    .use(ToastService)
    .mount(host);
  return { host, router, onClose };
}

describe('SyncStatusBody 多同步方式联动', () => {
  it('未启用同步时展示通用引导并可一键跳转到同步设置', async () => {
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    await settingsStore.setSyncProvider('none');

    const closeSpy = vi.fn();
    const { host, router } = await mountStatusBody(closeSpy);
    await nextTick();

    expect(host.textContent).toContain('同步未启用');
    const settingsBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('前往同步设置'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(router.currentRoute.value.fullPath).toBe('/settings?tab=sync');
    });
  });

  it('Tsukuyomi Cloud 模式下分别展示未登录、锁定（内联解锁）与已解锁（立即云同步且无 Gist 强制推送）', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    await settingsStore.loadSettings();
    await settingsStore.setSyncProvider('cloud');

    const { host } = await mountStatusBody();
    await nextTick();

    // 1. 未登录
    expect(host.textContent).toContain('Tsukuyomi Cloud');
    expect(host.textContent).toContain('前往登录');
    expect(host.textContent).not.toContain('强制推送本地数据到远程');

    // 2. 已登录但锁定
    cloudStore.account = {
      key: 'account',
      email: 'cloud@rozx.moe',
      userId: 'u-top',
      sessionId: 's-top',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 9,
      lastSyncTime: 1_700_000_000_000,
      syncInterval: 300_000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 2_000_000,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 600_000 },
        kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
        wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        keyVersion: 1,
      },
    };
    await nextTick();

    expect(host.textContent).toContain('cloud@rozx.moe');
    expect(host.textContent).toContain('解锁密文库');

    // 3. 已解锁
    cloudStore.setUnlockedForTesting(new Uint8Array(32).fill(3), 'tok-1');
    const syncNowSpy = vi.spyOn(cloudStore, 'syncNow').mockResolvedValue({
      latestSeq: 10,
      pulledCount: 1,
      invalidatedChapters: 0,
      pushedCount: 2,
    });
    await nextTick();

    expect(host.textContent).toContain('游标 #9');
    expect(host.textContent).not.toContain('强制推送本地数据到远程');
    expect(host.querySelector('[role="alert"]')).toBeNull();

    cloudStore.lastError = '云端同步版本冲突，请重试同步';
    await nextTick();
    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('云端同步版本冲突，请重试同步');

    cloudStore.lastError = null;
    await nextTick();
    expect(host.querySelector('[role="alert"]')).toBeNull();

    const syncBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即云同步'),
    );
    expect(syncBtn).toBeDefined();
    syncBtn!.click();
    await nextTick();

    expect(syncNowSpy).toHaveBeenCalledTimes(1);
  });

  it('GitHub Gist 模式下保留原有强制推送开关与同步入口', async () => {
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    await settingsStore.updateGistSync({
      enabled: true,
      syncType: SyncType.Gist,
      syncParams: { username: 'octocat', gistId: 'g-1' },
      secret: 'ghp_123',
    });
    await settingsStore.setSyncProvider('gist');

    const { host } = await mountStatusBody();
    await nextTick();

    expect(host.textContent).toContain('强制推送本地数据到远程');
    expect(host.textContent).toContain('同步');
    expect(host.textContent).not.toContain('立即云同步');
  });

  it('SyncNextTime 对未来计划时间显示具体时刻而非「刚刚」，对已到期时间不显示「分钟前」', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    await settingsStore.loadSettings();
    await settingsStore.setUiLocale('zh-CN');
    await settingsStore.setSyncProvider('cloud');

    vi.useFakeTimers();
    const baseNow = new Date(2026, 11, 19, 10, 0, 0).getTime();
    vi.setSystemTime(baseNow);

    try {
      cloudStore.account = {
        key: 'account',
        email: 'cloud@rozx.moe',
        userId: 'u-next',
        sessionId: 's-next',
        enabled: true,
        useCookie: false,
        lastSyncedSeq: 12,
        lastSyncTime: baseNow - 60_000,
        syncInterval: 300_000,
        planId: 'free',
        planName: 'Free',
        quotaBytes: 20_000_000,
        storageUsedBytes: 2_000_000,
        storageDriver: 'durable-object',
        storageWritePaused: false,
        vaultCrypto: {
          kdfAlg: 'pbkdf2-sha256',
          kdfParams: { iterations: 600_000 },
          kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
          wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
          keyVersion: 1,
        },
      };
      cloudStore.setUnlockedForTesting(new Uint8Array(32).fill(3), 'tok-next');

      const { host } = await mountStatusBody();
      await nextTick();

      // 未来 4 分钟后：应显示「4 分钟后」与计划时刻 10:04，不应把未来时间格式化成「刚刚」
      expect(host.textContent).toContain('4 分钟后');
      expect(host.textContent).toContain('10:04');
      expect(host.textContent).not.toContain('刚刚');

      // 若 nextSyncTime 已过期（例如上次同步 40 分钟前且未调度），应仅显示「即将同步」，绝不显示「35 分钟前」
      cloudStore.account = {
        ...cloudStore.account,
        lastSyncTime: baseNow - 40 * 60_000,
      };
      await nextTick();

      expect(host.textContent).toContain('40 分钟前');
      expect(host.textContent).toContain('即将同步');
      expect(host.textContent).not.toContain('35 分钟前');

      // 模拟标签页重新可见且时间前进：nowMs 应立即刷新而不必等 10s 轮询
      vi.setSystemTime(baseNow + 2 * 60_000);
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await nextTick();

      expect(host.textContent).toContain('42 分钟前');
    } finally {
      vi.useRealTimers();
    }
  });
});
