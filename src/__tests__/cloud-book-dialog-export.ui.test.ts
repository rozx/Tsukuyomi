import { createI18n } from 'vue-i18n';
import messages from '../i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, defineComponent, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import type { Novel } from 'src/models/novel';
import BookDialog from 'src/components/dialogs/BookDialog.vue';
import CloudIncompleteConfirmDialog from 'src/components/dialogs/CloudIncompleteConfirmDialog.vue';
import { useCloudIncompletePromptState } from 'src/composables/useCloudIncompletePrompt';
import { SettingsService } from 'src/services/settings-service';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';
import { encryptVaultItem, generateVaultKey } from 'src/services/cloud/cloud-crypto';
import {
  cloudBookKey,
  cloudChapterKey,
  cloudMemoryKey,
  cloudMetaItemStoreKey,
} from 'src/models/cloud-sync';

const toastAdd = vi.fn();
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: toastAdd }),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub);

const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages });
const t = (key: string) => i18n.global.t(key);

let app: App | undefined;

afterEach(() => {
  useCloudIncompletePromptState().cancelPrompt();
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  toastAdd.mockClear();
  vi.restoreAllMocks();
});

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function urlFromInput(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function mountEditDialog(book: Novel) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:p(.*)*', component: { render: () => null } }],
  });
  await router.push('/books');
  app = createApp(
    defineComponent({
      setup: () => () =>
        h('div', [
          h(BookDialog, { visible: true, mode: 'edit', book }),
          h(CloudIncompleteConfirmDialog),
        ]),
    }),
  );
  app.use(router).use(i18n).use(PrimeVue);
  const host = document.createElement('div');
  document.body.appendChild(host);
  app.mount(host);
  await settle();
}

function clickExportButton() {
  const label = t('bookDialogUi.exportJson');
  const button = [...document.body.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').trim() === label,
  );
  if (!button) throw new Error(`找不到按钮「${label}」`);
  button.click();
}

describe('BookDialog 单书 JSON 导出与云端数据补齐', () => {
  it('云密文库锁定时弹出确认弹窗（取消不导出、确认仅导出本机），解锁后先补齐未缓存章节正文与历史记忆再导出', async () => {
    const cloudStore = useCloudSyncStore();
    const dek = generateVaultKey();
    const userId = 'u-book-dialog-export';
    const bookId = 'b-dialog-export';
    const chId = 'c-dialog-export';
    const memId = 'm-dialog-export';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);
    const memKey = cloudMemoryKey(bookId, memId);

    cloudStore.account = {
      key: 'account',
      email: 'dialog-export@example.com',
      userId,
      sessionId: 'sess-dialog-export',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-dialog-export',
      lastSyncedSeq: 2,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 50_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    await CloudVaultMetaService.saveAccount(cloudStore.account);

    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(bookKey),
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        bookVolumeIds: ['v1'],
        bookChapterIds: [chId],
        remoteNeedsFetch: false,
        memoriesHydrated: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const book: Novel = {
      id: bookId,
      title: '单书导出测试',
      author: '作者',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            { id: chId, title: '第一章', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };

    const downloaded: Array<{ novel: Novel; memories?: Array<{ id: string }> }> = [];
    const downloadSpy = vi
      .spyOn(SettingsService, 'downloadJson')
      .mockImplementation((payload: unknown) => {
        downloaded.push(payload as { novel: Novel; memories?: Array<{ id: string }> });
      });

    await mountEditDialog(book);

    // 1. 密文库锁定时弹出未完整确认弹窗：用户点击取消则中止导出，不生成残缺文件
    const promptState = useCloudIncompletePromptState();
    cloudStore.lockVault();
    clickExportButton();
    await vi.waitFor(() => {
      expect(promptState.activePrompt.value?.mode).toBe('fallback');
      expect(
        document.querySelector<HTMLButtonElement>('[data-testid="cloud-incomplete-cancel-btn"]'),
      ).not.toBeNull();
    });
    document
      .querySelector<HTMLButtonElement>('[data-testid="cloud-incomplete-cancel-btn"]')!
      .click();
    await vi.waitFor(() => {
      expect(promptState.activePrompt.value).toBeNull();
    });
    expect(downloadSpy).not.toHaveBeenCalled();

    // 1b. 用户在弹窗确认"仅使用本机已有数据"时允许降级导出
    clickExportButton();
    await vi.waitFor(() => {
      expect(promptState.activePrompt.value?.mode).toBe('fallback');
      expect(
        document.querySelector<HTMLButtonElement>('[data-testid="cloud-incomplete-proceed-btn"]'),
      ).not.toBeNull();
    });
    document
      .querySelector<HTMLButtonElement>('[data-testid="cloud-incomplete-proceed-btn"]')!
      .click();
    await vi.waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });
    downloadSpy.mockClear();
    downloaded.length = 0;

    // 2. 解锁后先补齐云端章节正文与历史记忆，再导出完整单书 JSON
    toastAdd.mockClear();
    cloudStore.setUnlockedForTesting(dek, 'acc-dialog-export');

    const chCipher = await encryptVaultItem(dek, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [
        {
          id: 'p-cloud-dialog',
          text: '云端未缓存单书正文',
          selectedTranslationId: 't1',
          translations: [{ id: 't1', translation: '云端未缓存单书译文', aiModelId: 'm1' }],
        },
      ],
    });
    const memCipher = await encryptVaultItem(dek, userId, memKey, 1, {
      id: memId,
      bookId,
      summary: '单书云端记忆',
      content: '单书历史记忆内容',
      createdAt: 1000,
      lastAccessedAt: 1000,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(chKey))) {
        return Promise.resolve(
          jsonResp({
            item: {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 1,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: chCipher,
              ciphertextSha256: 'sha-dialog-ch',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 1000,
            },
          }),
        );
      }
      if (url.includes(`/v1/vault/books/${encodeURIComponent(bookId)}/memories`)) {
        return Promise.resolve(
          jsonResp({
            memories: [
              {
                key: memKey,
                kind: 'memory',
                bookId,
                itemId: memId,
                version: 1,
                seq: 3,
                cipherVersion: 1,
                ciphertextBase64: memCipher,
                ciphertextSha256: 'sha-dialog-mem',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    clickExportButton();
    await vi.waitFor(() => {
      const errorToast = toastAdd.mock.calls.find(
        (call) => (call[0] as { severity?: string })?.severity === 'error',
      );
      if (errorToast) {
        throw new Error(`Unexpected export error toast: ${JSON.stringify(errorToast[0])}`);
      }
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });
    const payload = downloaded[0];
    expect(payload?.novel.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text).toBe(
      '云端未缓存单书正文',
    );
    expect(payload?.memories?.map((m) => m.id)).toContain(memId);
  });
});
