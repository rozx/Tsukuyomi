import type { AppSettings } from 'src/models/settings';
import type { CoverHistoryItem, Novel } from 'src/models/novel';
import type { Memory } from 'src/models/memory';
import type { SyncConfig } from 'src/models/sync';
import { canonicalStringify } from 'src/utils/canonical-json';
import type { AIModel } from 'src/services/ai/types/ai-model';
import {
  ENTRY_KEYS,
  MANIFEST_SCHEMA_VERSION,
  TOMBSTONE_TTL_MS,
  memoriesEntryKey,
  chapterGroupEntryKey,
  novelEntryKey,
  type GistManifest,
  type ManifestDiff,
  type ManifestEntry,
  type MemoriesPayload,
  type MemoryTombstone,
  type Tombstone,
} from 'src/models/manifest';
import { hashString } from 'src/utils/content-hash';
import { memoryModifiedAt } from 'src/utils/memory-timestamps';
import { normalizeMemoriesForSync } from 'src/utils/sync-strip';
import { splitBookForSync } from './sync-chapter-layout';

/**
 * 构造本地 manifest 时需要的全部数据输入
 * 注意：novels 应该是已加载完整章节内容的版本（即上传路径使用的数据），
 * memoriesByBook 是按 bookId 分组的 Memory 列表。
 */
export interface LocalManifestInput {
  appSettings: AppSettings;
  aiModels: AIModel[];
  coverHistory: CoverHistoryItem[];
  novels: Novel[];
  memoriesByBook: Record<string, Memory[]>;
  /**
   * 单条 memory 的墓碑（按 bookId 分组）。
   * 与 `memoriesByBook` 共同决定 `memories:<bookId>` 条目是否上传：
   *   - memories 非空 或 tombstones 非空 → 写入 envelope
   *   - 两者都空 → 跳过 entry（让远端按"消失"应用 collection 级删除）
   */
  memoryTombstonesByBook?: Record<string, MemoryTombstone[]>;
  /**
   * Manifest 级墓碑：entryKey -> deletedAt ISO。
   * 由调用方合并"本地删除记录 + 上次已知的远端墓碑"后传入。
   * 支持 `novel:<bookId>` 与 `memories:<bookId>` 两种形式（v3+）。
   * 超过 TTL 或被复活（同 key 出现且 lastEdited 晚于 deletedAt）的墓碑会被修剪。
   */
  tombstones?: Record<string, string>;
}

/**
 * 把 memories + 单条 memory 墓碑打包成上传/哈希用的 envelope（schemaVersion >= 3）。
 *
 * 规范化保证哈希稳定：
 * - 不出现 `tombstones: undefined` 字段（仅当非空才写入）
 * - tombstones 按 id 升序排列，避免插入顺序波动改变哈希
 *
 * 由 builder 与 upload 路径共用。
 */
export function buildMemoriesPayload(
  memories: Memory[],
  tombstones: MemoryTombstone[] | undefined,
): MemoriesPayload {
  const cleanTombstones = (tombstones ?? [])
    .filter((t) => t && typeof t.id === 'string' && t.id.length > 0 && Number.isFinite(t.deletedAt))
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const normalized = normalizeMemoriesForSync({ memories }).memories!;
  return cleanTombstones.length > 0
    ? { memories: normalized, tombstones: cleanTombstones }
    : { memories: normalized };
}

/**
 * 计算聚合条目的 lastEdited：取子元素中最大的时间戳。
 * 空集合返回 epoch（1970-01-01T00:00:00Z）。
 */
function maxDate(dates: Array<Date | number | string | undefined>): string {
  let maxMs = 0;
  for (const d of dates) {
    if (d === undefined || d === null) continue;
    const ms = typeof d === 'number' ? d : new Date(d).getTime();
    if (!Number.isNaN(ms) && ms > maxMs) {
      maxMs = ms;
    }
  }
  return new Date(maxMs).toISOString();
}

/** 一个条目算哈希用的规范 JSON 与它的编辑时间 */
interface SerializedEntry {
  key: string;
  json: string;
  lastEdited: string;
}

/**
 * 把一本书拆成元数据与各正文组，并在同一时刻全部序列化成规范 JSON。
 * 拆分与序列化之间没有 await：整本书的各条目取自同一个瞬间，之后界面再改这本书
 * 也不会让某个条目的哈希与内容对不上。
 */
export function serializeBookEntries(novel: Novel): SerializedEntry[] {
  const lastEdited = new Date(novel.lastEdited ?? 0).toISOString();
  return [...splitBookForSync(novel)].map(([key, value]) => ({
    key,
    json: canonicalStringify(value),
    lastEdited,
  }));
}

/**
 * 一本书的 memories 条目：始终序列化为 envelope 形式。
 * memories 与单条墓碑都为空时没有条目（让远端按「消失」应用整本删除）。
 */
export function serializeMemoriesEntry(
  bookId: string,
  memories: Memory[],
  tombstones: MemoryTombstone[],
): SerializedEntry | undefined {
  if (memories.length === 0 && tombstones.length === 0) return undefined;
  return {
    key: memoriesEntryKey(bookId),
    json: canonicalStringify(buildMemoriesPayload(memories, tombstones)),
    lastEdited: maxDate([...memories.map(memoryModifiedAt), ...tombstones.map((t) => t.deletedAt)]),
  };
}

export interface LocalManifestOptions {
  /**
   * 接收条目的规范 JSON（算哈希用的那一段），上传时原样使用，不必重新拆分、序列化。
   * 只收 `retain` 返回 true 的条目；不给 `retain` 时全部保留。
   */
  serialized?: Map<string, string>;
  retain?: (entryKey: string, hash: string, json: string) => boolean;
  /**
   * 已经算好的条目（本地没变的书沿用上次的哈希）。这些条目原样写进 manifest；
   * `input` 里只需要给出其余的书与记忆。
   */
  reused?: Record<string, ManifestEntry>;
}

/**
 * 基于本地数据构造 manifest。
 * 每个条目的哈希基于压缩前的规范 JSON 字符串计算；每个条目只序列化一次。
 * `chunks` 字段由上传路径在决定实际文件布局时补齐，builder 输出不包含。
 */
export async function buildLocalManifest(
  input: LocalManifestInput,
  options: LocalManifestOptions = {},
): Promise<GistManifest> {
  const entries: Record<string, ManifestEntry> = {};
  const record = async (entry: SerializedEntry): Promise<void> => {
    const hash = await hashString(entry.json);
    entries[entry.key] = { hash, lastEdited: entry.lastEdited };
    if (options.serialized && (options.retain?.(entry.key, hash, entry.json) ?? true)) {
      options.serialized.set(entry.key, entry.json);
    }
  };

  // 设置、AI 模型与封面历史：先同步取下三份快照，再逐个算哈希
  const aggregates: SerializedEntry[] = [
    {
      key: ENTRY_KEYS.SETTINGS,
      json: canonicalStringify(input.appSettings),
      lastEdited: new Date(input.appSettings.lastEdited ?? 0).toISOString(),
    },
    {
      key: ENTRY_KEYS.AI_MODELS,
      json: canonicalStringify(input.aiModels),
      lastEdited: maxDate(input.aiModels.map((m) => m.lastEdited)),
    },
    {
      key: ENTRY_KEYS.COVER_HISTORY,
      json: canonicalStringify(input.coverHistory),
      lastEdited: maxDate(input.coverHistory.map((c) => c.addedAt)),
    },
  ];
  for (const entry of aggregates) await record(entry);

  // 每本书：元数据与各正文组在同一时刻序列化，再逐个算哈希
  for (const novel of input.novels) {
    for (const entry of serializeBookEntries(novel)) await record(entry);
  }

  // 每本书的 memories
  const memoryTombstones = input.memoryTombstonesByBook ?? {};
  const memoryBookIds = new Set<string>([
    ...Object.keys(input.memoriesByBook),
    ...Object.keys(memoryTombstones),
  ]);
  for (const bookId of memoryBookIds) {
    const entry = serializeMemoriesEntry(
      bookId,
      input.memoriesByBook[bookId] ?? [],
      memoryTombstones[bookId] ?? [],
    );
    if (entry) await record(entry);
  }

  // 本地没变的书：沿用已经算好的条目
  for (const [key, entry] of Object.entries(options.reused ?? {})) {
    entries[key] ??= { hash: entry.hash, lastEdited: entry.lastEdited };
  }

  // 构造 manifest 级墓碑：
  //  - 复活规则：仅当 entry.lastEdited >= tombstone.deletedAt 时丢弃墓碑
  //    （短 id + id 复用场景下，新建实体 lastEdited 比旧墓碑早 → 仍保留墓碑）
  //  - TTL：now - deletedAt >= TTL 时修剪（与 cleanupOldDeletionRecords 同口径，闭区间）
  const now = Date.now();
  const tombstones: Record<string, Tombstone> = {};
  let prunedExpired = 0;
  let prunedRevived = 0;
  let prunedInvalid = 0;
  for (const [key, deletedAtIso] of Object.entries(input.tombstones ?? {})) {
    const t = new Date(deletedAtIso).getTime();
    if (!Number.isFinite(t)) {
      prunedInvalid += 1;
      continue;
    }
    if (now - t >= TOMBSTONE_TTL_MS) {
      prunedExpired += 1;
      continue;
    }
    const liveEntry = entries[key];
    if (liveEntry) {
      const liveMs = new Date(liveEntry.lastEdited).getTime();
      if (Number.isFinite(liveMs) && liveMs >= t) {
        // 实体真的复活（编辑时间 >= 墓碑时间）→ 丢弃墓碑
        prunedRevived += 1;
        continue;
      }
      // 否则 entry 是过时残留（同 id 复用 / 时钟漂移），保留墓碑
    }
    tombstones[key] = { deletedAt: deletedAtIso };
  }

  if (prunedExpired || prunedRevived || prunedInvalid) {
    console.debug(
      `[sync-manifest-builder] tombstones 修剪: expired=${prunedExpired} revived=${prunedRevived} invalid=${prunedInvalid} kept=${Object.keys(tombstones).length}`,
    );
  }

  const manifest: GistManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    entries,
  };
  if (Object.keys(tombstones).length > 0) {
    manifest.tombstones = tombstones;
  }
  return manifest;
}

/**
 * 比较两个 manifest，返回三组 entry key。
 *
 * 语义（站在"本地视角"）：
 * - `changed`：两边都存在但 hash 不同——需要在本地 apply 远端版本（或上传本地版本）
 * - `added`：本地独有（远端缺失）——需要上传
 * - `deleted`：远端独有（本地缺失）——需要应用远端（或在反向 diff 中删除远端）
 *
 * 注意：两个 manifest 对象可以是"本地 vs 远端"，也可以是"当前 vs 上次已知远端"。
 * 上传路径使用 local vs knownRemote，下载路径使用 remote vs knownRemote。
 */
export function diffManifests(local: GistManifest, remote: GistManifest): ManifestDiff {
  const changed: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];

  const localKeys = new Set(Object.keys(local.entries));
  const remoteKeys = new Set(Object.keys(remote.entries));

  for (const key of localKeys) {
    if (!remoteKeys.has(key)) {
      added.push(key);
    } else if (local.entries[key]!.hash !== remote.entries[key]!.hash) {
      changed.push(key);
    }
  }

  for (const key of remoteKeys) {
    if (!localKeys.has(key)) {
      deleted.push(key);
    }
  }

  return { changed, added, deleted };
}

/**
 * 将 `knownRemoteHashes` 压扁成一个 pseudo-manifest，方便用 `diffManifests` 比较。
 * 用于判断"本地状态与上次已知远端状态"的差异（= 本地有哪些改动需要上传）。
 */
export function hashesToManifest(hashes: Record<string, string>): GistManifest {
  const entries: Record<string, ManifestEntry> = {};
  for (const [key, hash] of Object.entries(hashes)) {
    entries[key] = { hash, lastEdited: new Date(0).toISOString() };
  }
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    updatedAt: new Date(0).toISOString(),
    entries,
  };
}

/**
 * 从 manifest 中提取所有条目的哈希为平面 map，便于持久化到 SyncConfig。
 */
export function manifestToHashes(manifest: GistManifest): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(manifest.entries)) {
    result[key] = entry.hash;
  }
  return result;
}

/** ETag 漂移仅在条目、删除记录、布局及协议都一致时才可忽略。 */
export function manifestMatchesKnownState(manifest: GistManifest, config: SyncConfig): boolean {
  if (
    manifest.pendingUpgradeFrom !== undefined ||
    manifest.schemaVersion !== config.knownRemoteSchemaVersion
  )
    return false;
  if (
    canonicalStringify(manifestToHashes(manifest)) !==
    canonicalStringify(config.knownRemoteHashes ?? {})
  )
    return false;
  for (const [key, entry] of Object.entries(manifest.entries)) {
    if ((entry.chunks ?? 0) !== (config.knownRemoteEntries?.[key]?.chunks ?? 0)) return false;
  }
  const tombstones = Object.fromEntries(
    Object.entries(manifest.tombstones ?? {}).map(([key, value]) => [key, value.deletedAt]),
  );
  return canonicalStringify(tombstones) === canonicalStringify(config.knownRemoteTombstones ?? {});
}

/**
 * 从 manifest 提取完整条目元数据（hash + chunks），便于持久化到 SyncConfig。
 * 上传路径使用它枚举每个 entry 对应的 Gist 文件名，避免删除/chunk 迁移留下孤儿文件。
 */
export function manifestToEntries(
  manifest: GistManifest,
): Record<string, { hash: string; chunks?: number }> {
  const result: Record<string, { hash: string; chunks?: number }> = {};
  for (const [key, entry] of Object.entries(manifest.entries)) {
    result[key] =
      entry.chunks !== undefined
        ? { hash: entry.hash, chunks: entry.chunks }
        : { hash: entry.hash };
  }
  return result;
}

/**
 * 当远端 manifest.json 缺失、损坏或被第三方编辑时的回退重建。
 * 根据实际文件列表的命名约定推断 entry key，哈希值基于文件原始内容（压缩后字节）计算。
 * 返回的 manifest 是"最佳猜测"，可能与权威版本略有差异；仅用于降级同步。
 *
 * @param rawFiles 文件名 -> 原始 JSON 字符串（解压后的数据）
 */
export async function rebuildManifestFromFiles(
  rawFiles: Record<string, string>,
): Promise<GistManifest> {
  const entries: Record<string, ManifestEntry> = {};
  const nowIso = new Date(0).toISOString();

  // 为保证 hash 稳定性，分块文件必须按文件名升序拼接再哈希：
  // Object.entries 的迭代顺序依赖插入顺序，但上游实际顺序无法保证。
  // 先按文件名排序，再按 entry 聚合内容。
  const grouped: Record<string, string[]> = {};
  const sortedNames = Object.keys(rawFiles).sort();
  for (const filename of sortedNames) {
    const entryKey = filenameToEntryKey(filename);
    if (!entryKey) continue;
    const bucket = grouped[entryKey] ?? (grouped[entryKey] = []);
    bucket.push(rawFiles[filename]!);
  }

  for (const [entryKey, contents] of Object.entries(grouped)) {
    // 用分隔符拼接，避免两个连续 chunk 内容边界处产生误碰撞
    const combined = contents.join('\u0000');
    entries[entryKey] = {
      hash: await hashString(combined),
      lastEdited: nowIso,
    };
  }

  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    entries,
  };
}

/**
 * 根据文件名约定推断 entry key。
 * 返回 null 表示这不是我们识别的 Tsukuyomi 文件（如第三方文件，忽略）。
 */
export function filenameToEntryKey(filename: string): string | null {
  if (filename.startsWith('v6-')) filename = filename.slice(3);
  if (filename === 'manifest.json') return null; // manifest 本身不记录自己
  if (filename === 'settings.json' || filename === 'tsukuyomi-settings.json') {
    return ENTRY_KEYS.SETTINGS;
  }
  if (filename === 'ai-models.json') return ENTRY_KEYS.AI_MODELS;
  if (filename === 'cover-history.json') return ENTRY_KEYS.COVER_HISTORY;

  const chapterMatch = filename.match(
    /^chapters-(?:chunk-)?(.+)_([0-9a-f])(?:_\d+)?(?:\.meta)?\.json$/,
  );
  if (chapterMatch?.[1] && chapterMatch[2])
    return chapterGroupEntryKey(chapterMatch[1], chapterMatch[2]);

  const bookChunk = filename.match(/^book-chunk-(.+)_\d+\.json$/);
  if (bookChunk?.[1]) return novelEntryKey(bookChunk[1]);
  const book = filename.match(/^book-(.+?)(?:\.meta)?\.json$/);
  if (book?.[1]) return novelEntryKey(book[1]);

  // novel-chunk-<id>_N.json (or _/#/- separator variants) — must check before plain novel-
  if (filename.startsWith('novel-chunk-')) {
    const novelChunkMatch = filename.match(/^novel-chunk-(.+?)[_#-]\d+\.json$/);
    if (novelChunkMatch && novelChunkMatch[1]) return novelEntryKey(novelChunkMatch[1]);
    return null;
  }

  // memories-chunk-<id>_N.json — must check before plain memories-
  if (filename.startsWith('memories-chunk-')) {
    const memChunkMatch = filename.match(/^memories-chunk-(.+?)[_#-]\d+\.json$/);
    if (memChunkMatch && memChunkMatch[1]) return memoriesEntryKey(memChunkMatch[1]);
    return null;
  }

  // 忽略 meta 侧车文件——其内容是 chunk 元数据（chunks 数、总字节），
  // 混入 entry hash 会破坏与 buildLocalManifest 输出的一致性。
  if (filename.endsWith('.meta.json')) return null;

  // novel-<id>.json
  const novelMatch = filename.match(/^novel-([^/]+?)\.json$/);
  if (novelMatch && novelMatch[1]) return novelEntryKey(novelMatch[1]);

  // memories-<id>.json
  const memMatch = filename.match(/^memories-([^/]+?)\.json$/);
  if (memMatch && memMatch[1]) return memoriesEntryKey(memMatch[1]);

  return null;
}
