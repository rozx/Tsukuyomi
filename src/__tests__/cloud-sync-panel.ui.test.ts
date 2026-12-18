import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { getActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import CloudSyncPanel from '../components/settings/CloudSyncPanel.vue';
import { useCloudSyncStore } from '../stores/cloud-sync';
import { createAppI18n } from '../i18n/vue';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function mountPanel() {
  const host = document.createElement('div');
  document.body.append(host);
  app = createApp({ render: () => h(CloudSyncPanel) });
  app
    .use(getActivePinia()!)
    .use(createAppI18n('zh-CN'))
    .use(PrimeVue)
    .use(ConfirmationService)
    .use(ToastService)
    .mount(host);
  return host;
}

describe('CloudSyncPanel', () => {
  it('renders login/register/recovery mode switcher when logged out', async () => {
    const host = mountPanel();
    await nextTick();
    expect(host.textContent).toContain('Tsukuyomi Cloud');
    expect(host.textContent).toContain('登录');
    expect(host.textContent).toContain('注册');
    expect(host.textContent).toContain('恢复密钥');
  });

  it('renders local unlock prompt when logged in but locked, and shows breaker warning when unlocked & tripped', async () => {
    const store = useCloudSyncStore();
    store.account = {
      key: 'account',
      apiEndpoint: 'https://api.tsukuyomi.rozx.moe',
      email: 'reader@rozx.moe',
      userId: 'u-1',
      sessionId: 's-1',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt',
      lastSyncedSeq: 7,
      lastSyncTime: 1700000000000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 4_000_000,
      storageDriver: 'durable-object',
      storageWritePaused: true,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 600_000 },
        kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
        wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        keyVersion: 1,
      },
    };
    store.isInitialized = true;

    const host = mountPanel();
    await nextTick();
    // Locked state prompts for master password unlock
    expect(host.textContent).toContain('reader@rozx.moe');
    expect(host.textContent).toContain('解锁密文库');

    // Simulate unlocked state
    store.setUnlockedForTesting(new Uint8Array(32).fill(1), 'acc-tok');
    await nextTick();
    expect(host.textContent).toContain('立即云同步');
    expect(host.textContent).toContain('只读保护');
  });
});
