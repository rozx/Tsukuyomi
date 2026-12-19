import {
  createDefaultGistSyncConfig,
  mergeGistSyncConfig,
  patchGistSyncConfig,
} from 'src/services/sync-config-persistence';
import { defineStore, acceptHMRUpdate } from 'pinia';
import { toRaw } from 'vue';
import { cloneDeep } from 'lodash';
import { v4 } from 'uuid';
import type {
  AgentMcpSettings,
  AppSettings,
  ImportResult,
  MemoryInjectionSettings,
  ReadingBackgroundSettings,
  ProxySiteMappingEntry,
} from 'src/models/settings';
import type { SyncConfig, SyncProvider } from 'src/models/sync';
import type { DesktopMcpStartConfig } from 'src/models/desktop-mcp';
import { SyncType, isSyncProvider } from 'src/models/sync';
import {
  DEFAULT_AGENT_MCP_SETTINGS,
  GENERAL_SETTINGS_TAB,
  isDeskPetEnabled,
  normalizeReadingBackground,
} from 'src/models/settings';
import {
  TASK_QUEUE_MAX_CONCURRENT_DEFAULT,
  pickTaskQueueMaxConcurrent,
} from 'src/models/task-queue';
import { generateAgentMcpToken, normalizeAgentMcpSettings } from 'src/utils/agent-mcp-settings';
import { stripDeviceLocalAppSettings } from 'src/utils/sync-strip';
import { TOMBSTONE_TTL_DAYS } from 'src/models/manifest';
import type { AIModelDefaultTasks } from 'src/services/ai/types/ai-model';
import {
  DEFAULT_PROXY_LIST,
  DEFAULT_PROXY_SITE_MAPPING,
  FIRECRAWL_MAPPING_TOKEN,
} from 'src/constants/proxy';
import { getDB } from 'src/utils/indexed-db';
import { isAppLocale, resolveAppLocale } from 'src/models/locale';
import type { AppLocale } from 'src/models/locale';
import { LocalizedError } from 'src/utils/localized-error';
import {
  mergeBackgroundPreference,
  readBackgroundPreference,
} from 'src/services/settings/reading-background';
import { normalizeTaskModelSettings } from 'src/services/settings/task-default-models';
import { pruneDeletionStateForImport } from 'src/services/settings/import-deletion-state';
import { API_KEY_FIELDS, normalizeApiKeySettings } from 'src/services/settings/api-keys';
import { isPrivateGistVerified } from 'src/services/gist-sync-incremental';

// localStorage 仅用于向后兼容读取（历史版本曾使用 localStorage 存储 settings/syncs）
const SETTINGS_STORAGE_KEY = 'tsukuyomi-settings';
const SYNC_STORAGE_KEY = 'tsukuyomi-sync-configs';
// 旧版本/迁移逻辑曾使用的 key（见 src/utils/indexed-db.ts）
const LEGACY_SYNC_STORAGE_KEYS = ['luna-ai-sync', 'tsukuyomi-sync'] as const;

// IndexedDB 存储键（与 src/utils/indexed-db.ts 的 schema 一致）
const SETTINGS_DB_KEY = 'app';

// 写入完成后才发布设置；串行合并避免两个异步保存都从旧状态构造快照。
const settingsWrites = new WeakMap<object, Promise<void>>();
function serializeSettingsWrite(owner: object, mutation: () => Promise<void>): Promise<void> {
  const previous = settingsWrites.get(owner) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(mutation);
  settingsWrites.set(owner, next);
  return next;
}

/** 清空的 Key 不保留字段值，修改时间仍保留供同步传播。 */
function removeEmptyApiKeys(settings: AppSettings): void {
  for (const field of API_KEY_FIELDS) {
    if (settings[field] === undefined) delete settings[field];
  }
}

/**
 * 默认设置
 * 注意：lastEdited 使用 epoch 时间（1970-01-01），这样在首次同步时远程设置会被优先应用
 * 当用户实际修改设置时，lastEdited 会被更新为当前时间
 */
const DEFAULT_MEMORY_INJECTION: MemoryInjectionSettings = {
  charBudget: 2000,
  enableSemantic: true,
  minScoreThreshold: 0.3,
  hasSeenIntro: false,
  embeddingModelCached: false,
};

const DEFAULT_SETTINGS: AppSettings = {
  lastEdited: new Date(0), // 使用 epoch 时间，确保远程设置优先
  scraperConcurrencyLimit: 3,
  taskQueueMaxConcurrent: TASK_QUEUE_MAX_CONCURRENT_DEFAULT,
  taskDefaultModels: {},
  taskDefaultModelsUpdatedAt: {},
  apiKeysUpdatedAt: {},
  lastOpenedSettingsTab: GENERAL_SETTINGS_TAB,
  proxyEnabled: true,
  proxyUrl: DEFAULT_PROXY_LIST[0]!.url,
  // 已退役字段：保留默认值，使经同步读取设置的旧版本行为不变
  proxyAutoSwitch: true,
  proxyAutoAddMapping: true,
  proxyList: DEFAULT_PROXY_LIST,
  proxySiteMapping: DEFAULT_PROXY_SITE_MAPPING,
  firecrawlFallbackEnabled: true,
  firecrawlAutoAddMapping: true,
  booksSortOption: 'default',
  quickStartDismissed: false,
  memoryInjection: { ...DEFAULT_MEMORY_INJECTION },
  enableLocalEmbedding: false, // 默认关闭,用户在设置页主动开启以触发模型下载
  agentMcp: { ...DEFAULT_AGENT_MCP_SETTINGS },
};

/**
 * 返回一个"清空所有主动传播删除字段"的 partial SyncConfig。
 *
 * 公开导出以便 SyncDataService 在恢复快照时能直接 spread 进
 * `updateGistSync({...currentSync, ...patch})` 单次调用，避免连续两次写入。
 *
 * 字段语义见 `clearImportedDeletionPropagationState`。
 */
export function getSyncDeletionPropagationStateClearedPatch(): Pick<
  SyncConfig,
  'deletedNovelIds' | 'deletedModelIds' | 'deletedMemoryIds' | 'knownRemoteTombstones'
> {
  return {
    deletedNovelIds: [],
    deletedModelIds: [],
    deletedMemoryIds: [],
    knownRemoteTombstones: {},
  };
}

/**
 * 迁移旧的 proxySiteMapping 格式（string[]）到新格式（ProxySiteMappingEntry）
 */
function migrateProxySiteMapping(
  mapping: Record<string, string[] | ProxySiteMappingEntry> | undefined,
): Record<string, ProxySiteMappingEntry> | undefined {
  if (!mapping) {
    return undefined;
  }

  const migrated: Record<string, ProxySiteMappingEntry> = {};
  for (const [site, value] of Object.entries(mapping)) {
    // 检查是否是旧格式（string[]）
    if (Array.isArray(value)) {
      migrated[site] = {
        enabled: true,
        proxies: value,
      };
    } else {
      // 已经是新格式
      migrated[site] = {
        enabled: value.enabled ?? true,
        proxies: value.proxies ?? [],
      };
    }
  }
  return migrated;
}

/**
 * 标准化/迁移 settings（无论来自 localStorage 还是 IndexedDB）
 */
function normalizeLoadedSettings(raw: unknown): AppSettings {
  const settings = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};

  // 迁移 proxySiteMapping
  const migratedMapping = migrateProxySiteMapping(settings.proxySiteMapping as any);

  // 保留原有的 lastEdited（如果存在），这是 READ 操作，不应该更新 lastEdited
  // 如果不存在，使用 epoch 时间作为初始值，确保远程设置优先
  const existingLastEdited = settings.lastEdited
    ? new Date(settings.lastEdited as any)
    : new Date(0);

  // 合并默认映射和用户映射：用户配置优先，但未配置的网站使用默认值
  const mergedMapping: Record<string, ProxySiteMappingEntry> = {
    ...DEFAULT_PROXY_SITE_MAPPING,
    ...(migratedMapping || {}),
  };

  // 合并记忆注入设置：用户配置优先，缺失字段使用默认值
  const rawMemoryInjection = (settings as any).memoryInjection as
    Partial<MemoryInjectionSettings> | undefined;
  const mergedMemoryInjection: MemoryInjectionSettings = {
    ...DEFAULT_MEMORY_INJECTION,
    ...(rawMemoryInjection ?? {}),
  };

  const loadedSettings: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...(settings as any),
    taskDefaultModels: {},
    taskDefaultModelsUpdatedAt: {},
    ...normalizeTaskModelSettings(settings),
    ...readBackgroundPreference(settings),
    tavilyApiKey: undefined,
    firecrawlApiKey: undefined,
    apiKeysUpdatedAt: {},
    ...normalizeApiKeySettings(settings),
    lastEdited: existingLastEdited,
    proxySiteMapping: mergedMapping,
    quickStartDismissed:
      typeof (settings as any).quickStartDismissed === 'boolean'
        ? ((settings as any).quickStartDismissed as boolean)
        : false,
    memoryInjection: mergedMemoryInjection,
    taskQueueMaxConcurrent: pickTaskQueueMaxConcurrent(settings.taskQueueMaxConcurrent),
    agentMcp: normalizeAgentMcpSettings(
      (settings as { agentMcp?: Partial<AgentMcpSettings> }).agentMcp,
    ),
  };

  if (!isAppLocale(loadedSettings.uiLocale)) delete loadedSettings.uiLocale;
  if (!isSyncProvider(loadedSettings.syncProvider)) delete loadedSettings.syncProvider;
  removeEmptyApiKeys(loadedSettings);
  return loadedSettings;
}

/**
 * 从 LocalStorage 加载设置（向后兼容）
 */
function loadSettingsFromLocalStorage(): AppSettings {
  try {
    const stored = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (stored) {
      const settings = JSON.parse(stored);
      return normalizeLoadedSettings(settings);
    }
  } catch (error) {
    console.error('Failed to load settings from LocalStorage:', error);
  }
  return { ...DEFAULT_SETTINGS };
}

/**
 * 从 IndexedDB 加载设置（主存储）
 */
async function loadSettingsFromDB(): Promise<AppSettings | null> {
  try {
    const db = await getDB();
    const stored = await db.get('settings', SETTINGS_DB_KEY);
    if (!stored) {
      return null;
    }
    // stored 形如 { key: 'app', ...AppSettings }
    const { key: _key, ...raw } = stored as any;
    return normalizeLoadedSettings(raw);
  } catch (error) {
    console.error('Failed to load settings from IndexedDB:', error);
    return null;
  }
}

/**
 * 保存设置到 IndexedDB（主存储）
 */
async function saveSettingsToDB(settings: AppSettings): Promise<void> {
  try {
    const db = await getDB();
    // cloneDeep(toRaw(...)) 深度剥离 Vue 响应式包装，避免 Proxy 导致 structured clone 失败。
    // 依赖 AppSettings 类型作为单一事实来源：新增字段自动持久化，无需维护白名单。
    const clean = cloneDeep(toRaw(settings));
    // 保证 lastEdited 是普通 Date 实例（cloneDeep 会复制 Date，但防御历史数据里可能是字符串）
    clean.lastEdited =
      clean.lastEdited instanceof Date
        ? new Date(clean.lastEdited.getTime())
        : new Date((clean.lastEdited as unknown as string | number | undefined) || 0);

    await db.put('settings', { key: SETTINGS_DB_KEY, ...clean });
  } catch (error) {
    console.error('Failed to save settings to IndexedDB:', error);
    throw error;
  }
}

async function applyMemoryInjectionSemanticSideEffect(
  previousEnabled: boolean | undefined,
  nextEnabled: boolean | undefined,
): Promise<void> {
  if (
    previousEnabled === undefined ||
    nextEnabled === undefined ||
    previousEnabled === nextEnabled
  ) {
    return;
  }

  try {
    const { EmbeddingQueue } = await import('src/services/embedding-queue');
    if (nextEnabled) {
      EmbeddingQueue.resume();
    } else {
      EmbeddingQueue.pause();
    }
  } catch {
    // 非致命：队列模块加载失败不影响设置持久化
  }
}

/**
 * 根据 isSyncing / isRestoringSyncSnapshot 控制 EmbeddingQueue 的运行状态。
 * 同步/恢复进行中时挂起队列(嵌入会写 memory / chapter 的 embedding 字段,与同步的增量 apply
 * 和 IDB 写入竞争),结束后再恢复。走 applySyncGate 而不是 pause/resume 是为了不抹掉用户手动
 * 点击的 pause 状态。
 */
async function applySyncEmbeddingGate(shouldPause: boolean): Promise<void> {
  try {
    const { EmbeddingQueue } = await import('src/services/embedding-queue');
    EmbeddingQueue.applySyncGate(shouldPause);
  } catch {
    // 非致命：队列模块加载失败不影响同步状态流转
  }
}

/**
 * 从 LocalStorage 加载同步配置（向后兼容）
 */
function loadSyncFromLocalStorage(): SyncConfig[] {
  try {
    // 兼容多个历史 key：优先读取最新 key，再回退到迁移逻辑用过的旧 key
    const stored =
      localStorage.getItem(SYNC_STORAGE_KEY) ??
      LEGACY_SYNC_STORAGE_KEYS.map((k) => localStorage.getItem(k)).find((v) => v !== null) ??
      null;
    if (stored) {
      const syncs = JSON.parse(stored);
      if (Array.isArray(syncs)) {
        return syncs.map((syncConfig) => {
          const base = createDefaultGistSyncConfig();
          return {
            ...base,
            ...syncConfig,
            syncParams: {
              ...base.syncParams,
              ...(syncConfig.syncParams || {}),
            },
          };
        });
      }
    }
  } catch (error) {
    console.error('Failed to load sync from LocalStorage:', error);
  }
  return [];
}

/**
 * 从 IndexedDB 加载同步配置（主存储）
 */
async function loadSyncFromDB(): Promise<SyncConfig[]> {
  try {
    const db = await getDB();
    const stored = await db.getAll('sync-configs');
    // stored 形如 [{ id: 'sync-gist', ...SyncConfig }]
    return (stored as unknown as Array<Record<string, unknown>>).map((item) => {
      const { id: _id, ...raw } = item as any;
      const base = createDefaultGistSyncConfig();
      return {
        ...base,
        ...raw,
        syncParams: {
          ...base.syncParams,
          ...((raw.syncParams as Record<string, unknown>) || {}),
        },
      } as SyncConfig;
    });
  } catch (error) {
    console.error('Failed to load sync configs from IndexedDB:', error);
    return [];
  }
}

/**
 * 保存同步配置到 IndexedDB（主存储）
 */
async function saveSyncToDB(syncs: SyncConfig[]): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction('sync-configs', 'readwrite');
    const store = tx.objectStore('sync-configs');

    // 简化：以当前内存状态为准，覆盖保存
    await store.clear();

    // 为 id 做稳定生成（同一种 syncType 理论上只有一个；如果出现多个则追加序号）
    const typeCounter = new Map<string, number>();
    for (const sync of syncs) {
      const type = String(sync.syncType ?? 'unknown');
      const nextIndex = (typeCounter.get(type) ?? 0) + 1;
      typeCounter.set(type, nextIndex);
      const id = nextIndex === 1 ? `sync-${type}` : `sync-${type}-${nextIndex}`;

      // cloneDeep(toRaw(...)) 深度剥离 Vue 响应式包装，避免 Proxy 导致 structured clone 失败。
      // 依赖 SyncConfig 类型作为单一事实来源：新增字段自动持久化。
      const clean = cloneDeep(toRaw(sync));
      // `lastRemoteUpdatedAt` 已由 `lastRemoteETag` 取代，写入时去掉（读取仍保留以兼容旧数据）
      delete clean.lastRemoteUpdatedAt;

      await store.put({ id, ...clean });
    }

    await tx.done;
  } catch (error) {
    console.error('Failed to save sync configs to IndexedDB:', error);
  }

  saveSyncToLocalStorage(syncs);
}

function saveSyncToLocalStorage(syncs: SyncConfig[]): void {
  // localStorage 兜底写入（向后兼容 & 避免某些环境 IndexedDB 写入失败导致刷新后 lastSyncTime 回退）
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(syncs));
    }
  } catch (error) {
    console.warn('Failed to save sync configs to LocalStorage (fallback):', error);
  }
}

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    settings: { ...DEFAULT_SETTINGS } as AppSettings,
    syncs: [] as SyncConfig[],
    isSyncing: false, // 全局同步状态
    isRestoringSyncSnapshot: false, // 恢复历史快照中的共享状态
    isLoaded: false,
    // 同步进度状态
    syncProgress: {
      stage: '' as
        '' | 'downloading' | 'uploading' | 'applying' | 'merging' | 'preparing' | 'finalizing',
      message: '',
      current: 0, // 当前进度
      total: 0, // 总数
      percentage: 0, // 百分比 0-100
    },
  }),

  getters: {
    uiLocale: (state): AppLocale =>
      resolveAppLocale(
        state.settings.uiLocale,
        typeof navigator === 'undefined' ? [] : navigator.languages,
      ),
    /**
     * 获取爬虫并发数限制
     */
    scraperConcurrencyLimit: (state): number => {
      return state.settings.scraperConcurrencyLimit;
    },

    /**
     * 章节任务队列「最大同时进行任务」（已钳制到 1–5）
     */
    taskQueueMaxConcurrent: (state): number => {
      return pickTaskQueueMaxConcurrent(state.settings.taskQueueMaxConcurrent);
    },

    /**
     * 获取任务的默认模型 ID
     */
    getTaskDefaultModelId: (state) => {
      return (task: keyof AIModelDefaultTasks): string | null | undefined => {
        return state.settings.taskDefaultModels?.[task];
      };
    },

    readingBackground: (state) => normalizeReadingBackground(state.settings.readingBackground),

    /** 是否显示桌面端月詠桌宠（缺省开启） */
    deskPetEnabled: (state): boolean => isDeskPetEnabled(state.settings),

    /**
     * 获取最后打开的设置标签页索引
     */
    lastOpenedSettingsTab: (state): number => {
      return state.settings.lastOpenedSettingsTab ?? GENERAL_SETTINGS_TAB;
    },

    /**
     * 获取代理启用状态
     */
    proxyEnabled: (state): boolean => {
      return state.settings.proxyEnabled ?? false;
    },

    /**
     * 获取代理 URL
     */
    proxyUrl: (state): string => {
      return state.settings.proxyUrl ?? '';
    },

    /**
     * 获取网站-代理映射关系（新格式）
     */
    proxySiteMapping: (state): Record<string, ProxySiteMappingEntry> => {
      return state.settings.proxySiteMapping ?? {};
    },

    /**
     * 获取代理列表
     */
    proxyList: (state): Array<{ id: string; name: string; url: string; description?: string }> => {
      return state.settings.proxyList ?? DEFAULT_PROXY_LIST;
    },

    /**
     * 获取 Tavily API Key
     */
    tavilyApiKey: (state): string | undefined => {
      return state.settings.tavilyApiKey;
    },

    /**
     * 获取 Firecrawl API Key（未配置时为 keyless 模式）
     */
    firecrawlApiKey: (state): string | undefined => {
      return state.settings.firecrawlApiKey;
    },

    /**
     * 获取 Firecrawl 回退总开关
     */
    firecrawlFallbackEnabled: (state): boolean => {
      return state.settings.firecrawlFallbackEnabled ?? true;
    },

    /**
     * 获取「回退成功时自动添加 firecrawl 映射」开关
     */
    firecrawlAutoAddMapping: (state): boolean => {
      return state.settings.firecrawlAutoAddMapping ?? true;
    },

    /**
     * 获取书籍排序选项
     */
    booksSortOption: (state): string => {
      return state.settings.booksSortOption ?? 'default';
    },

    /**
     * 获取 Gist 同步配置（第一个 Gist 类型的同步配置）
     */
    gistSync: (state): SyncConfig => {
      const gistSync = state.syncs.find((sync) => sync.syncType === SyncType.Gist);
      return gistSync ?? createDefaultGistSyncConfig();
    },

    /**
     * 获取外部 Agent / MCP 与 WebMCP 设备本地配置
     */
    agentMcp: (state): AgentMcpSettings => {
      return normalizeAgentMcpSettings(state.settings.agentMcp);
    },

    /**
     * 获取强制推送模式状态
     * 旧数据缺失时返回 { active: false }
     */
    forceSyncMode: (state): NonNullable<SyncConfig['forceSyncMode']> => {
      const gistSync = state.syncs.find((sync) => sync.syncType === SyncType.Gist);
      return gistSync?.forceSyncMode ?? { active: false };
    },
  },

  actions: {
    async setUiLocale(locale: AppLocale): Promise<void> {
      if (!isAppLocale(locale)) {
        throw new LocalizedError('UNSUPPORTED_UI_LOCALE', 'appUi.errors.unsupportedUiLocale');
      }
      await this.updateSettings({ uiLocale: locale });
    },
    /**
     * 加载设置和同步配置
     * 优先从 IndexedDB 读取（与迁移逻辑一致），localStorage 仅作向后兼容回退
     */
    async loadSettings(): Promise<void> {
      if (this.isLoaded) {
        return;
      }

      const loadedSettingsFromDB = await loadSettingsFromDB();
      if (loadedSettingsFromDB) {
        this.settings = loadedSettingsFromDB;
      } else {
        // 兼容：旧版本可能还在 localStorage
        const loadedFromLocalStorage = loadSettingsFromLocalStorage();
        this.settings = loadedFromLocalStorage;
        // 写回 IndexedDB，确保后续一致
        await saveSettingsToDB(this.settings);
      }

      const loadedSyncsFromDB = await loadSyncFromDB();
      if (loadedSyncsFromDB.length > 0) {
        this.syncs = loadedSyncsFromDB;
      } else {
        const loadedSyncsFromLocalStorage = loadSyncFromLocalStorage();
        this.syncs = loadedSyncsFromLocalStorage;
        await saveSyncToDB(this.syncs);
      }

      this.isLoaded = true;
      await Promise.resolve();
    },

    /**
     * 更新设置
     * 需要深度合并 taskDefaultModels
     */
    async updateSettings(
      input: Partial<AppSettings> | ((latest: AppSettings) => Partial<AppSettings>),
    ): Promise<void> {
      return serializeSettingsWrite(this, async () => {
        // 传入函数时，在真正轮到这次写入时才根据最新状态算出要改什么：
        // 提前算好的话，排在前面的保存完成后，这里会用过时的值把它改回去
        const updates = typeof input === 'function' ? input(this.settings) : input;
        // 深度合并 taskDefaultModels
        // 更新时自动设置 lastEdited 为当前时间（除非调用者明确提供了 lastEdited）
        const current = normalizeTaskModelSettings(this.settings);
        const currentKeys = normalizeApiKeySettings(this.settings);
        const mergedSettings: AppSettings = {
          ...this.settings,
          ...current,
          ...currentKeys,
          ...updates,
          lastEdited: updates.lastEdited ?? new Date(),
        };

        const incomingKeys = normalizeApiKeySettings({
          ...updates,
          lastEdited: mergedSettings.lastEdited,
        });
        mergedSettings.apiKeysUpdatedAt = { ...currentKeys.apiKeysUpdatedAt };
        for (const field of API_KEY_FIELDS) {
          if (!Object.prototype.hasOwnProperty.call(updates, field)) continue;
          const value = incomingKeys[field];
          // 忽略损坏值；undefined / 空字符串是明确清空。
          if (updates[field] !== undefined && typeof updates[field] !== 'string') {
            mergedSettings[field] = currentKeys[field];
            continue;
          }
          mergedSettings[field] = value;
          if (value !== currentKeys[field] || currentKeys.apiKeysUpdatedAt?.[field] === undefined) {
            mergedSettings.apiKeysUpdatedAt[field] = Math.max(
              mergedSettings.lastEdited.getTime(),
              (currentKeys.apiKeysUpdatedAt?.[field] ?? -1) + 1,
            );
          }
        }
        removeEmptyApiKeys(mergedSettings);

        if (updates.taskDefaultModels !== undefined) {
          const incoming = normalizeTaskModelSettings(updates);
          mergedSettings.taskDefaultModels = {
            ...current.taskDefaultModels,
            ...incoming.taskDefaultModels,
          };
          mergedSettings.taskDefaultModelsUpdatedAt = { ...current.taskDefaultModelsUpdatedAt };
          for (const [key, value] of Object.entries(incoming.taskDefaultModels ?? {})) {
            const task = key as keyof AIModelDefaultTasks;
            if (value !== current.taskDefaultModels?.[task]) {
              mergedSettings.taskDefaultModelsUpdatedAt[task] = Math.max(
                mergedSettings.lastEdited.getTime(),
                (current.taskDefaultModelsUpdatedAt?.[task] ?? 0) + 1,
              );
            }
          }
        }

        await saveSettingsToDB(mergedSettings);
        this.settings = mergedSettings;
        await Promise.resolve();
      });
    },

    /**
     * 设置爬虫并发数限制
     */
    async setScraperConcurrencyLimit(limit: number): Promise<void> {
      if (limit < 1) {
        limit = 1;
      }
      if (limit > 10) {
        limit = 10;
      }
      await this.updateSettings({ scraperConcurrencyLimit: limit });
    },

    async setReadingBackground(patch: Partial<ReadingBackgroundSettings>): Promise<void> {
      await this.updateSettings((latest) => ({
        readingBackground: normalizeReadingBackground({ ...latest.readingBackground, ...patch }),
        readingBackgroundUpdatedAt: Math.max(
          Date.now(),
          (latest.readingBackgroundUpdatedAt ?? -1) + 1,
        ),
      }));
    },

    /** 设置是否显示月詠桌宠（仅桌面端） */
    async setShowDeskPet(show: boolean): Promise<void> {
      await this.updateSettings({ showDeskPet: show });
    },

    /**
     * 设置章节任务队列「最大同时进行任务」（钳制到 1–5 后保存）
     */
    async setTaskQueueMaxConcurrent(limit: number): Promise<void> {
      await this.updateSettings({ taskQueueMaxConcurrent: pickTaskQueueMaxConcurrent(limit) });
    },

    /**
     * 设置任务的默认模型 ID
     */
    async setTaskDefaultModelId(
      task: keyof AIModelDefaultTasks,
      modelId: string | null,
    ): Promise<void> {
      // 只提交当前任务，让串行写入在最新状态上合并，避免并发保存带回旧值。
      await this.updateSettings({ taskDefaultModels: { [task]: modelId } });
    },

    /**
     * 获取所有设置（用于导出和同步）
     * 包含 syncs 配置，用于 Gist 同步时合并删除记录
     */
    getAllSettings(): AppSettings & { syncs: SyncConfig[] } {
      return { ...this.settings, syncs: this.syncs };
    },

    /**
     * 导入设置（用于导入）
     * 需要深度合并 taskDefaultModels，避免覆盖现有配置
     * 保留导入的 lastEdited 时间戳（如果存在）
     * 注意：syncs 配置不在此处处理，由同步逻辑单独处理
     */
    async importSettings(
      settings: Partial<AppSettings> & { syncs?: SyncConfig[] },
      mode: 'sync' | 'restore' = 'restore',
    ): Promise<void> {
      return serializeSettingsWrite(this, async () => {
        const previousEnableSemantic = this.settings.memoryInjection?.enableSemantic;

        // 处理 lastEdited：如果导入的设置包含 lastEdited，转换为 Date 对象并保留它
        let preservedLastEdited: Date | undefined;
        if (settings.lastEdited) {
          preservedLastEdited =
            typeof settings.lastEdited === 'string'
              ? new Date(settings.lastEdited)
              : settings.lastEdited;
        }

        // 迁移 proxySiteMapping（如果存在）
        let migratedProxySiteMapping: Record<string, ProxySiteMappingEntry> | undefined;
        if (settings.proxySiteMapping !== undefined) {
          migratedProxySiteMapping = migrateProxySiteMapping(settings.proxySiteMapping);
        }

        // 深度合并 taskDefaultModels，确保不会丢失本地配置
        // 先移除 lastEdited、proxySiteMapping、syncs 与本机设备配置（agentMcp / syncProvider）
        const {
          lastEdited: _removed,
          proxySiteMapping: _proxyMapping,
          syncs: _syncs,
          tavilyApiKey: _tavilyKey,
          firecrawlApiKey: _firecrawlKey,
          apiKeysUpdatedAt: _keyTimes,
          readingBackground: _background,
          readingBackgroundUpdatedAt: _backgroundTime,
          lastOpenedSettingsTab: incomingLastOpenedSettingsTab,
          ...settingsWithoutSpecial
        } = stripDeviceLocalAppSettings(settings);
        const mergedSettings: Partial<AppSettings> = {
          ...settingsWithoutSpecial,
          ...(mode === 'restore' && incomingLastOpenedSettingsTab !== undefined
            ? { lastOpenedSettingsTab: incomingLastOpenedSettingsTab }
            : {}),
          ...(mode === 'sync'
            ? mergeBackgroundPreference(this.settings, settings)
            : readBackgroundPreference(settings)),
        };
        const currentKeys = normalizeApiKeySettings(this.settings);
        const incomingKeys = normalizeApiKeySettings(settings);
        Object.assign(mergedSettings, incomingKeys);
        if (currentKeys.apiKeysUpdatedAt || incomingKeys.apiKeysUpdatedAt) {
          mergedSettings.apiKeysUpdatedAt = {
            ...currentKeys.apiKeysUpdatedAt,
            ...incomingKeys.apiKeysUpdatedAt,
          };
        }
        if (!isAppLocale(mergedSettings.uiLocale)) delete mergedSettings.uiLocale;

        if (settings.taskDefaultModels !== undefined) {
          // 如果远程有 taskDefaultModels，深度合并
          const current = normalizeTaskModelSettings(this.settings);
          const incoming = normalizeTaskModelSettings(settings);
          mergedSettings.taskDefaultModels = {
            ...current.taskDefaultModels,
            ...incoming.taskDefaultModels,
          };
          mergedSettings.taskDefaultModelsUpdatedAt = {
            ...current.taskDefaultModelsUpdatedAt,
            ...incoming.taskDefaultModelsUpdatedAt,
          };
        }

        // embeddingModelCached 是设备本地状态（浏览器是否缓存了模型文件），
        // 同步时应保留本地值,避免远程覆盖导致误判
        if (mergedSettings.memoryInjection && this.settings.memoryInjection) {
          mergedSettings.memoryInjection = {
            ...mergedSettings.memoryInjection,
            embeddingModelCached: this.settings.memoryInjection.embeddingModelCached,
          };
        }

        // 深度合并 taskDefaultModels
        const finalSettings: AppSettings = {
          ...this.settings,
          ...currentKeys,
          ...mergedSettings,
          // 如果有保留的 lastEdited，使用它；否则保留本地的 lastEdited（同步操作不应该更新 lastEdited）
          lastEdited: preservedLastEdited || this.settings.lastEdited,
          // 使用迁移后的 proxySiteMapping
          ...(migratedProxySiteMapping !== undefined
            ? { proxySiteMapping: migratedProxySiteMapping }
            : {}),
        };
        removeEmptyApiKeys(finalSettings);

        await saveSettingsToDB(finalSettings);
        this.settings = finalSettings;
        await applyMemoryInjectionSemanticSideEffect(
          previousEnableSemantic,
          this.settings.memoryInjection?.enableSemantic,
        );
        await Promise.resolve();
      });
    },

    /**
     * 使用同步快照完整替换应用设置。
     * 与 importSettings 不同：该方法会以默认值为基线重建 settings，
     * 避免旧的本地字段在“恢复到某个修订版本”时继续残留。
     *
     * 仍需保留设备本地状态：
     * - memoryInjection.embeddingModelCached
     * - agentMcp
     * - syncProvider
     * - lastOpenedSettingsTab
     */
    async replaceSettingsFromSyncSnapshot(settings: Partial<AppSettings>): Promise<void> {
      return serializeSettingsWrite(this, async () => {
        const previousEnableSemantic = this.settings.memoryInjection?.enableSemantic;
        const localEmbeddingModelCached =
          this.settings.memoryInjection?.embeddingModelCached ??
          DEFAULT_MEMORY_INJECTION.embeddingModelCached;
        const localAgentMcp = normalizeAgentMcpSettings(this.settings.agentMcp);
        const localSyncProvider = this.settings.syncProvider;
        const localLastOpenedSettingsTab = this.settings.lastOpenedSettingsTab;

        const { syncs: _syncs, ...snapshotSettings } = stripDeviceLocalAppSettings(
          settings as Partial<AppSettings> & { syncs?: SyncConfig[] },
        );
        const normalized = normalizeLoadedSettings(snapshotSettings);

        // normalizeLoadedSettings 会始终补齐 memoryInjection 与 agentMcp 默认值，这里直接恢复设备本地状态。
        normalized.memoryInjection = {
          ...DEFAULT_MEMORY_INJECTION,
          ...normalized.memoryInjection,
          embeddingModelCached: localEmbeddingModelCached,
        };
        normalized.agentMcp = localAgentMcp;
        if (localSyncProvider !== undefined) {
          normalized.syncProvider = localSyncProvider;
        }
        if (localLastOpenedSettingsTab !== undefined) {
          normalized.lastOpenedSettingsTab = localLastOpenedSettingsTab;
        }

        await saveSettingsToDB(normalized);
        this.settings = normalized;
        await applyMemoryInjectionSemanticSideEffect(
          previousEnableSemantic,
          this.settings.memoryInjection?.enableSemantic,
        );
        await Promise.resolve();
      });
    },

    /**
     * 设置当前设备选中的同步方式（N 选 1，设备本地状态）。
     * 保留原 lastEdited，避免切换同步方式产生待同步的远端设置变更。
     */
    async setSyncProvider(provider: SyncProvider): Promise<void> {
      await this.updateSettings((latest) => ({
        syncProvider: provider,
        lastEdited: latest.lastEdited,
      }));
    },

    /**
     * 设置最后打开的设置标签页索引（设备本地 UI 状态）。
     * 保留原 lastEdited，避免新设备切到「同步」标签页时污染时间戳并在首次同步覆盖云端设置。
     */
    async setLastOpenedSettingsTab(tabIndex: number): Promise<void> {
      await this.updateSettings((latest) => ({
        lastOpenedSettingsTab: tabIndex,
        lastEdited: latest.lastEdited,
      }));
    },

    /**
     * 设置书籍排序选项
     */
    async setBooksSortOption(sortOption: string): Promise<void> {
      await this.updateSettings({ booksSortOption: sortOption });
    },

    /**
     * 设置首次启动快速开始弹窗关闭状态。
     * 保留原 lastEdited，避免新设备关闭欢迎弹窗后在首次冷启动同步时用默认设置覆盖远端配置；
     * 跨设备同步仍通过哈希 diff 与单调规则（任一端为 true 即保持 true）正常传播。
     */
    async setQuickStartDismissed(dismissed: boolean): Promise<void> {
      await this.updateSettings((latest) => ({
        quickStartDismissed: dismissed,
        lastEdited: latest.lastEdited,
      }));
    },

    /**
     * 更新记忆注入设置(带范围约束和副作用)
     *
     * - charBudget: clamp 到 [500, 5000]
     * - minScoreThreshold: clamp 到 [0, 1.0]
     * - enableSemantic 切换时:true→resume / false→pause EmbeddingQueue
     * - 仅更新设备本地的 embeddingModelCached 时保留原 lastEdited
     */
    async updateMemoryInjection(updates: Partial<MemoryInjectionSettings>): Promise<void> {
      const currentEnableSemantic = (this.settings.memoryInjection ?? DEFAULT_MEMORY_INJECTION)
        .enableSemantic;
      const definedKeys = Object.entries(updates)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key);
      const onlyLocalCacheFlag =
        definedKeys.length === 0 || definedKeys.every((key) => key === 'embeddingModelCached');

      // 副作用:enableSemantic 变更时联动 EmbeddingQueue
      await applyMemoryInjectionSemanticSideEffect(currentEnableSemantic, updates.enableSemantic);

      await this.updateSettings((latest) => {
        const base = latest.memoryInjection ?? { ...DEFAULT_MEMORY_INJECTION };
        const merged = { ...base, ...updates };
        merged.charBudget = Math.min(5000, Math.max(500, merged.charBudget));
        merged.minScoreThreshold = Math.min(1.0, Math.max(0, merged.minScoreThreshold));
        return {
          memoryInjection: merged,
          ...(onlyLocalCacheFlag ? { lastEdited: latest.lastEdited } : {}),
        };
      });
    },

    /**
     * 更新外部 Agent / MCP 设备本地配置。
     * 保留原 lastEdited，避免修改本机端口/令牌/开关产生待同步的远端设置变更。
     */
    async updateAgentMcpSettings(updates: Partial<AgentMcpSettings>): Promise<AgentMcpSettings> {
      // 合并与保留修改时间都在真正写入时读取最新状态：连续修改不会互相覆盖，
      // 也不会把排在前面的普通设置保存刚更新的修改时间改回旧值
      let merged = normalizeAgentMcpSettings(
        updates,
        normalizeAgentMcpSettings(this.settings.agentMcp),
      );
      await this.updateSettings((latest) => {
        merged = normalizeAgentMcpSettings(updates, normalizeAgentMcpSettings(latest.agentMcp));
        return { agentMcp: merged, lastEdited: latest.lastEdited };
      });
      return merged;
    },

    /**
     * 确保本机存在非空 Bearer Token；若为空则生成新的 32 字节随机 hex 并持久化。
     */
    async ensureAgentMcpAuthToken(): Promise<string> {
      const current = normalizeAgentMcpSettings(this.settings.agentMcp);
      if (current.desktopAuthToken) {
        return current.desktopAuthToken;
      }
      return this.regenerateAgentMcpAuthToken();
    },

    /**
     * 桌面 MCP 服务端的启动 / 更新配置：确保令牌存在后返回当前端口与令牌。
     */
    async getDesktopMcpStartConfig(): Promise<DesktopMcpStartConfig> {
      const authToken = await this.ensureAgentMcpAuthToken();
      return {
        port: normalizeAgentMcpSettings(this.settings.agentMcp).desktopPort,
        authToken,
      };
    },

    /**
     * 重新生成高熵 Bearer Token 并持久化，使旧令牌立即失效。
     */
    async regenerateAgentMcpAuthToken(): Promise<string> {
      const token = generateAgentMcpToken();
      await this.updateAgentMcpSettings({ desktopAuthToken: token });
      return token;
    },

    /**
     * 设置代理启用状态
     */
    async setProxyEnabled(enabled: boolean): Promise<void> {
      await this.updateSettings({ proxyEnabled: enabled });
    },

    /**
     * 设置代理 URL
     */
    async setProxyUrl(url: string): Promise<void> {
      await this.updateSettings({ proxyUrl: url });
    },

    /**
     * 设置 Firecrawl API Key；传入空值时移除该字段（回到 keyless 模式）
     */
    async setFirecrawlApiKey(key: string | undefined): Promise<void> {
      await this.updateSettings({ firecrawlApiKey: key?.trim() || undefined });
    },

    /**
     * 设置 Firecrawl 回退总开关
     */
    async setFirecrawlFallbackEnabled(enabled: boolean): Promise<void> {
      await this.updateSettings({ firecrawlFallbackEnabled: enabled });
    },

    /**
     * 设置「回退成功时自动添加 firecrawl 映射」开关
     */
    async setFirecrawlAutoAddMapping(enabled: boolean): Promise<void> {
      await this.updateSettings({ firecrawlAutoAddMapping: enabled });
    },

    /**
     * 把 firecrawl 令牌置顶写入网站映射（其余条目保持原顺序），并启用该映射。
     * 已在首位且映射已启用时不写入，避免并发回退重复触发持久化与同步。
     */
    async promoteFirecrawlForSite(site: string): Promise<void> {
      const existing = this.settings.proxySiteMapping?.[site];
      const proxies = existing?.proxies ?? [];
      if (existing?.enabled !== false && proxies[0] === FIRECRAWL_MAPPING_TOKEN) return;
      const reordered = [
        FIRECRAWL_MAPPING_TOKEN,
        ...proxies.filter((entry) => entry !== FIRECRAWL_MAPPING_TOKEN),
      ];
      await this.updateSettings({
        proxySiteMapping: {
          ...(this.settings.proxySiteMapping ?? {}),
          [site]: { enabled: true, proxies: reordered },
        },
      });
    },

    /**
     * 为网站添加可用的代理服务
     * @returns 如果代理已成功添加返回 true，如果已存在返回 false
     */
    async addProxyForSite(site: string, proxyUrl: string): Promise<boolean> {
      const mapping = { ...(this.settings.proxySiteMapping ?? {}) };
      if (!mapping[site]) {
        mapping[site] = { enabled: true, proxies: [] };
      }
      const siteEntry = mapping[site];
      // 检查是否已存在相同的代理 URL
      if (siteEntry.proxies.includes(proxyUrl)) {
        // 已存在，不添加
        return false;
      }
      // 添加新的代理 URL
      siteEntry.proxies.push(proxyUrl);
      await this.updateSettings({ proxySiteMapping: mapping });
      return true;
    },

    /**
     * 为网站移除代理服务
     */
    async removeProxyForSite(site: string, proxyUrl: string): Promise<void> {
      const mapping = { ...(this.settings.proxySiteMapping ?? {}) };
      const siteEntry = mapping[site];
      if (siteEntry) {
        const filtered = siteEntry.proxies.filter((url) => url !== proxyUrl);
        if (filtered.length === 0) {
          delete mapping[site];
        } else {
          siteEntry.proxies = filtered;
        }
      }
      await this.updateSettings({ proxySiteMapping: mapping });
    },

    /**
     * 删除整条网站映射
     */
    async removeSiteMapping(site: string): Promise<void> {
      if (!this.settings.proxySiteMapping?.[site]) return;
      const { [site]: _removed, ...rest } = this.settings.proxySiteMapping;
      await this.updateSettings({ proxySiteMapping: rest });
    },

    /**
     * 获取网站可用的代理服务列表
     */
    getProxiesForSite(site: string): string[] {
      const entry = this.settings.proxySiteMapping?.[site];
      if (!entry || !entry.enabled) {
        return [];
      }
      return entry.proxies ?? [];
    },

    /**
     * 设置网站映射规则的启用/禁用状态
     */
    async setProxySiteMappingEnabled(site: string, enabled: boolean): Promise<void> {
      const mapping = { ...(this.settings.proxySiteMapping ?? {}) };
      if (!mapping[site]) {
        mapping[site] = { enabled, proxies: [] };
      } else {
        mapping[site] = { ...mapping[site], enabled };
      }
      await this.updateSettings({ proxySiteMapping: mapping });
    },

    /**
     * 添加代理到列表
     */
    async addProxy(proxy: { name: string; url: string; description?: string }): Promise<void> {
      const list = [...(this.settings.proxyList ?? DEFAULT_PROXY_LIST)];
      const id = `custom-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
      list.push({ id, ...proxy });
      await this.updateSettings({ proxyList: list });
    },

    /**
     * 更新代理
     */
    async updateProxy(
      id: string,
      updates: Partial<{ name: string; url: string; description?: string }>,
    ): Promise<void> {
      const list = [...(this.settings.proxyList ?? DEFAULT_PROXY_LIST)];
      const existing = list.find((p) => p.id === id);
      if (existing) {
        const updated: { id: string; name: string; url: string; description?: string } = {
          id: existing.id,
          name: updates.name ?? existing.name,
          url: updates.url ?? existing.url,
        };
        if (updates.description !== undefined) {
          updated.description = updates.description;
        } else if (existing.description !== undefined) {
          updated.description = existing.description;
        }
        const index = list.findIndex((p) => p.id === id);
        if (index >= 0) {
          list[index] = updated;
          await this.updateSettings({ proxyList: list });
        }
      }
    },

    /**
     * 删除代理
     */
    async removeProxy(id: string): Promise<void> {
      const list = [...(this.settings.proxyList ?? DEFAULT_PROXY_LIST)];
      const filtered = list.filter((p) => p.id !== id);
      await this.updateSettings({ proxyList: filtered });
    },

    /**
     * 重新排序代理列表
     */
    async reorderProxies(
      newOrder: Array<{ id: string; name: string; url: string; description?: string }>,
    ): Promise<void> {
      await this.updateSettings({ proxyList: newOrder });
    },

    /**
     * 更新 Gist 同步配置
     */
    async updateGistSync(updates: Partial<SyncConfig>): Promise<void> {
      const index = this.syncs.findIndex((sync) => sync.syncType === SyncType.Gist);
      const existingConfig = index >= 0 ? this.syncs[index] : undefined;
      const cleanUpdates = cloneDeep(toRaw(updates));
      let updatedConfig = mergeGistSyncConfig(existingConfig, cleanUpdates);
      try {
        updatedConfig = await patchGistSyncConfig(
          await getDB(),
          cleanUpdates,
          cloneDeep(toRaw(existingConfig)),
        );
      } catch (error) {
        console.error('Failed to patch sync config in IndexedDB:', error);
        throw error;
      }

      if (index >= 0 && this.syncs[index]) {
        // 原地更新以保持响应式引用不变
        const existing = this.syncs[index];
        for (const key of Object.keys(updatedConfig) as (keyof SyncConfig)[]) {
          if (updatedConfig[key] !== undefined) {
            (existing as Record<string, unknown>)[key] = updatedConfig[key];
          }
        }
      } else {
        this.syncs.push(updatedConfig);
      }

      saveSyncToLocalStorage(this.syncs);
      await Promise.resolve();
    },

    /** 刷新其他事务已提交的同步配置，不能再次保存旧缓存。 */
    async reloadSyncConfigs(): Promise<void> {
      this.syncs = await loadSyncFromDB();
      saveSyncToLocalStorage(this.syncs);
    },

    /**
     * 清理旧的删除记录（超过指定天数的记录）。
     *
     * @param daysToKeep 保留天数；默认派生自 `TOMBSTONE_TTL_DAYS`，
     *   保证本地删除记录窗口与 manifest 墓碑窗口对齐。
     *
     * 修剪边界：当 `now - deletedAt >= ttl` 时丢弃，对齐 `buildLocalManifest`
     * 的墓碑修剪规则，避免临界点出现"本地清空但 manifest 仍带墓碑"的漂移。
     */
    async cleanupOldDeletionRecords(daysToKeep = TOMBSTONE_TTL_DAYS): Promise<void> {
      const config = this.syncs.find((sync) => sync.syncType === SyncType.Gist);
      if (!config) return;

      const ttlMs = daysToKeep * 24 * 60 * 60 * 1000;
      const cutoffTime = Date.now() - ttlMs;
      let prunedCount = 0;

      // 返回 null 表示"无变化"（input 缺失或没有过期记录），否则返回新数组
      const trim = <T extends { deletedAt: number }>(arr: T[] | undefined): T[] | null => {
        if (!arr || arr.length === 0) return null;
        const filtered = arr.filter((record) => record.deletedAt > cutoffTime);
        if (filtered.length === arr.length) return null;
        prunedCount += arr.length - filtered.length;
        return filtered;
      };

      const updates: Partial<SyncConfig> = {};
      const novel = trim(config.deletedNovelIds);
      if (novel) updates.deletedNovelIds = novel;
      const model = trim(config.deletedModelIds);
      if (model) updates.deletedModelIds = model;
      const cover = trim(config.deletedCoverIds);
      if (cover) updates.deletedCoverIds = cover;
      const coverUrl = trim(config.deletedCoverUrls);
      if (coverUrl) updates.deletedCoverUrls = coverUrl;
      const memory = trim(config.deletedMemoryIds);
      if (memory) updates.deletedMemoryIds = memory;

      if (Object.keys(updates).length === 0) return;

      console.debug(
        `[settings] cleanupOldDeletionRecords 修剪 ${prunedCount} 条记录 (cutoff=${new Date(cutoffTime).toISOString()})`,
      );
      await this.updateGistSync(updates);
    },

    /**
     * 设置 Gist 同步启用状态
     */
    async setGistSyncEnabled(enabled: boolean): Promise<void> {
      await this.updateGistSync({ enabled });
    },

    /**
     * 文件导入（且导入文件没有 sync 字段）后，移除指向被导入条目的「主动传播删除」记录，
     * 避免下次同步把刚导入的内容再次删除；其他尚未传播的删除照常保留（一次 updateGistSync 调用）。
     *
     * 涉及字段：
     *   - `deletedNovelIds`        → 写入 manifest.tombstones["novel:<id>"]
     *   - `deletedModelIds`        → 上传合并时过滤远端模型
     *   - `deletedMemoryIds`       → 写入 memories envelope.tombstones（v3+ 主动传播）
     *   - `knownRemoteTombstones`  → 与上面合并进 manifest.tombstones（novel / chapters 按导入书籍、memories 按导入 Memory 所属书籍清理）
     *
     * 保留字段（仅本地过滤、不主动跨设备传播）：deletedCoverIds / deletedCoverUrls
     */
    async clearImportedDeletionPropagationState(
      data: Partial<NonNullable<ImportResult['data']>>,
    ): Promise<void> {
      const config = this.syncs.find((sync) => sync.syncType === SyncType.Gist);
      if (!config) return;
      await this.updateGistSync(pruneDeletionStateForImport(config, data));
    },

    /**
     * 设置 Gist 用户名和 token
     */
    async setGistSyncCredentials(username: string, token: string): Promise<void> {
      await this.updateGistSync({
        syncParams: {
          username,
        },
        secret: token,
      });
    },

    /**
     * 设置 Gist ID
     */
    async setGistId(gistId: string): Promise<void> {
      await this.updateGistSync({
        syncParams: {
          gistId,
        },
      });
    },

    /**
     * 更新最后同步时间
     * @param timestamp 显式时间戳；同步执行器应传入本地快照构建时刻，
     *   而不是上传完成时刻——否则上传期间的本地新增/编辑会因
     *   lastEdited < lastSyncTime 在下轮合并中被误判为"远端已删除"
     */
    async updateLastSyncTime(timestamp?: number): Promise<void> {
      await this.updateGistSync({ lastSyncTime: timestamp ?? Date.now() });
    },

    /**
     * 一次写入本设备已知的远端同步状态，只写给出的字段：
     *   - etag：远端 Gist 响应的 ETag（条件 GET 与伪 CAS 用）
     *   - hashes / entries：远端 manifest 各条目的哈希，以及带 chunks 数的条目元数据
     *     （上传时用 entries 枚举一个条目在 Gist 上的全部文件名）
     *   - schemaVersion：远端 manifest 的协议版本
     *   - tombstones：远端 manifest 的墓碑（entryKey -> deletedAt ISO）
     *   - lastSyncTime：本地快照的构建时刻
     *
     * 这些字段互相依赖（ETag 说明远端没变，哈希说明没变的是什么），必须同一次事务落盘；
     * 分开写既会让每次同步把整份配置保存好几遍，中途失败还会留下互相矛盾的状态。
     */
    async recordRemoteSyncState(state: {
      etag?: string;
      hashes?: Record<string, string>;
      entries?: Record<string, { hash: string; chunks?: number }>;
      schemaVersion?: number;
      tombstones?: Record<string, string>;
      lastSyncTime?: number;
    }): Promise<void> {
      if (
        state.schemaVersion !== undefined &&
        (!Number.isSafeInteger(state.schemaVersion) || state.schemaVersion < 1)
      )
        throw new Error('INVALID_MANIFEST_VERSION');
      const updates: Partial<SyncConfig> = {};
      if (state.etag !== undefined) {
        updates.lastRemoteETag = state.etag;
        const gistId = this.gistSync.syncParams.gistId?.trim();
        if (gistId && isPrivateGistVerified(gistId)) updates.verifiedPrivateGistId = gistId;
      }
      if (state.hashes !== undefined) updates.knownRemoteHashes = state.hashes;
      if (state.entries !== undefined) updates.knownRemoteEntries = state.entries;
      if (state.schemaVersion !== undefined) updates.knownRemoteSchemaVersion = state.schemaVersion;
      if (state.tombstones !== undefined) updates.knownRemoteTombstones = state.tombstones;
      if (state.lastSyncTime !== undefined) updates.lastSyncTime = state.lastSyncTime;
      if (Object.keys(updates).length === 0) return;
      await this.updateGistSync(updates);
    },

    async updateLocalSyncCheckpoint(
      checkpoint: NonNullable<SyncConfig['localSyncCheckpoint']>,
    ): Promise<void> {
      await this.updateGistSync({ localSyncCheckpoint: checkpoint });
    },

    /**
     * 更新强制推送模式状态
     * 传 { active: false } 时会同时清除 lastFailedAt
     */
    async updateForceSyncMode(
      partial: {
        active: boolean;
        lastFailedAt?: number | undefined;
        operationId?: string;
      },
      expectedOperationId?: string,
    ): Promise<void> {
      const current = this.gistSync.forceSyncMode;
      if (expectedOperationId !== undefined && current?.operationId !== expectedOperationId) return;
      if (partial.operationId !== undefined && !partial.operationId.trim())
        throw new Error('INVALID_FORCE_OPERATION');
      // active=false 时强制清除 lastFailedAt，保证语义：关闭 = 完全退出强制模式
      const next: NonNullable<SyncConfig['forceSyncMode']> = partial.active
        ? {
            active: true,
            operationId:
              partial.operationId ?? (current?.active ? current.operationId : undefined) ?? v4(),
            ...(partial.lastFailedAt !== undefined ? { lastFailedAt: partial.lastFailedAt } : {}),
          }
        : { active: false };
      await this.updateGistSync({ forceSyncMode: next });
    },

    /**
     * 设置同步间隔（毫秒）
     * 如果设置为 0，则禁用自动同步
     */
    async setSyncInterval(intervalMs: number): Promise<void> {
      if (intervalMs < 0) {
        intervalMs = 0;
      }
      // 最大 24 小时（1440 分钟）
      const maxInterval = 1440 * 60000;
      if (intervalMs > maxInterval) {
        intervalMs = maxInterval;
      }
      await this.updateGistSync({ syncInterval: intervalMs });
    },

    /**
     * 设置同步状态
     */
    setSyncing(syncing: boolean): void {
      this.isSyncing = syncing;
      // 如果同步结束，重置进度
      if (!syncing) {
        this.resetSyncProgress();
      }
      void applySyncEmbeddingGate(syncing || this.isRestoringSyncSnapshot);
    },

    /**
     * 设置“恢复修订版本快照中”的共享状态
     * 供设置页与同步状态面板统一禁用相关操作按钮
     */
    setRestoringSyncSnapshot(restoring: boolean): void {
      this.isRestoringSyncSnapshot = restoring;
      void applySyncEmbeddingGate(this.isSyncing || restoring);
    },

    /**
     * 更新同步进度
     * 百分比表示整次同步的进度，阶段切换或并发重试都不能使它回退。
     */
    updateSyncProgress(progress: {
      stage?:
        '' | 'downloading' | 'uploading' | 'applying' | 'merging' | 'preparing' | 'finalizing';
      message?: string;
      current?: number;
      total?: number;
    }): void {
      const previousPercentage = this.syncProgress.percentage;

      if (progress.stage !== undefined) {
        this.syncProgress.stage = progress.stage;
      }
      if (progress.message !== undefined) {
        this.syncProgress.message = progress.message;
      }
      if (progress.current !== undefined) {
        this.syncProgress.current = progress.current;
      }
      if (progress.total !== undefined) {
        this.syncProgress.total = progress.total;
      }
      // 计算百分比
      if (
        Number.isFinite(this.syncProgress.current) &&
        Number.isFinite(this.syncProgress.total) &&
        this.syncProgress.total > 0
      ) {
        const newPercentage = Math.round(
          (this.syncProgress.current / this.syncProgress.total) * 100,
        );
        // 未完成时不能因四舍五入提前显示 100%，异常计数也不能超出标度。
        const maximum = this.syncProgress.current >= this.syncProgress.total ? 100 : 99;
        this.syncProgress.percentage = Math.max(
          previousPercentage,
          Math.min(maximum, newPercentage),
        );
      }
    },

    /**
     * 重置同步进度
     */
    resetSyncProgress(): void {
      this.syncProgress = {
        stage: '',
        message: '',
        current: 0,
        total: 0,
        percentage: 0,
      };
    },

    /**
     * 导入同步配置（用于导入）
     */
    async importSyncs(syncs: SyncConfig[]): Promise<void> {
      this.syncs = syncs.map((syncConfig) => {
        return {
          ...createDefaultGistSyncConfig(),
          ...syncConfig,
          syncParams: {
            ...createDefaultGistSyncConfig().syncParams,
            ...(syncConfig.syncParams || {}),
          },
        };
      });
      await saveSyncToDB(this.syncs);
      await Promise.resolve();
    },
  },
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useSettingsStore, import.meta.hot));
}
