import { v5 } from 'uuid';
import type { AppLocale } from 'src/models/locale';
import type { Alias, CharacterSetting, Terminology } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
import { normalizeNameTranslations } from 'src/services/localization/normalize';
import { legacyRevision } from 'src/services/localization/revision';
import { getNameTranslation } from 'src/services/localization/selection';
import { canonicalStringify } from 'src/utils/canonical-json';
import { refreshBookKeepingOpenChapter } from '../library/book-access';
import { deleteEntity } from './entities';
import type { EntityByKind } from './entities';

/**
 * 基底 · 撤销对术语 / 角色的操作。站内工具上报的操作（创建、更新、删除）在界面上可以撤销：
 * 更新的撤销只把那次操作改过的字段改回去（之后别的编辑保留），删除的撤销按显式身份把整条
 * 恢复回来。工具一侧只负责从操作记录里取出范围与前后内容。
 * 界面上手动的编辑、批量删除与导入的撤销是把条目整条恢复成操作之前的快照。
 * 这里的每个操作写入之后都会刷新书库，调用方不用再读一遍。
 */

const RESTORE_NAMESPACE = 'ec7292ea-d584-5bd0-bf2f-8f04c9138121';

export type RestorableEntityKind = 'term' | 'character';

type Owner = Terminology | CharacterSetting | Alias;

function revertOwner<T extends Owner>(current: T, before: T, after: T, language: AppLocale): T {
  const desired = { ...current };
  // 只恢复本操作实际改过的共享字段，未改过的字段保留之后的编辑。
  const fields = ['name', 'description', 'sex', 'speakingStyle'] as const;
  for (const field of fields) {
    const old = (before as unknown as Record<string, unknown>)[field];
    if (
      canonicalStringify(old ?? null) !==
      canonicalStringify((after as unknown as Record<string, unknown>)[field] ?? null)
    ) {
      (desired as unknown as Record<string, unknown>)[field] = old;
    }
  }
  const oldValue = getNameTranslation(before, language) ?? null;
  const newValue = getNameTranslation(after, language) ?? null;
  if (canonicalStringify(oldValue) !== canonicalStringify(newValue)) {
    desired.translationsByLanguage = {
      ...current.translationsByLanguage,
      [language]: {
        ...(current.translationsByLanguage?.[language] ?? {
          revision: legacyRevision(oldValue),
          updatedAt: 0,
        }),
        value: oldValue,
      },
    };
  }
  return normalizeNameTranslations(desired, 0);
}

function revertAliases(
  current: CharacterSetting,
  before: CharacterSetting,
  after: CharacterSetting,
  language: AppLocale,
  bookId: string,
  operationId: string,
): Alias[] {
  const oldById = new Map(before.aliases.map((alias) => [alias.id, alias]));
  const afterById = new Map(after.aliases.map((alias) => [alias.id, alias]));
  const result = current.aliases
    .filter((alias) => !(afterById.has(alias.id) && !oldById.has(alias.id)))
    .map((alias) => {
      const old = oldById.get(alias.id);
      const changed = afterById.get(alias.id);
      return old && changed ? revertOwner(alias, old, changed, language) : alias;
    });
  for (const alias of before.aliases) {
    if (afterById.has(alias.id)) continue;
    // 明确撤销别名删除使用新身份；同一回调重试不会再分配另一身份。
    const id = v5(
      canonicalStringify([bookId, current.id, alias.id, operationId]),
      RESTORE_NAMESPACE,
    );
    if (!result.some((value) => value.id === id)) result.push({ ...alias, id });
  }
  return result;
}

/** 撤销删除：按显式身份把整条术语 / 角色恢复回书里（同一 operationId 重试不会重复恢复） */
export async function restoreDeletedEntity(
  bookId: string,
  kind: RestorableEntityKind,
  entity: Terminology | CharacterSetting,
  operationId: string,
): Promise<void> {
  await BookService.restoreEntity(bookId, kind, entity, operationId);
  await refreshBookKeepingOpenChapter(bookId);
}

/**
 * 把一批术语 / 角色整条恢复成快照里的样子，一次写入：还在书里的条目整条改回去，已经不在的
 * 恢复回来（撤销界面上的编辑、批量删除，以及导入时的覆盖）。与撤销删除一样按显式身份恢复，
 * 同一 operationId 重试不会重复恢复；没有快照时不写入。
 */
export async function restoreEntitySnapshots<K extends RestorableEntityKind>(
  bookId: string,
  kind: K,
  snapshots: readonly EntityByKind[K][],
  operationId: string,
): Promise<void> {
  if (snapshots.length === 0) return;
  await BookService.restoreEntities(
    bookId,
    kind === 'term'
      ? { terminologies: [...snapshots] }
      : { characterSettings: [...snapshots] as CharacterSetting[] },
    operationId,
  );
  await refreshBookKeepingOpenChapter(bookId);
}

/**
 * 撤销一次导入（importEntities 的结果）：删掉导入时新增、现在还在书里的条目，
 * 再把被覆盖的条目整条恢复成导入之前的样子。
 */
export async function revertEntityImport<K extends RestorableEntityKind>(
  bookId: string,
  kind: K,
  imported: {
    addedIds: readonly string[];
    updatedBefore: readonly EntityByKind[K][];
  },
  operationId: string,
): Promise<void> {
  // 新增的条目之后被用户自己删掉了（ID_NOT_FOUND）就不用再删
  for (const id of imported.addedIds) await deleteEntity(kind, bookId, id);
  await restoreEntitySnapshots(bookId, kind, imported.updatedBefore, operationId);
}

export type EntityRevertResult =
  | { ok: true }
  | { ok: false; reason: 'BOOK_MISSING' | 'ENTITY_DELETED' };

/**
 * 撤销一次单语言更新：对比那次操作前后的内容，只把它改过的字段与该语言的译名改回去；
 * 角色的别名同样逐条对比，被那次操作删掉的别名以新身份恢复。
 */
export async function revertEntityUpdate(params: {
  bookId: string;
  kind: RestorableEntityKind;
  /** 那次操作之前的内容 */
  before: Terminology | CharacterSetting;
  /** 那次操作之后的内容 */
  after: Terminology | CharacterSetting;
  /** 那次操作所用的目标语言 */
  language: AppLocale;
  operationId: string;
}): Promise<EntityRevertResult> {
  const { bookId, kind, before, after, language, operationId } = params;
  const book = await BookService.getBookById(bookId);
  if (!book) return { ok: false, reason: 'BOOK_MISSING' };
  if (kind === 'term') {
    const current = book.terminologies?.find((entity) => entity.id === after.id);
    if (!current) return { ok: false, reason: 'ENTITY_DELETED' };
    const desired = revertOwner(current, before as Terminology, after as Terminology, language);
    await BookService.editEntities(
      book,
      {
        terminologies: book.terminologies!.map((entity) =>
          entity.id === desired.id ? desired : entity,
        ),
      },
      language,
    );
    await refreshBookKeepingOpenChapter(bookId);
    return { ok: true };
  }
  const current = book.characterSettings?.find((entity) => entity.id === after.id);
  if (!current) return { ok: false, reason: 'ENTITY_DELETED' };
  const desired = revertOwner(
    current,
    before as CharacterSetting,
    after as CharacterSetting,
    language,
  );
  desired.aliases = revertAliases(
    current,
    before as CharacterSetting,
    after as CharacterSetting,
    language,
    bookId,
    operationId,
  );
  await BookService.editEntities(
    book,
    {
      characterSettings: book.characterSettings!.map((entity) =>
        entity.id === desired.id ? desired : entity,
      ),
    },
    language,
  );
  await refreshBookKeepingOpenChapter(bookId);
  return { ok: true };
}
