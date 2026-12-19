import type { Memory } from 'src/models/memory';
import type { Chapter, CoverHistoryItem, Novel, Paragraph, Volume } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import { mergeParagraphLanguageState } from 'src/services/localization/merge';
import { sortAIModelsById, sortCoversById } from 'src/utils/sync-strip';

function toEpochMs(value: Date | string | number | undefined): number {
  if (value === undefined) return 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export type ChapterStructurePreference = 'local' | 'remote' | 'union';

function mergeParagraphListsByBase(
  primary: Paragraph[],
  secondary: Paragraph[],
  localIsPrimary: boolean,
): Paragraph[] {
  const secondaryMap = new Map(secondary.map((p) => [p.id, p]));
  return primary.map((pp) => {
    const sp = secondaryMap.get(pp.id);
    if (!sp) return pp;
    return localIsPrimary
      ? mergeParagraphLanguageState(pp, sp)
      : mergeParagraphLanguageState(sp, pp);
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
    return mergeParagraphListsByBase(local, remote, true);
  }
  if (structurePreference === 'remote') {
    return mergeParagraphListsByBase(remote, local, false);
  }
  const merged = mergeParagraphListsByBase(local, remote, true);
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

function mergeChaptersMeta(
  localChapters: Chapter[] | undefined,
  remoteChapters: Chapter[] | undefined,
): Chapter[] | undefined {
  if (!localChapters && !remoteChapters) return undefined;
  const byId = new Map<string, Chapter>((remoteChapters ?? []).map((c) => [c.id, c]));
  for (const lc of localChapters ?? []) {
    const rc = byId.get(lc.id);
    if (!rc || toEpochMs(lc.lastEdited) >= toEpochMs(rc.lastEdited)) {
      byId.set(lc.id, lc);
    }
  }
  return Array.from(byId.values());
}

function mergeVolumesMeta(
  localVolumes: Volume[] | undefined,
  remoteVolumes: Volume[] | undefined,
  preferLocal: boolean,
): Volume[] | undefined {
  if (!localVolumes && !remoteVolumes) return undefined;
  const byId = new Map<string, Volume>((remoteVolumes ?? []).map((v) => [v.id, v]));
  for (const lv of localVolumes ?? []) {
    const rv = byId.get(lv.id);
    if (!rv) {
      byId.set(lv.id, lv);
      continue;
    }
    const mergedChapters = mergeChaptersMeta(lv.chapters, rv.chapters);
    byId.set(lv.id, {
      ...(preferLocal ? { ...rv, ...lv } : { ...lv, ...rv }),
      ...(mergedChapters !== undefined ? { chapters: mergedChapters } : {}),
    });
  }
  return Array.from(byId.values());
}

export function mergeNovelMetadataForCloud(local: Novel, remote: Novel): Novel {
  const preferLocal = toEpochMs(local.lastEdited) >= toEpochMs(remote.lastEdited);
  const volumes = mergeVolumesMeta(local.volumes, remote.volumes, preferLocal);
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
