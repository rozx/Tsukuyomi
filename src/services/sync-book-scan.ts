import type { Novel } from 'src/models/novel';
import type { SyncConfig } from 'src/models/sync';
import { MANIFEST_SCHEMA_VERSION, entryKeyBookId, type ManifestEntry } from 'src/models/manifest';
import { getDB, type SyncBookScan } from 'src/utils/indexed-db';
import { hashJson } from 'src/utils/content-hash';
import { fingerprintNovel, type SyncLocalState } from './sync-local-checkpoint';

/**
 * 按书增量扫描（本地存储，不上传）。
 *
 * 同步要知道每个条目的哈希。整库重算要把所有正文与记忆读出来拆分、序列化，书库越大越慢，
 * 而一次同步里真正变了的往往只有一两本书。这里为每本书记下「本地状态指纹 → 各条目哈希」：
 * 指纹没变、哈希也仍与已知远端一致的书直接沿用，不读正文、不读记忆。
 *
 * 指纹由书的持久化修改序号、元数据、内联正文与这本书的单条记忆删除记录组成，
 * 与无变更快速路径（sync-local-checkpoint）用的是同一套依据，只是按书分开。
 *
 * 一条记录只在同步完全成功后写入，此时它的条目与远端一致、章节结构基准也已写好；
 * 所以沿用一条记录的同时，也就不必再核对这本书的结构基准。
 */

const SCAN_VERSION = 1;

type ScanState = Pick<SyncLocalState, 'actorId' | 'bookRevisions' | 'inlineChapterIds'>;

/**
 * 一本书的本地状态指纹。读不到这本书的修改序号时返回 undefined（这本书照常重新扫描）。
 */
export async function bookScanFingerprint(
  novel: Novel,
  config: SyncConfig,
  state: ScanState,
): Promise<string | undefined> {
  const revision = state.bookRevisions[novel.id];
  if (revision === undefined) return undefined;
  return hashJson({
    version: SCAN_VERSION,
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    actorId: state.actorId,
    gistId: config.syncParams.gistId ?? '',
    revision,
    novel: fingerprintNovel(novel, state.inlineChapterIds),
    // 与写进这本书记忆条目的删除记录取同一批，保证指纹不变时条目内容也不变
    memoryTombstones: (config.deletedMemoryIds ?? [])
      .filter((record) => record.bookId === novel.id)
      .map((record) => ({ id: record.id, deletedAt: record.deletedAt }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.deletedAt - b.deletedAt)),
  });
}

/** 读出全部扫描记录（每本书一条小记录，不含正文） */
export async function readBookScans(): Promise<Map<string, SyncBookScan>> {
  const db = await getDB();
  const records = await db.getAll('sync-book-scans');
  return new Map(records.map((record) => [record.bookId, record]));
}

/** 写入本轮扫描过的书的记录，并清掉书库里已经没有的书留下的记录 */
export async function writeBookScans(
  scans: readonly SyncBookScan[],
  libraryBookIds: Iterable<string>,
): Promise<void> {
  const db = await getDB();
  const tx = db.transaction('sync-book-scans', 'readwrite');
  const keep = new Set(libraryBookIds);
  for (const key of await tx.store.getAllKeys()) {
    if (!keep.has(key)) await tx.store.delete(key);
  }
  for (const scan of scans) await tx.store.put(scan);
  await tx.done;
}

/** 作废指定书的扫描记录；不给书时全部作废 */
export async function invalidateBookScans(bookIds?: Iterable<string>): Promise<void> {
  const db = await getDB();
  const tx = db.transaction('sync-book-scans', 'readwrite');
  if (bookIds === undefined) await tx.store.clear();
  else for (const bookId of new Set(bookIds)) await tx.store.delete(bookId);
  await tx.done;
}

export interface BookScanPlan {
  /** 沿用的条目，原样写进本地 manifest */
  reused: Record<string, ManifestEntry>;
  /** 沿用了记录、所以不读正文与记忆的书 */
  reusedBookIds: string[];
}

/**
 * 决定哪些书可以沿用上次的扫描结果。一本书同时满足下面几条才沿用：
 * - 有记录，且记录的指纹与现在的指纹相同（本地没变）
 * - 记录的条目与已知远端的条目一一对应、哈希相同（没有要上传或要删除的东西）
 * 其余的书都要重新扫描：变了的书要重算，哈希对不上的书要有内容才能上传。
 */
export function planBookScan(input: {
  novels: readonly Novel[];
  fingerprints: ReadonlyMap<string, string>;
  scans: ReadonlyMap<string, SyncBookScan>;
  knownHashes: Record<string, string>;
}): BookScanPlan {
  const knownKeyCounts = new Map<string, number>();
  for (const key of Object.keys(input.knownHashes)) {
    const bookId = entryKeyBookId(key);
    if (bookId !== null) knownKeyCounts.set(bookId, (knownKeyCounts.get(bookId) ?? 0) + 1);
  }
  const plan: BookScanPlan = { reused: {}, reusedBookIds: [] };
  for (const novel of input.novels) {
    const scan = input.scans.get(novel.id);
    const fingerprint = input.fingerprints.get(novel.id);
    if (!scan || scan.version !== SCAN_VERSION || !fingerprint) continue;
    if (scan.fingerprint !== fingerprint) continue;
    const entries = Object.entries(scan.entries);
    if (entries.length === 0 || entries.length !== (knownKeyCounts.get(novel.id) ?? 0)) continue;
    if (entries.some(([key, entry]) => input.knownHashes[key] !== entry.hash)) continue;
    for (const [key, entry] of entries) {
      plan.reused[key] = { hash: entry.hash, lastEdited: entry.lastEdited };
    }
    plan.reusedBookIds.push(novel.id);
  }
  return plan;
}

/** 把本轮扫描过的书整理成待写入的记录：一本书的全部条目取自本轮的本地 manifest */
export async function buildBookScans(input: {
  scanned: readonly Novel[];
  entries: Record<string, ManifestEntry>;
  config: SyncConfig;
  state: ScanState;
}): Promise<SyncBookScan[]> {
  const byBook = new Map<string, SyncBookScan['entries']>();
  for (const [key, entry] of Object.entries(input.entries)) {
    const bookId = entryKeyBookId(key);
    if (bookId === null) continue;
    const bucket = byBook.get(bookId) ?? {};
    bucket[key] = { hash: entry.hash, lastEdited: entry.lastEdited };
    byBook.set(bookId, bucket);
  }
  const scans: SyncBookScan[] = [];
  const recordedAt = Date.now();
  for (const novel of input.scanned) {
    const fingerprint = await bookScanFingerprint(novel, input.config, input.state);
    const entries = byBook.get(novel.id);
    if (!fingerprint || !entries) continue;
    scans.push({ bookId: novel.id, version: SCAN_VERSION, fingerprint, entries, recordedAt });
  }
  return scans;
}
