import type { LocalizedMap } from 'src/models/localized-data';
import type { Memory } from 'src/models/memory';
import type { CoverHistoryItem, Novel, Translation } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import { memoryModifiedAt } from './memory-timestamps';

/**
 * 剥离 Memory 的本地字段：
 * - `embedding`：已废弃的旧版单向量字段，防御性清理
 * - `embeddings`：按需生成的分段本地向量，不参与同步
 * - `embeddingModel`：embedding 版本标识，同样是本地状态
 * - `attachedTo`：已废弃字段，防御性清理
 * - `lastAccessedAt`：设备访问轨迹，上传时规范化为内容修改时间
 *
 * 剥离后的 Memory 用于：
 * 1. 计算 manifest hash（确保相同内容产生相同 hash，不受 embedding 填充进度影响）
 * 2. 上传到 Gist（远端不需要本地 embedding）
 */
function stripMemoryLocalFields(memory: Memory): Memory {
  if (!memory || typeof memory !== 'object') return memory;

  const {
    embedding: _e,
    embeddings: _es,
    embeddingModel: _em,
    ...rest
  } = memory as Memory & {
    embedding?: unknown;
    attachedTo?: unknown;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (rest as any).attachedTo;
  const updatedAt = memoryModifiedAt(memory);
  // 保留兼容字段，但仅放内容时间；设备的访问轨迹不进入哈希或上传载荷。
  return { ...rest, updatedAt, lastAccessedAt: updatedAt } as Memory;
}

/**
 * 剥离 Novel 树中所有 Translation 的 `memoryScoreBreakdown` 字段。
 * 该字段是记忆打分的 UI 调试数据，AI 翻译时填充，不参与同步。
 */
function stripTranslation(translation: Translation): Translation {
  if (!translation || typeof translation !== 'object') return translation;
  const { memoryScoreBreakdown: _diagnostics, ...rest } = translation;
  return rest;
}

function stripName<
  T extends {
    translation: Translation;
    translationsByLanguage?: LocalizedMap<Translation>;
  },
>(owner: T): T {
  return {
    ...owner,
    translation: stripTranslation(owner.translation),
    ...(owner.translationsByLanguage !== undefined
      ? {
          translationsByLanguage: Object.fromEntries(
            Object.entries(owner.translationsByLanguage).map(([locale, slot]) => [
              locale,
              {
                ...slot,
                value: slot.value === null ? null : stripTranslation(slot.value),
              },
            ]),
          ),
        }
      : {}),
  };
}

function stripTitle(title: NonNullable<Novel['volumes']>[number]['title']) {
  return typeof title === 'object' && title !== null ? stripName(title) : title;
}

export function stripNovelLocalFields(novel: Novel): Novel {
  if (!novel) return novel;
  return {
    ...novel,
    ...(novel.terminologies ? { terminologies: novel.terminologies.map(stripName) } : {}),
    ...(novel.characterSettings
      ? {
          characterSettings: novel.characterSettings.map((character) => ({
            ...stripName(character),
            aliases: character.aliases.map(stripName),
          })),
        }
      : {}),
    ...(Array.isArray(novel.volumes)
      ? {
          volumes: novel.volumes.map((volume) => ({
            ...volume,
            title: stripTitle(volume.title),
            ...(Array.isArray(volume.chapters)
              ? {
                  chapters: volume.chapters.map((chapter) => ({
                    ...chapter,
                    title: stripTitle(chapter.title),
                    ...(Array.isArray(chapter.content)
                      ? {
                          content: chapter.content.map((paragraph) => ({
                            ...paragraph,
                            translations: paragraph.translations?.map(stripTranslation),
                          })),
                        }
                      : {}),
                  })),
                }
              : {}),
          })),
        }
      : {}),
  };
}

/**
 * 按 `id` 字典序排序 Memory 数组，确保哈希输入顺序稳定。
 * `MemoryService.getAllMemories` 按 `lastAccessedAt` 排序，每次读写都可能改变顺序，
 * 会导致同内容不同哈希。同步路径统一用 id 排序消除这一不稳定性。
 */
function sortMemoriesById(memories: Memory[]): Memory[] {
  return [...memories].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 按 `id` 字典序排序 AI 模型数组，确保聚合条目的哈希与上传字节稳定。
 * `aiModelsStore.models` 的顺序受本地操作历史影响（新增追加、删除 splice），
 * 跨设备各自的局部顺序不同——同步路径强制 id 排序消除这一抖动。
 */
export function sortAIModelsById(models: AIModel[]): AIModel[] {
  return [...models].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 按 `id` 字典序排序封面历史数组（理由同 `sortAIModelsById`）。
 */
export function sortCoversById(covers: CoverHistoryItem[]): CoverHistoryItem[] {
  return [...covers].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 一次性对按书籍分组的 memories 做"剥离 + 排序"规范化，便于同步使用
 */
export function normalizeMemoriesForSync(
  memoriesByBook: Record<string, Memory[]>,
): Record<string, Memory[]> {
  const result: Record<string, Memory[]> = {};
  for (const [bookId, memories] of Object.entries(memoriesByBook)) {
    result[bookId] = sortMemoriesById(memories.map(stripMemoryLocalFields));
  }
  return result;
}

/**
 * 从 AppSettings（或其子集）中剥离仅限本机的设备配置（`agentMcp` 本机端口/令牌/权限与 `syncProvider` 同步方式选择），
 * 供同步哈希、备份导出、远端导入等路径复用，确保单一剥离入口。
 */
export function stripDeviceLocalAppSettings<
  T extends { agentMcp?: unknown; syncProvider?: unknown },
>(settings: T): Omit<T, 'agentMcp' | 'syncProvider'> {
  const { agentMcp: _agentMcp, syncProvider: _syncProvider, ...rest } = settings;
  return rest;
}

/**
 * 剥离 AppSettings 中不参与同步的本地字段：
 * - `syncs`：每个设备的同步状态（lastSyncTime / lastRemoteETag / knownRemoteHashes / 删除记录等），
 *   每次同步都会更新，若参与同步会导致 hash 永远不稳定。GitHub token 等也是设备专属的。
 * - `syncProvider`：当前设备选中的 N 选 1 同步方式，属于设备本地偏好。
 * - `lastOpenedSettingsTab`：当前设备设置页停留在哪个标签页，属于设备本地 UI 状态。
 * - `memoryInjection.embeddingModelCached`：浏览器 Cache Storage 探测结果，是设备本地状态。
 * - `agentMcp`：本机 MCP 服务端端口、Bearer Token、开关与权限模式，属于设备本地敏感状态。
 *
 * 剥离后的 AppSettings 用于 manifest hash 与上传。下载合并时，本地 `syncs`、`syncProvider`、`agentMcp`、
 * `lastOpenedSettingsTab` 与 `embeddingModelCached` 保持不变（见 `settingsStore.importSettings` 的实现）。
 */
export function stripAppSettingsLocalFields(
  settings: AppSettings & { syncs?: unknown },
): AppSettings {
  const {
    syncs: _syncs,
    lastOpenedSettingsTab: _lastOpenedSettingsTab,
    memoryInjection: rawMemoryInjection,
    ...rest
  } = stripDeviceLocalAppSettings(settings);

  const memoryInjection = rawMemoryInjection
    ? (() => {
        const { embeddingModelCached: _c, ...miRest } = rawMemoryInjection as unknown as Record<
          string,
          unknown
        >;
        return miRest as unknown as AppSettings['memoryInjection'];
      })()
    : rawMemoryInjection;

  return {
    ...(rest as AppSettings),
    ...(memoryInjection ? { memoryInjection } : {}),
  };
}
