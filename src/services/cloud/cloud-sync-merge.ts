import type { Memory } from 'src/models/memory';
import type { Chapter, CoverHistoryItem, Novel, Paragraph, Volume } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import { mergeParagraphLanguageState } from 'src/services/localization/merge';
import { mergeTitlePreservingTranslation } from 'src/services/localization/title-merge';
import { sortAIModelsById, sortCoversById } from 'src/utils/sync-strip';

function toEpochMs(value: Date | string | number | undefined): number {
  if (value === undefined) return 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export type ChapterStructurePreference = 'local' | 'remote' | 'union';

function mergeParagraphListsByBase(primary: Paragraph[], secondary: Paragraph[]): Paragraph[] {
  const secondaryMap = new Map(secondary.map((p) => [p.id, p]));
  return primary.map((pp) => {
    const sp = secondaryMap.get(pp.id);
    if (!sp) return pp;
    // primary 为结构裁决胜出方，始终作为第一参数以保留其原文 text（含同 ID 原地改写）
    return mergeParagraphLanguageState(pp, sp);
  });
}

/**
 * 合并章节段落：先按结构裁决结果确定正文段落集合与顺序，
 * 再对同 ID 段落复用仓库既有语言状态合并规则（按译文 revision 裁决并结算 `deletedTranslations`）。
 */
export function mergeChapterParagraphs(
  local: Paragraph[],
  remote: Paragraph[],
  structurePreference: ChapterStructurePreference = 'remote',
): Paragraph[] {
  if (structurePreference === 'local') {
    return mergeParagraphListsByBase(local, remote);
  }
  if (structurePreference === 'remote') {
    return mergeParagraphListsByBase(remote, local);
  }
  const merged = mergeParagraphListsByBase(local, remote);
  const localIds = new Set(local.map((p) => p.id));
  for (const rp of remote) {
    if (!localIds.has(rp.id)) merged.push(rp);
  }
  return merged;
}

export function mergeAIModelsForCloud(local: AIModel[], remote: AIModel[]): AIModel[] {
  const byId = new Map<string, AIModel>(remote.map((m) => [m.id, m]));
  for (const lm of local) {
    const rm = byId.get(lm.id);
    if (!rm || toEpochMs(lm.lastEdited) >= toEpochMs(rm.lastEdited)) {
      byId.set(lm.id, lm);
    }
  }
  return sortAIModelsById(Array.from(byId.values()));
}

export function mergeCoverHistoryForCloud(
  local: CoverHistoryItem[],
  remote: CoverHistoryItem[],
): CoverHistoryItem[] {
  const byId = new Map<string, CoverHistoryItem>(remote.map((c) => [c.id, c]));
  for (const lc of local) {
    const rc = byId.get(lc.id);
    if (!rc || toEpochMs(lc.addedAt) >= toEpochMs(rc.addedAt)) {
      byId.set(lc.id, lc);
    }
  }
  return sortCoversById(Array.from(byId.values()));
}

export function mergeSettingsForCloud(local: AppSettings, remote: AppSettings): AppSettings {
  const localTs = toEpochMs(local.lastEdited);
  const remoteTs = toEpochMs(remote.lastEdited);
  return localTs >= remoteTs
    ? { ...remote, ...local, lastEdited: new Date(localTs) }
    : { ...local, ...remote, lastEdited: new Date(remoteTs) };
}

function mergeNamedListById<T extends { id: string }>(
  localList: T[] | undefined,
  remoteList: T[] | undefined,
  preferLocal: boolean,
): T[] | undefined {
  if (!localList && !remoteList) return undefined;
  const primary = preferLocal ? (localList ?? []) : (remoteList ?? []);
  const secondary = preferLocal ? (remoteList ?? []) : (localList ?? []);
  const byId = new Map<string, T>(secondary.map((item) => [item.id, item]));
  for (const item of primary) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

function indexBookChapters(
  volumes: Volume[] | undefined,
): Map<string, { volumeId: string; chapter: Chapter }> {
  const map = new Map<string, { volumeId: string; chapter: Chapter }>();
  for (const vol of volumes ?? []) {
    for (const ch of vol.chapters ?? []) {
      if (!map.has(ch.id)) {
        map.set(ch.id, { volumeId: vol.id, chapter: ch });
      }
    }
  }
  return map;
}

function mergeChapterMetadata(localCh: Chapter, remoteCh: Chapter): Chapter {
  const localWins = toEpochMs(localCh.lastEdited) >= toEpochMs(remoteCh.lastEdited);
  const winner = localWins ? localCh : remoteCh;
  const loser = localWins ? remoteCh : localCh;
  return {
    ...winner,
    title: mergeTitlePreservingTranslation(winner.title, loser.title),
  };
}

function buildBookWideChapterAssignments(
  localVolumes: Volume[] | undefined,
  remoteVolumes: Volume[] | undefined,
  preferLocal: boolean,
  knownBaseline: ReadonlySet<string> | undefined,
): {
  mergedChapterById: Map<string, Chapter>;
  ownerVolumeById: Map<string, string>;
} {
  const localIndex = indexBookChapters(localVolumes);
  const remoteIndex = indexBookChapters(remoteVolumes);
  const mergedChapterById = new Map<string, Chapter>();
  const ownerVolumeById = new Map<string, string>();

  if (knownBaseline === undefined) {
    // 无基线时以胜出快照的章节集为准，避免把已删除的旧章节从落后快照复活
    const primaryIndex = preferLocal ? localIndex : remoteIndex;
    const secondaryIndex = preferLocal ? remoteIndex : localIndex;
    for (const [chId, primaryEntry] of primaryIndex) {
      const secondaryEntry = secondaryIndex.get(chId);
      const merged = secondaryEntry
        ? mergeChapterMetadata(localIndex.get(chId)!.chapter, remoteIndex.get(chId)!.chapter)
        : primaryEntry.chapter;
      mergedChapterById.set(chId, merged);
      ownerVolumeById.set(chId, primaryEntry.volumeId);
    }
    return { mergedChapterById, ownerVolumeById };
  }

  const allIds = new Set<string>([...localIndex.keys(), ...remoteIndex.keys()]);
  for (const chId of allIds) {
    const localEntry = localIndex.get(chId);
    const remoteEntry = remoteIndex.get(chId);
    if (localEntry && remoteEntry) {
      mergedChapterById.set(chId, mergeChapterMetadata(localEntry.chapter, remoteEntry.chapter));
      ownerVolumeById.set(chId, preferLocal ? localEntry.volumeId : remoteEntry.volumeId);
    } else if (localEntry && !knownBaseline.has(chId)) {
      mergedChapterById.set(chId, localEntry.chapter);
      ownerVolumeById.set(chId, localEntry.volumeId);
    } else if (remoteEntry && !knownBaseline.has(chId)) {
      mergedChapterById.set(chId, remoteEntry.chapter);
      ownerVolumeById.set(chId, remoteEntry.volumeId);
    }
  }

  return { mergedChapterById, ownerVolumeById };
}

function buildMergedVolume(
  primaryVol: Volume,
  secondaryVol: Volume | undefined,
  mergedChapterById: ReadonlyMap<string, Chapter>,
  ownerVolumeById: ReadonlyMap<string, string>,
): Volume {
  const chapterIds: string[] = [];
  const seen = new Set<string>();
  const appendOwned = (list: Chapter[] | undefined) => {
    for (const ch of list ?? []) {
      if (!seen.has(ch.id) && ownerVolumeById.get(ch.id) === primaryVol.id) {
        seen.add(ch.id);
        chapterIds.push(ch.id);
      }
    }
  };
  appendOwned(primaryVol.chapters);
  appendOwned(secondaryVol?.chapters);
  const hasChaptersField =
    primaryVol.chapters !== undefined || secondaryVol?.chapters !== undefined;
  const base = secondaryVol ? { ...secondaryVol, ...primaryVol } : { ...primaryVol };
  const mergedTitle = secondaryVol
    ? mergeTitlePreservingTranslation(primaryVol.title, secondaryVol.title)
    : primaryVol.title;
  return {
    ...base,
    title: mergedTitle,
    ...(hasChaptersField ? { chapters: chapterIds.map((id) => mergedChapterById.get(id)!) } : {}),
  };
}

function shouldKeepSecondaryVolume(
  sv: Volume,
  ownerVolumeById: ReadonlyMap<string, string>,
  knownBaseline: ReadonlySet<string> | undefined,
): boolean {
  if (knownBaseline === undefined) return false;
  const chapters = sv.chapters ?? [];
  if (chapters.some((ch) => ownerVolumeById.get(ch.id) === sv.id)) return true;
  // 原有章节全被对端删除的卷不再作为空壳复活；无章节的纯空卷仅在尚未建立基线的首次碰撞保留
  return chapters.length === 0 && knownBaseline.size === 0;
}

function mergeVolumesMeta(
  localVolumes: Volume[] | undefined,
  remoteVolumes: Volume[] | undefined,
  preferLocal: boolean,
  baselineChapterIds?: readonly string[],
): Volume[] | undefined {
  if (!localVolumes && !remoteVolumes) return undefined;
  const knownBaseline = baselineChapterIds !== undefined ? new Set(baselineChapterIds) : undefined;
  const { mergedChapterById, ownerVolumeById } = buildBookWideChapterAssignments(
    localVolumes,
    remoteVolumes,
    preferLocal,
    knownBaseline,
  );
  const primary = preferLocal ? (localVolumes ?? []) : (remoteVolumes ?? []);
  const secondary = preferLocal ? (remoteVolumes ?? []) : (localVolumes ?? []);
  const secondaryById = new Map(secondary.map((v) => [v.id, v]));
  const result: Volume[] = [];
  const placed = new Set<string>();

  for (const pv of primary) {
    placed.add(pv.id);
    result.push(
      buildMergedVolume(pv, secondaryById.get(pv.id), mergedChapterById, ownerVolumeById),
    );
  }
  for (const sv of secondary) {
    if (!placed.has(sv.id) && shouldKeepSecondaryVolume(sv, ownerVolumeById, knownBaseline)) {
      placed.add(sv.id);
      result.push(buildMergedVolume(sv, undefined, mergedChapterById, ownerVolumeById));
    }
  }
  return result;
}

interface MergeNovelMetadataOptions {
  /** 上次已同步基线的章节 ID 清单；提供时执行三方增删合并，省略时以胜出快照的章节集为准 */
  baselineChapterIds?: readonly string[];
}

export function mergeNovelMetadataForCloud(
  local: Novel,
  remote: Novel,
  options?: MergeNovelMetadataOptions,
): Novel {
  const preferLocal = toEpochMs(local.lastEdited) >= toEpochMs(remote.lastEdited);
  const volumes = mergeVolumesMeta(
    local.volumes,
    remote.volumes,
    preferLocal,
    options?.baselineChapterIds,
  );
  const terminologies = mergeNamedListById(local.terminologies, remote.terminologies, preferLocal);
  const characterSettings = mergeNamedListById(
    local.characterSettings,
    remote.characterSettings,
    preferLocal,
  );
  // 标量与可选字段（cover/author/description/instructions 等）遵循胜出快照语义，避免复活已被删除的可选字段
  const base = preferLocal ? { ...local } : { ...remote };
  return {
    ...base,
    ...(volumes !== undefined ? { volumes } : {}),
    ...(terminologies !== undefined ? { terminologies } : {}),
    ...(characterSettings !== undefined ? { characterSettings } : {}),
  };
}

export function mergeMemoryForCloud(local: Memory, remote: Memory): Memory {
  const localTs = local.updatedAt ?? local.createdAt;
  const remoteTs = remote.updatedAt ?? remote.createdAt;
  return localTs >= remoteTs ? local : remote;
}
