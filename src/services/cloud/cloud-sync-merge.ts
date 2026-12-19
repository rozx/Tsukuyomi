import type { Memory } from 'src/models/memory';
import type { Chapter, CoverHistoryItem, Novel, Paragraph, Volume } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import { mergeBookEntityState } from 'src/services/localization/entities';
import { mergeParagraphLanguageState } from 'src/services/localization/merge';
import { mergeTitlePreservingTranslation } from 'src/services/localization/title-merge';
import { mergeApiKeySettings } from 'src/services/settings/api-keys';
import { mergeBackgroundPreference } from 'src/services/settings/reading-background';
import { mergeTaskModelSettings } from 'src/services/settings/task-default-models';
import { sortAIModelsById, sortCoversById } from 'src/utils/sync-strip';

export function toEpochMs(value: Date | string | number | undefined): number {
  if (value === undefined) return 0;
  if (value instanceof Date) {
    const ts = value.getTime();
    return Number.isFinite(ts) ? ts : 0;
  }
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

interface MergeListOptions {
  /** 上次已同步基线的条目 ID 清单；提供时执行三方增删合并，省略时回退并集合并 */
  baselineIds?: readonly string[];
}

function mergeTimestampedListByBaseline<T extends { id: string }>(
  local: T[],
  remote: T[],
  getTimestamp: (item: T) => Date | string | number | undefined,
  baselineIds?: readonly string[],
): T[] {
  const localById = new Map(local.map((item) => [item.id, item]));
  const remoteById = new Map(remote.map((item) => [item.id, item]));
  const knownBaseline = baselineIds !== undefined ? new Set(baselineIds) : undefined;
  const allIds = new Set<string>([...remoteById.keys(), ...localById.keys()]);
  const merged: T[] = [];

  for (const id of allIds) {
    const localItem = localById.get(id);
    const remoteItem = remoteById.get(id);
    if (localItem && remoteItem) {
      merged.push(
        toEpochMs(getTimestamp(localItem)) >= toEpochMs(getTimestamp(remoteItem))
          ? localItem
          : remoteItem,
      );
    } else if (localItem && !knownBaseline?.has(id)) {
      merged.push(localItem);
    } else if (remoteItem && !knownBaseline?.has(id)) {
      merged.push(remoteItem);
    }
  }
  return merged;
}

export function stripAIModelsApiKeys(models: AIModel[]): AIModel[] {
  return models.map((model) => ({
    ...model,
    apiKey: '',
  }));
}

export function preserveLocalAIModelApiKeys(merged: AIModel[], local: AIModel[]): AIModel[] {
  const localKeys = new Map<string, string>();
  for (const model of local) {
    localKeys.set(model.id, model.apiKey);
  }
  return merged.map((model) => ({
    ...model,
    apiKey: localKeys.get(model.id) ?? '',
  }));
}

export function stripSettingsApiKeys(settings: AppSettings): AppSettings {
  const {
    tavilyApiKey: _tavily,
    firecrawlApiKey: _firecrawl,
    apiKeysUpdatedAt: _times,
    ...rest
  } = settings;
  return rest;
}

export function preserveLocalSettingsApiKeys(merged: AppSettings, local: AppSettings): AppSettings {
  const base = stripSettingsApiKeys(merged);
  return {
    ...base,
    ...(local.tavilyApiKey !== undefined ? { tavilyApiKey: local.tavilyApiKey } : {}),
    ...(local.firecrawlApiKey !== undefined ? { firecrawlApiKey: local.firecrawlApiKey } : {}),
    ...(local.apiKeysUpdatedAt !== undefined ? { apiKeysUpdatedAt: local.apiKeysUpdatedAt } : {}),
  };
}

export function mergeAIModelsForCloud(
  local: AIModel[],
  remote: AIModel[],
  options?: MergeListOptions & { preserveLocalApiKeys?: boolean },
): AIModel[] {
  const merged = sortAIModelsById(
    mergeTimestampedListByBaseline(local, remote, (m) => m.lastEdited, options?.baselineIds),
  );
  return options?.preserveLocalApiKeys ? preserveLocalAIModelApiKeys(merged, local) : merged;
}

export function mergeCoverHistoryForCloud(
  local: CoverHistoryItem[],
  remote: CoverHistoryItem[],
  options?: MergeListOptions,
): CoverHistoryItem[] {
  return sortCoversById(
    mergeTimestampedListByBaseline(local, remote, (c) => c.addedAt, options?.baselineIds),
  );
}

export function mergeSettingsForCloud(
  local: AppSettings,
  remote: AppSettings,
  options?: { preserveLocalApiKeys?: boolean },
): AppSettings {
  const localTs = toEpochMs(local.lastEdited);
  const remoteTs = toEpochMs(remote.lastEdited);
  const base =
    localTs >= remoteTs
      ? { ...remote, ...local, lastEdited: new Date(localTs) }
      : { ...local, ...remote, lastEdited: new Date(remoteTs) };
  const quickStartDismissed =
    local.quickStartDismissed === true || remote.quickStartDismissed === true;
  // 任务默认模型、外部工具 API Key 与阅读背景均维护独立字段级时间戳，不能被整份设置的 lastEdited 覆盖；
  // quickStartDismissed 与 Gist 路径保持一致，采用单调语义（任一端关闭即为 true）。
  const merged: AppSettings = {
    ...base,
    ...mergeTaskModelSettings(local, remote),
    ...(options?.preserveLocalApiKeys ? {} : mergeApiKeySettings(local, remote)),
    ...mergeBackgroundPreference(local, remote),
    ...(quickStartDismissed ? { quickStartDismissed: true } : {}),
  };
  return options?.preserveLocalApiKeys ? preserveLocalSettingsApiKeys(merged, local) : merged;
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

function shouldKeepSingleSideVolume(
  vol: Volume,
  isPrimary: boolean,
  ownerVolumeById: ReadonlyMap<string, string>,
  knownBaselineVolumes: ReadonlySet<string> | undefined,
): boolean {
  // 若该卷仍持有存活章节（例如对端在该卷内新增了章节），必须保留该卷以免孤立章节
  if ((vol.chapters ?? []).some((ch) => ownerVolumeById.get(ch.id) === vol.id)) return true;
  // 存在卷基线时执行对称三方增删：基线内单端消失视为已删，不在基线内视为新建空卷
  if (knownBaselineVolumes !== undefined) {
    return !knownBaselineVolumes.has(vol.id);
  }
  return isPrimary;
}

function mergeVolumesMeta(
  localVolumes: Volume[] | undefined,
  remoteVolumes: Volume[] | undefined,
  preferLocal: boolean,
  options?: MergeNovelMetadataOptions,
): Volume[] | undefined {
  if (!localVolumes && !remoteVolumes) return undefined;
  const knownBaselineChapters =
    options?.baselineChapterIds !== undefined ? new Set(options.baselineChapterIds) : undefined;
  const knownBaselineVolumes =
    options?.baselineVolumeIds !== undefined ? new Set(options.baselineVolumeIds) : undefined;
  const { mergedChapterById, ownerVolumeById } = buildBookWideChapterAssignments(
    localVolumes,
    remoteVolumes,
    preferLocal,
    knownBaselineChapters,
  );
  const primary = preferLocal ? (localVolumes ?? []) : (remoteVolumes ?? []);
  const secondary = preferLocal ? (remoteVolumes ?? []) : (localVolumes ?? []);
  const secondaryById = new Map(secondary.map((v) => [v.id, v]));
  const result: Volume[] = [];
  const placed = new Set<string>();

  for (const pv of primary) {
    placed.add(pv.id);
    const sv = secondaryById.get(pv.id);
    if (!sv && !shouldKeepSingleSideVolume(pv, true, ownerVolumeById, knownBaselineVolumes)) {
      continue;
    }
    result.push(buildMergedVolume(pv, sv, mergedChapterById, ownerVolumeById));
  }
  for (const sv of secondary) {
    if (placed.has(sv.id)) continue;
    if (!shouldKeepSingleSideVolume(sv, false, ownerVolumeById, knownBaselineVolumes)) {
      continue;
    }
    placed.add(sv.id);
    result.push(buildMergedVolume(sv, undefined, mergedChapterById, ownerVolumeById));
  }
  return result;
}

interface MergeNovelMetadataOptions {
  /** 上次已同步基线的卷 ID 清单；提供时区分新建空卷与已删旧卷，省略时以胜出快照的卷集合为准 */
  baselineVolumeIds?: readonly string[];
  /** 上次已同步基线的章节 ID 清单；提供时执行三方增删合并，省略时以胜出快照的章节集为准 */
  baselineChapterIds?: readonly string[];
}

export function mergeNovelMetadataForCloud(
  local: Novel,
  remote: Novel,
  options?: MergeNovelMetadataOptions,
): Novel {
  const preferLocal = toEpochMs(local.lastEdited) >= toEpochMs(remote.lastEdited);
  const primary = preferLocal ? local : remote;
  const secondary = preferLocal ? remote : local;
  const volumes = mergeVolumesMeta(local.volumes, remote.volumes, preferLocal, options);
  // 标量与可选字段（cover/author/description/instructions 等）遵循胜出快照语义，避免复活已被删除的可选字段；
  // 术语、角色与实体墓碑统一经 mergeBookEntityState 合并，确保任一端的实体删除记录永久生效。
  return {
    ...primary,
    ...mergeBookEntityState(primary, secondary),
    ...(volumes !== undefined ? { volumes } : {}),
  };
}

export function mergeMemoryForCloud(local: Memory, remote: Memory): Memory {
  const localTs = local.updatedAt ?? local.createdAt;
  const remoteTs = remote.updatedAt ?? remote.createdAt;
  return localTs >= remoteTs ? local : remote;
}
