import { describe, expect, it, vi } from 'vitest';
import type { Memory } from 'src/models/memory';
import type { CoverHistoryItem, Novel, Paragraph } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import {
  CURRENT_CIPHER_VERSION,
  cloudSingletonKey,
  type CloudBatchOperation,
  type CloudSyncPolicy,
  type CloudVaultItemMeta,
  type CloudVaultItemRecord,
} from 'src/models/cloud-sync';
import {
  decryptVaultItem,
  encryptVaultItem,
  generateVaultKey,
} from 'src/services/cloud/cloud-crypto';
import type { CloudApiClient } from 'src/services/cloud/cloud-api-client';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';
import { CloudSyncEngine, type CloudLocalDataAdapter } from 'src/services/cloud/cloud-sync-engine';

function makeModel(overrides: Partial<AIModel> = {}): AIModel {
  return {
    id: 'm1',
    name: 'Claude',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    temperature: 0.7,
    maxInputTokens: 200_000,
    maxOutputTokens: 8192,
    apiKey: 'sk-ant-local-secret-123456',
    baseUrl: 'https://api.anthropic.com',
    customHeaders: {
      Authorization: 'Bearer gateway-header-keep-me',
      'X-Title': 'Tsukuyomi',
    },
    isDefault: {
      translation: { enabled: true, temperature: 0.7 },
      proofreading: { enabled: false, temperature: 0.5 },
      termsTranslation: { enabled: false, temperature: 0.3 },
      assistant: { enabled: true, temperature: 0.7 },
    },
    enabled: true,
    lastEdited: new Date('2026-12-10T00:00:00Z'),
    ...overrides,
  };
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    lastEdited: new Date('2026-12-10T00:00:00Z'),
    scraperConcurrencyLimit: 3,
    tavilyApiKey: 'tvly-local-secret-key',
    firecrawlApiKey: 'fc-local-secret-key',
    apiKeysUpdatedAt: {
      tavilyApiKey: 1700000000000,
      firecrawlApiKey: 1700000000000,
    },
    ...overrides,
  };
}

function createInMemoryCloudServer() {
  const store = new Map<string, CloudVaultItemRecord>();
  let seq = 0;

  const getChangesFn = vi.fn((since: number) => {
    const changes: CloudVaultItemMeta[] = Array.from(store.values())
      .filter((r) => r.seq > since)
      .sort((a, b) => a.seq - b.seq)
      .map(({ ciphertextBase64: _c, ...meta }) => meta);
    return Promise.resolve({
      latestSeq: seq,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes,
    });
  });

  const batchOpsFn = vi.fn(
    (
      ops: CloudBatchOperation[],
    ): Promise<
      | {
          status: 'conflict';
          latestSeq: number;
          conflict: { index: number; key: string; current: CloudVaultItemRecord | null };
        }
      | {
          status: 'ok';
          latestSeq: number;
          applied: CloudVaultItemMeta[];
          storageUsedBytes: number;
        }
    > => {
      const applied: CloudVaultItemMeta[] = [];
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        const existing = store.get(op.key);
        const curVer = existing?.version ?? 0;
        if (op.op === 'put' && curVer !== op.expectedVersion) {
          return Promise.resolve({
            status: 'conflict' as const,
            latestSeq: seq,
            conflict: { index: i, key: op.key, current: existing ?? null },
          });
        }
      }
      for (const op of ops) {
        const existing = store.get(op.key);
        const nextVersion = (existing?.version ?? 0) + 1;
        seq += 1;
        const [kind, ...rest] = op.key.split(':');
        const itemId = rest.join(':');
        if (op.op === 'put') {
          const rec: CloudVaultItemRecord = {
            key: op.key,
            kind: kind as CloudVaultItemRecord['kind'],
            bookId: null,
            itemId,
            version: nextVersion,
            seq,
            cipherVersion: op.cipherVersion,
            ciphertextSha256: `sha-${nextVersion}`,
            sizeBytes: op.ciphertextBase64.length,
            deleted: false,
            updatedAt: Date.now(),
            ciphertextBase64: op.ciphertextBase64,
          };
          store.set(op.key, rec);
          const { ciphertextBase64: _c, ...meta } = rec;
          applied.push(meta);
        }
      }
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: seq,
        applied,
        storageUsedBytes: 4096,
      });
    },
  );

  const api = {
    bootstrap: vi.fn(() => {
      // Intentionally return ai_models BEFORE settings (alphabetical SQL ORDER BY key ASC)
      const singletons = Array.from(store.values())
        .filter((r) => !r.deleted && r.kind === 'singleton')
        .sort((a, b) => a.key.localeCompare(b.key));
      const books = Array.from(store.values()).filter((r) => !r.deleted && r.kind === 'book');
      return Promise.resolve({
        latestSeq: seq,
        minRetainedSeq: 0,
        storageUsedBytes: 2048,
        singletons,
        books,
        bookTombstones: [],
      });
    }),
    getChanges: getChangesFn,
    getItem: vi.fn((key: string) => {
      const rec = store.get(key);
      if (!rec || rec.deleted) return Promise.resolve({ status: 'not_found' as const });
      return Promise.resolve({ status: 'ok' as const, item: rec, etag: `"v${rec.version}"` });
    }),
    batchOps: batchOpsFn,
  };

  return {
    api: api as unknown as CloudApiClient,
    store,
    getSeq: () => seq,
    getChangesFn,
    batchOpsFn,
  };
}

function createDeviceAdapter(initial: { settings: AppSettings; models: AIModel[] }) {
  let settings = initial.settings;
  let models = initial.models;
  const covers: CoverHistoryItem[] = [];
  const books: Novel[] = [];
  const chapters = new Map<string, Paragraph[]>();
  const memories = new Map<string, Memory[]>();

  const adapter: CloudLocalDataAdapter = {
    getSettings: () => settings,
    applySettings: vi.fn((next: AppSettings) => {
      settings = next;
      return Promise.resolve();
    }),
    getAIModels: () => models,
    applyAIModels: vi.fn((next: AIModel[]) => {
      models = next;
      return Promise.resolve();
    }),
    getCoverHistory: () => covers,
    applyCoverHistory: vi.fn(() => Promise.resolve()),
    getBooks: () => books,
    upsertBook: vi.fn(() => Promise.resolve()),
    deleteBook: vi.fn(() => Promise.resolve()),
    loadChapterContent: vi.fn((_b: string, c: string) => Promise.resolve(chapters.get(c))),
    saveChapterContent: vi.fn((_b: string, c: string, p: Paragraph[]) => {
      chapters.set(c, p);
      return Promise.resolve();
    }),
    deleteChapterContent: vi.fn((_b: string, c: string) => {
      chapters.delete(c);
      return Promise.resolve();
    }),
    getBookMemories: vi.fn((b: string) => Promise.resolve(memories.get(b) ?? [])),
    upsertMemory: vi.fn(() => Promise.resolve()),
    deleteMemory: vi.fn(() => Promise.resolve()),
  };

  return {
    adapter,
    getSettings: () => settings,
    setSettings: (next: AppSettings) => {
      settings = next;
    },
    getModels: () => models,
    setModels: (next: AIModel[]) => {
      models = next;
    },
  };
}

describe('CloudSyncEngine API key opt-out & remote purge', () => {
  it('strips AIModel.apiKey, tavilyApiKey, firecrawlApiKey and apiKeysUpdatedAt on push when syncApiKeys=false, keeps customHeaders intact, and avoids dirty loops', async () => {
    const userId = 'u-optout';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();
    const device = createDeviceAdapter({
      settings: makeSettings(),
      models: [makeModel()],
    });

    const policy: CloudSyncPolicy = { syncApiKeys: false, updatedAt: 2000 };
    const engine = new CloudSyncEngine({
      api: server.api,
      adapter: device.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policy,
    });

    const firstPush = await engine.pushLocalSnapshot();
    expect(firstPush.pushedCount).toBeGreaterThanOrEqual(2);

    const remoteModelsRec = server.store.get(cloudSingletonKey('ai_models'))!;
    const remoteModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      remoteModelsRec.key,
      CURRENT_CIPHER_VERSION,
      remoteModelsRec.ciphertextBase64!,
    );
    expect(remoteModels).toHaveLength(1);
    expect(remoteModels[0]!.apiKey).toBe('');
    // customHeaders MUST remain untouched per user preference
    expect(remoteModels[0]!.customHeaders).toEqual({
      Authorization: 'Bearer gateway-header-keep-me',
      'X-Title': 'Tsukuyomi',
    });

    const remoteSettingsRec = server.store.get(cloudSingletonKey('settings'))!;
    const remoteSettings = await decryptVaultItem<
      AppSettings & { __cloudSyncPolicy?: CloudSyncPolicy }
    >(
      vaultKey,
      userId,
      remoteSettingsRec.key,
      CURRENT_CIPHER_VERSION,
      remoteSettingsRec.ciphertextBase64!,
    );
    expect(remoteSettings.tavilyApiKey).toBeUndefined();
    expect(remoteSettings.firecrawlApiKey).toBeUndefined();
    expect(remoteSettings.apiKeysUpdatedAt).toBeUndefined();
    expect(remoteSettings.__cloudSyncPolicy).toEqual({ syncApiKeys: false, updatedAt: 2000 });

    // Local API keys remain untouched
    expect(device.getModels()[0]!.apiKey).toBe('sk-ant-local-secret-123456');
    expect(device.getSettings().tavilyApiKey).toBe('tvly-local-secret-key');

    // Rotating local API keys while opted out MUST NOT trigger a dirty push
    device.setModels([makeModel({ apiKey: 'sk-ant-rotated-locally' })]);
    device.setSettings(makeSettings({ tavilyApiKey: 'tvly-rotated-locally' }));
    const secondPush = await engine.pushLocalSnapshot();
    expect(secondPush.pushedCount).toBe(0);
  });

  it('preserves local API keys when pulling remote updates while syncApiKeys=false', async () => {
    const userId = 'u-pull-preserve';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    const remoteModelPayload = [
      makeModel({
        apiKey: '',
        temperature: 0.3,
        lastEdited: new Date('2026-12-18T00:00:00Z'),
      }),
      makeModel({
        id: 'm2',
        name: 'GPT',
        provider: 'openai',
        apiKey: 'sk-should-not-import',
        lastEdited: new Date('2026-12-18T00:00:00Z'),
      }),
    ];
    const {
      tavilyApiKey: _t,
      firecrawlApiKey: _f,
      apiKeysUpdatedAt: _a,
      ...remoteSettingsBase
    } = makeSettings({
      lastEdited: new Date('2026-12-18T00:00:00Z'),
      scraperConcurrencyLimit: 5,
    });
    const remoteSettingsPayload = {
      ...remoteSettingsBase,
      __cloudSyncPolicy: { syncApiKeys: false, updatedAt: 5000 },
    };

    const modelsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      remoteModelPayload,
    );
    const settingsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      remoteSettingsPayload,
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: cloudSingletonKey('ai_models'),
        ciphertextBase64: modelsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 0,
      },
      {
        op: 'put',
        key: cloudSingletonKey('settings'),
        ciphertextBase64: settingsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 0,
      },
    ]);

    const device = createDeviceAdapter({
      settings: makeSettings(),
      models: [makeModel({ apiKey: 'sk-my-precious-local-key' })],
    });
    let activePolicy: CloudSyncPolicy = { syncApiKeys: false, updatedAt: 5000 };

    const engine = new CloudSyncEngine({
      api: server.api,
      adapter: device.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => activePolicy,
      onSyncPolicyUpdated: (next) => {
        activePolicy = next;
      },
    });

    await engine.bootstrapFromCloud();

    const m1 = device.getModels().find((m) => m.id === 'm1')!;
    const m2 = device.getModels().find((m) => m.id === 'm2')!;
    expect(m1.temperature).toBe(0.3);
    expect(m1.apiKey).toBe('sk-my-precious-local-key');
    expect(m2.apiKey).toBe('');

    expect(device.getSettings().scraperConcurrencyLimit).toBe(5);
    expect(device.getSettings().tavilyApiKey).toBe('tvly-local-secret-key');
    expect(device.getSettings().firecrawlApiKey).toBe('fc-local-secret-key');
    expect(
      (device.getSettings() as AppSettings & { __cloudSyncPolicy?: unknown }).__cloudSyncPolicy,
    ).toBeUndefined();
  });

  it('purgeRemoteApiKeys overwrites remote singletons without keys and prevents Device B from re-uploading keys', async () => {
    const userId = 'u-multi-device';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    // Device A initially synced WITH API keys enabled
    const deviceA = createDeviceAdapter({
      settings: makeSettings(),
      models: [makeModel()],
    });
    let policyA: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineA = new CloudSyncEngine({
      api: server.api,
      adapter: deviceA.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyA,
      onSyncPolicyUpdated: (next) => {
        policyA = next;
      },
    });
    await engineA.pushLocalSnapshot();

    // Verify keys exist in cloud before purge
    const preModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(preModels[0]!.apiKey).toBe('sk-ant-local-secret-123456');

    // Device A purges remote API keys
    const purgeRes = await engineA.purgeRemoteApiKeys(9000);
    expect(purgeRes.purged).toBe(true);
    expect(policyA).toEqual({ syncApiKeys: false, updatedAt: 9000 });

    // Cloud singletons now contain zero API keys, while customHeaders & local keys survive
    const postModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(postModels[0]!.apiKey).toBe('');
    expect(postModels[0]!.customHeaders).toEqual({
      Authorization: 'Bearer gateway-header-keep-me',
      'X-Title': 'Tsukuyomi',
    });
    expect(deviceA.getModels()[0]!.apiKey).toBe('sk-ant-local-secret-123456');

    const postSettings = await decryptVaultItem<
      AppSettings & { __cloudSyncPolicy?: CloudSyncPolicy }
    >(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('settings'))!.ciphertextBase64!,
    );
    expect(postSettings.tavilyApiKey).toBeUndefined();
    expect(postSettings.firecrawlApiKey).toBeUndefined();
    expect(postSettings.__cloudSyncPolicy).toEqual({ syncApiKeys: false, updatedAt: 9000 });
    expect(deviceA.getSettings().tavilyApiKey).toBe('tvly-local-secret-key');

    // Device B (fresh device with syncApiKeys=true locally + its own local API keys) syncs bidirectionally
    // Even though bootstrap returns singleton:ai_models before singleton:settings alphabetically,
    // Device B MUST adopt syncApiKeys=false first, keep its own local keys, and NEVER re-upload them!
    await CloudVaultMetaService.clearSessionAndItems();
    const deviceB = createDeviceAdapter({
      settings: makeSettings({ tavilyApiKey: 'tvly-device-b', firecrawlApiKey: 'fc-device-b' }),
      models: [makeModel({ apiKey: 'sk-device-b-secret' })],
    });
    let policyB: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineB = new CloudSyncEngine({
      api: server.api,
      adapter: deviceB.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyB,
      onSyncPolicyUpdated: (next) => {
        policyB = next;
      },
    });
    await engineB.syncBidirectional(0);

    expect(policyB).toEqual({ syncApiKeys: false, updatedAt: 9000 });
    expect(deviceB.getModels()[0]!.apiKey).toBe('sk-device-b-secret');
    expect(deviceB.getSettings().tavilyApiKey).toBe('tvly-device-b');

    const cloudModelsAfterB = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(cloudModelsAfterB[0]!.apiKey).toBe('');
  });

  it('applies merged remote models and non-key settings locally during purgeRemoteApiKeys so subsequent syncs do not overwrite remote data', async () => {
    const userId = 'u-purge-apply-local';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    // Seed initial shared state via Device A
    const deviceA = createDeviceAdapter({
      settings: makeSettings({
        scraperConcurrencyLimit: 3,
        lastEdited: new Date('2026-12-10T00:00:00Z'),
      }),
      models: [makeModel({ id: 'm1', apiKey: 'sk-device-a-local' })],
    });
    let policyA: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineA = new CloudSyncEngine({
      api: server.api,
      adapter: deviceA.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyA,
      onSyncPolicyUpdated: (next) => {
        policyA = next;
      },
    });
    await engineA.pushLocalSnapshot();
    const seqBeforeB = server.getSeq();

    // Device B (another client) adds a new model m2 and updates scraperConcurrencyLimit=9 in cloud
    const remoteModelsFromB = [
      makeModel({ id: 'm1', apiKey: 'sk-device-a-local' }),
      makeModel({
        id: 'm2',
        name: 'Remote GPT',
        provider: 'openai',
        apiKey: 'sk-device-b-remote-secret',
        lastEdited: new Date('2026-12-18T00:00:00Z'),
      }),
    ];
    const remoteSettingsFromB = {
      ...makeSettings({
        scraperConcurrencyLimit: 9,
        lastEdited: new Date('2026-12-18T00:00:00Z'),
      }),
      __cloudSyncPolicy: { syncApiKeys: true, updatedAt: 0 },
    };
    const bModelsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      remoteModelsFromB,
    );
    const bSettingsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      remoteSettingsFromB,
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: cloudSingletonKey('ai_models'),
        ciphertextBase64: bModelsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: server.store.get(cloudSingletonKey('ai_models'))!.version,
      },
      {
        op: 'put',
        key: cloudSingletonKey('settings'),
        ciphertextBase64: bSettingsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: server.store.get(cloudSingletonKey('settings'))!.version,
      },
    ]);

    // Device A runs purgeRemoteApiKeys WITHOUT pulling B's updates first
    const purgeRes = await engineA.purgeRemoteApiKeys(12_000);
    expect(purgeRes.purged).toBe(true);

    // Local device A MUST now have m2 (with empty apiKey) and scraperConcurrencyLimit=9,
    // while keeping its own local API keys untouched
    expect(deviceA.getModels().map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(deviceA.getModels().find((m) => m.id === 'm1')?.apiKey).toBe('sk-device-a-local');
    expect(deviceA.getModels().find((m) => m.id === 'm2')?.apiKey).toBe('');
    expect(deviceA.getSettings().scraperConcurrencyLimit).toBe(9);
    expect(deviceA.getSettings().tavilyApiKey).toBe('tvly-local-secret-key');

    // Subsequent bidirectional sync MUST NOT treat local as dirty or delete remote m2 / revert settings
    const nextSync = await engineA.syncBidirectional(seqBeforeB);
    expect(nextSync.pushedCount).toBe(0);

    const finalCloudModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(finalCloudModels.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(finalCloudModels.every((m) => m.apiKey === '')).toBe(true);

    const finalCloudSettings = await decryptVaultItem<AppSettings>(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('settings'))!.ciphertextBase64!,
    );
    expect(finalCloudSettings.scraperConcurrencyLimit).toBe(9);
    expect(finalCloudSettings.tavilyApiKey).toBeUndefined();
  });

  it('refreshes remote syncApiKeys=false policy on ai_models 409 conflict so Device B never re-uploads its API key', async () => {
    const userId = 'u-conflict-policy-refresh';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    // Initial state: Device B synced at v1 with syncApiKeys=true
    const deviceB = createDeviceAdapter({
      settings: makeSettings(),
      models: [makeModel({ id: 'm1', temperature: 0.7, apiKey: 'sk-device-b-secret' })],
    });
    let policyB: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineB = new CloudSyncEngine({
      api: server.api,
      adapter: deviceB.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyB,
      onSyncPolicyUpdated: (next) => {
        policyB = next;
      },
    });
    await engineB.pushLocalSnapshot();

    // Device A concurrently purges remote API keys (bumping both settings & ai_models to v2)
    // Simulate directly on the shared server store without touching Device B's local meta/policy
    const purgedSettingsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      {
        lastEdited: new Date('2026-12-10T00:00:00Z'),
        scraperConcurrencyLimit: 3,
        __cloudSyncPolicy: { syncApiKeys: false, updatedAt: 15_000 },
      },
    );
    const purgedModelsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      [makeModel({ id: 'm1', temperature: 0.7, apiKey: '' })],
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: cloudSingletonKey('settings'),
        ciphertextBase64: purgedSettingsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 1,
      },
      {
        op: 'put',
        key: cloudSingletonKey('ai_models'),
        ciphertextBase64: purgedModelsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 1,
      },
    ]);

    // Device B only modifies m1 (settings untouched!) and pushes -> hits 409 conflict on ai_models
    deviceB.setModels([
      makeModel({
        id: 'm1',
        temperature: 0.9,
        apiKey: 'sk-device-b-secret',
        lastEdited: new Date('2026-12-19T00:00:00Z'),
      }),
    ]);

    const pushRes = await engineB.pushLocalSnapshot();
    expect(pushRes.pushedCount).toBe(1);
    expect(policyB).toEqual({ syncApiKeys: false, updatedAt: 15_000 });
    expect(deviceB.getModels()[0]!.temperature).toBe(0.9);
    expect(deviceB.getModels()[0]!.apiKey).toBe('sk-device-b-secret');

    // Remote ai_models MUST keep temperature=0.9 with apiKey stripped to ''
    const cloudModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(cloudModels[0]!.temperature).toBe(0.9);
    expect(cloudModels[0]!.apiKey).toBe('');
  });

  it('refreshes remote syncApiKeys=false policy when pullChanges fetches concurrently purged ai_models before settings change is seen', async () => {
    const userId = 'u-pull-race-policy-refresh';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    // Device B initially synced at seq=2 with syncApiKeys=true and a local API key
    const deviceB = createDeviceAdapter({
      settings: makeSettings(),
      models: [makeModel({ id: 'm1', temperature: 0.7, apiKey: 'sk-device-b-keep-me' })],
    });
    let policyB: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineB = new CloudSyncEngine({
      api: server.api,
      adapter: deviceB.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyB,
      onSyncPolicyUpdated: (next) => {
        policyB = next;
      },
    });
    await engineB.pushLocalSnapshot();
    const cursorBeforeRace = server.getSeq();

    // Step 1: Another edit bumps ai_models to v2 on server (delta changes will list ONLY ai_models)
    const remoteEditedAt = new Date('2026-12-18T00:00:00Z');
    const v2ModelsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      [
        makeModel({
          id: 'm1',
          temperature: 0.4,
          apiKey: 'sk-device-b-keep-me',
          lastEdited: remoteEditedAt,
        }),
      ],
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: cloudSingletonKey('ai_models'),
        ciphertextBase64: v2ModelsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 1,
      },
    ]);

    // Step 2: Intercept getChanges so right AFTER Device B receives the delta containing ONLY ai_models,
    // Device A completes purgeRemoteApiKeys (overwriting settings with syncApiKeys=false AND ai_models with apiKey='')
    const origImpl = server.getChangesFn.getMockImplementation()!;
    server.getChangesFn.mockImplementationOnce(async (since: number) => {
      const res = await origImpl(since);
      const purgedSettingsCipher = await encryptVaultItem(
        vaultKey,
        userId,
        cloudSingletonKey('settings'),
        CURRENT_CIPHER_VERSION,
        {
          lastEdited: new Date('2026-12-10T00:00:00Z'),
          scraperConcurrencyLimit: 3,
          __cloudSyncPolicy: { syncApiKeys: false, updatedAt: 20_000 },
        },
      );
      const purgedModelsCipher = await encryptVaultItem(
        vaultKey,
        userId,
        cloudSingletonKey('ai_models'),
        CURRENT_CIPHER_VERSION,
        [makeModel({ id: 'm1', temperature: 0.4, apiKey: '', lastEdited: remoteEditedAt })],
      );
      await server.api.batchOps([
        {
          op: 'put',
          key: cloudSingletonKey('settings'),
          ciphertextBase64: purgedSettingsCipher,
          cipherVersion: CURRENT_CIPHER_VERSION,
          expectedVersion: server.store.get(cloudSingletonKey('settings'))!.version,
        },
        {
          op: 'put',
          key: cloudSingletonKey('ai_models'),
          ciphertextBase64: purgedModelsCipher,
          cipherVersion: CURRENT_CIPHER_VERSION,
          expectedVersion: server.store.get(cloudSingletonKey('ai_models'))!.version,
        },
      ]);
      return res;
    });

    // Device B pulls changes -> sees ai_models with empty apiKey -> MUST refresh settings policy before applying!
    await engineB.pullChanges(cursorBeforeRace);

    expect(policyB).toEqual({ syncApiKeys: false, updatedAt: 20_000 });
    expect(deviceB.getModels()[0]!.temperature).toBe(0.4);
    expect(deviceB.getModels()[0]!.apiKey).toBe('sk-device-b-keep-me');
  });

  it('re-sanitizes same-batch ai_models when settings conflict adopts syncApiKeys=false and remote has no ai_models yet', async () => {
    const userId = 'u-same-batch-resanitize';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    // Both devices start synced with settings v1 and ZERO models (no singleton:ai_models on server)
    const deviceB = createDeviceAdapter({
      settings: makeSettings({
        scraperConcurrencyLimit: 3,
        lastEdited: new Date('2026-12-10T00:00:00Z'),
      }),
      models: [],
    });
    let policyB: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineB = new CloudSyncEngine({
      api: server.api,
      adapter: deviceB.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyB,
      onSyncPolicyUpdated: (next) => {
        policyB = next;
      },
    });
    await engineB.pushLocalSnapshot();
    expect(server.store.get(cloudSingletonKey('ai_models'))?.version).toBe(1);

    // Device A disables API key sync and updates ONLY singleton:settings to v2 (empty ai_models stays at v1)
    const optOutSettingsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      {
        lastEdited: new Date('2026-12-15T00:00:00Z'),
        scraperConcurrencyLimit: 3,
        __cloudSyncPolicy: { syncApiKeys: false, updatedAt: 30_000 },
      },
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: cloudSingletonKey('settings'),
        ciphertextBase64: optOutSettingsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 1,
      },
    ]);

    // Device B edits settings AND adds a brand-new model m-new with an API key, then pushes both in ONE batch.
    // settings hits 409 (expectedVersion=1 vs remote v2), adopts syncApiKeys=false, while ai_models has expectedVersion=0 (no conflict!).
    deviceB.setSettings(
      makeSettings({
        scraperConcurrencyLimit: 6,
        tavilyApiKey: 'tvly-b-secret',
        lastEdited: new Date('2026-12-19T00:00:00Z'),
      }),
    );
    deviceB.setModels([
      makeModel({
        id: 'm-new',
        apiKey: 'sk-b-brand-new-secret',
        lastEdited: new Date('2026-12-19T00:00:00Z'),
      }),
    ]);

    const pushRes = await engineB.pushLocalSnapshot();
    expect(pushRes.pushedCount).toBe(2);
    expect(policyB).toEqual({ syncApiKeys: false, updatedAt: 30_000 });

    // Local device B keeps its API keys
    expect(deviceB.getModels()[0]!.apiKey).toBe('sk-b-brand-new-secret');
    expect(deviceB.getSettings().tavilyApiKey).toBe('tvly-b-secret');

    // Cloud ai_models MUST have been re-sanitized to apiKey: '' before the batch retry succeeded!
    const cloudModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(cloudModels).toHaveLength(1);
    expect(cloudModels[0]!.id).toBe('m-new');
    expect(cloudModels[0]!.apiKey).toBe('');

    const cloudSettings = await decryptVaultItem<
      AppSettings & { __cloudSyncPolicy?: CloudSyncPolicy }
    >(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('settings'))!.ciphertextBase64!,
    );
    expect(cloudSettings.scraperConcurrencyLimit).toBe(6);
    expect(cloudSettings.tavilyApiKey).toBeUndefined();
    expect(cloudSettings.__cloudSyncPolicy).toEqual({ syncApiKeys: false, updatedAt: 30_000 });
  });

  it('guards keyed ai_models-only push with atomic settings precondition so remote opt-out prevents API key leak', async () => {
    const userId = 'u-models-only-optout';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    // Both devices start synced with settings v1 and empty ai_models v1
    const deviceB = createDeviceAdapter({
      settings: makeSettings({
        scraperConcurrencyLimit: 3,
        lastEdited: new Date('2026-12-10T00:00:00Z'),
      }),
      models: [],
    });
    let policyB: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineB = new CloudSyncEngine({
      api: server.api,
      adapter: deviceB.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyB,
      onSyncPolicyUpdated: (next) => {
        policyB = next;
      },
    });
    await engineB.pushLocalSnapshot();

    // Device A opts out of API key sync -> updates ONLY singleton:settings to v2 (empty ai_models stays v1)
    const optOutSettingsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudSingletonKey('settings'),
      CURRENT_CIPHER_VERSION,
      {
        lastEdited: new Date('2026-12-15T00:00:00Z'),
        scraperConcurrencyLimit: 3,
        __cloudSyncPolicy: { syncApiKeys: false, updatedAt: 40_000 },
      },
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: cloudSingletonKey('settings'),
        ciphertextBase64: optOutSettingsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 1,
      },
    ]);

    // Device B does NOT modify settings; B ONLY adds a model with an API key and pushes!
    deviceB.setModels([
      makeModel({
        id: 'm-only-model',
        apiKey: 'sk-must-not-upload-to-opted-out-cloud',
        lastEdited: new Date('2026-12-19T00:00:00Z'),
      }),
    ]);

    await engineB.pushLocalSnapshot();
    expect(policyB).toEqual({ syncApiKeys: false, updatedAt: 40_000 });
    expect(deviceB.getModels()[0]!.apiKey).toBe('sk-must-not-upload-to-opted-out-cloud');

    // Cloud ai_models MUST have apiKey stripped (atomic settings precondition caught v2 opt-out!)
    const cloudModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(cloudModels).toHaveLength(1);
    expect(cloudModels[0]!.id).toBe('m-only-model');
    expect(cloudModels[0]!.apiKey).toBe('');
  });

  it('merges in-flight local model additions, deletions, and edits during purgeRemoteApiKeys and keeps them dirty', async () => {
    const userId = 'u-purge-inflight';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    const m1 = makeModel({
      id: 'm1',
      temperature: 0.5,
      apiKey: 'sk-m1-local',
      lastEdited: new Date('2026-12-10T00:00:00Z'),
    });
    const m2 = makeModel({
      id: 'm2',
      temperature: 0.7,
      apiKey: 'sk-m2-local',
      lastEdited: new Date('2026-12-10T00:00:00Z'),
    });

    const device = createDeviceAdapter({
      settings: makeSettings({ lastEdited: new Date('2026-12-10T00:00:00Z') }),
      models: [m1, m2],
    });
    let policy: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engine = new CloudSyncEngine({
      api: server.api,
      adapter: device.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policy,
      onSyncPolicyUpdated: (next) => {
        policy = next;
      },
    });
    await engine.pushLocalSnapshot();

    // While purgeRemoteApiKeys's batchOps is in flight, user edits m1, deletes m2, and adds m3 locally
    const origImpl = server.batchOpsFn.getMockImplementation()!;
    server.batchOpsFn.mockImplementationOnce(async (ops) => {
      device.setModels([
        makeModel({
          id: 'm1',
          temperature: 0.95,
          apiKey: 'sk-m1-local',
          lastEdited: new Date('2026-12-19T10:00:00Z'),
        }),
        makeModel({
          id: 'm3',
          temperature: 0.3,
          apiKey: 'sk-m3-new',
          lastEdited: new Date('2026-12-19T10:00:00Z'),
        }),
      ]);
      return origImpl(ops);
    });

    await engine.purgeRemoteApiKeys();

    // In-flight local edits MUST survive: m3 kept, m2 stays deleted, m1 temperature=0.95 & apiKey intact
    const localAfterPurge = device.getModels();
    expect(localAfterPurge.map((m) => m.id)).toEqual(['m1', 'm3']);
    expect(localAfterPurge.find((m) => m.id === 'm1')?.temperature).toBe(0.95);
    expect(localAfterPurge.find((m) => m.id === 'm1')?.apiKey).toBe('sk-m1-local');
    expect(localAfterPurge.find((m) => m.id === 'm3')?.apiKey).toBe('sk-m3-new');

    // Meta MUST stay dirty so next push uploads the in-flight changes (without API keys)
    const modelsMeta = await CloudVaultMetaService.getItem(cloudSingletonKey('ai_models'));
    expect(modelsMeta?.dirty).toBe(true);

    await engine.pushLocalSnapshot();
    const cloudModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      cloudSingletonKey('ai_models'),
      CURRENT_CIPHER_VERSION,
      server.store.get(cloudSingletonKey('ai_models'))!.ciphertextBase64!,
    );
    expect(cloudModels.map((m) => m.id)).toEqual(['m1', 'm3']);
    expect(cloudModels.find((m) => m.id === 'm1')?.temperature).toBe(0.95);
    expect(cloudModels.every((m) => m.apiKey === '')).toBe(true);
  });

  it('retains normal dirty settings as policy guard after matched 409 while same batch still has keyed ai_models pending', async () => {
    const userId = 'u-normal-settings-guard-race';
    const vaultKey = generateVaultKey();
    const server = createInMemoryCloudServer();

    const settingsKey = cloudSingletonKey('settings');
    const modelsKey = cloudSingletonKey('ai_models');

    // Remote initially has settings v1 (no remote ai_models yet)
    const v1Settings = makeSettings({
      lastEdited: new Date('2026-12-10T00:00:00Z'),
      scraperConcurrencyLimit: 3,
    });
    const v1SettingsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      settingsKey,
      CURRENT_CIPHER_VERSION,
      v1Settings,
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: settingsKey,
        ciphertextBase64: v1SettingsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 0,
      },
    ]);

    // Device B bootstrapped v1 settings (no models yet)
    const deviceB = createDeviceAdapter({
      settings: { ...v1Settings },
      models: [],
    });
    let policyB: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };
    const engineB = new CloudSyncEngine({
      api: server.api,
      adapter: deviceB.adapter,
      userId,
      vaultKey,
      getSyncPolicy: () => policyB,
      onSyncPolicyUpdated: (next) => {
        policyB = next;
      },
    });
    await engineB.bootstrapFromCloud();

    // Another device updates settings to v2 (newer, syncApiKeys still enabled, still NO remote ai_models)
    const v2Settings = makeSettings({
      lastEdited: new Date('2026-12-15T00:00:00Z'),
      scraperConcurrencyLimit: 5,
    });
    const v2SettingsCipher = await encryptVaultItem(
      vaultKey,
      userId,
      settingsKey,
      CURRENT_CIPHER_VERSION,
      v2Settings,
    );
    await server.api.batchOps([
      {
        op: 'put',
        key: settingsKey,
        ciphertextBase64: v2SettingsCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: 1,
      },
    ]);

    // Device B edits settings locally (older timestamp than v2 so merge yields matchesRemote=true!)
    // AND adds a keyed AI model in the same push batch (so settings is a NORMAL dirty put, not policyGuardOnly)
    deviceB.setSettings(
      makeSettings({
        lastEdited: new Date('2026-12-12T00:00:00Z'),
        scraperConcurrencyLimit: 4,
      }),
    );
    deviceB.setModels([
      makeModel({
        id: 'm-secret',
        apiKey: 'sk-must-not-leak-on-retry',
        lastEdited: new Date('2026-12-16T00:00:00Z'),
      }),
    ]);

    // Between attempt 1 (409 on settings v1->v2) and attempt 2 (retry), another device disables syncApiKeys -> settings v3 (still NO remote ai_models!)
    const origImpl = server.batchOpsFn.getMockImplementation()!;
    let pushCall = 0;
    const v3OptOutCipher = await encryptVaultItem(
      vaultKey,
      userId,
      settingsKey,
      CURRENT_CIPHER_VERSION,
      {
        lastEdited: new Date('2026-12-15T00:00:00Z'),
        scraperConcurrencyLimit: 5,
        __cloudSyncPolicy: { syncApiKeys: false, updatedAt: 50_000 },
      },
    );
    server.batchOpsFn.mockImplementation(async (ops) => {
      pushCall += 1;
      if (pushCall === 2) {
        // Advance remote settings from v2 -> v3 with syncApiKeys=false right before retry lands
        await origImpl([
          {
            op: 'put',
            key: settingsKey,
            ciphertextBase64: v3OptOutCipher,
            cipherVersion: CURRENT_CIPHER_VERSION,
            expectedVersion: 2,
          },
        ]);
      }
      return origImpl(ops);
    });

    await engineB.pushLocalSnapshot();

    // Retry MUST have kept settings guard, caught v3 opt-out, adopted syncApiKeys=false, and stripped apiKey!
    expect(policyB).toEqual({ syncApiKeys: false, updatedAt: 50_000 });
    expect(deviceB.getModels()[0]!.apiKey).toBe('sk-must-not-leak-on-retry');

    const cloudModels = await decryptVaultItem<AIModel[]>(
      vaultKey,
      userId,
      modelsKey,
      CURRENT_CIPHER_VERSION,
      server.store.get(modelsKey)!.ciphertextBase64!,
    );
    expect(cloudModels).toHaveLength(1);
    expect(cloudModels[0]!.id).toBe('m-secret');
    expect(cloudModels[0]!.apiKey).toBe('');
  });
});
