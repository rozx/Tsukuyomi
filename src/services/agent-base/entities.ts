import { cloneDeep } from 'lodash';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, CharacterSetting, Novel, Terminology } from 'src/models/novel';
import { CharacterSettingService } from 'src/services/character-setting-service';
import { getNameTranslation } from 'src/services/localization/selection';
import { TerminologyService } from 'src/services/terminology-service';
import { useBooksStore } from 'src/stores/books';
import { LocalizedError } from 'src/utils/localized-error';
import { ensureChapterContentLoaded, getChapterContentText } from 'src/utils/novel-utils';
import { findUniqueCharactersInText, findUniqueTermsInText } from 'src/utils/text-matcher';
import { matchByKeywords } from './keyword-match';

/**
 * 基底 · 术语与角色：补丁的规范化与校验、查找、关键词 / 章节筛选、新增、更新与删除。
 * 站内 Agent 的工具（create_term / update_character 等）与外部 Agent（MCP）的工具
 * （upsert_terms / list_characters 等）都走这里；两边只在参数写法、各自的默认值
 * （单条还是批量、空译名是清除还是保留）与结果的呈现上不同。
 * 重名、与术语 / 角色互相冲突、译名标点规范化由存储层（TerminologyService /
 * CharacterSettingService）负责，这里不重复。
 */

export type EntityKind = 'term' | 'character';
export interface EntityByKind {
  term: Terminology;
  character: CharacterSetting;
}
export type CharacterSex = 'male' | 'female' | 'other';

const SEXES: readonly unknown[] = ['male', 'female', 'other'];

// ---------------------------------------------------------------------------
// 呈现：目标语言下的名称、译名与别名
// ---------------------------------------------------------------------------

export interface AliasView {
  id?: string;
  name: string;
  translation: string;
}

export interface TermView {
  id: string;
  name: string;
  /** 目标语言的译名；没有时为空字符串 */
  translation: string;
  description?: string;
}

export interface CharacterView extends TermView {
  sex?: CharacterSex;
  speakingStyle?: string;
  aliases: AliasView[];
}

const translationIn = (owner: Parameters<typeof getNameTranslation>[0], language: AppLocale) =>
  getNameTranslation(owner, language)?.translation ?? '';

export function describeTerm(term: Terminology, language: AppLocale): TermView {
  return {
    id: term.id,
    name: term.name,
    translation: translationIn(term, language),
    ...(term.description !== undefined ? { description: term.description } : {}),
  };
}

/** 旧数据里别名列表可能缺失、条目可能残缺：缺失按空处理，没有名称的条目略过 */
export function describeCharacter(char: CharacterSetting, language: AppLocale): CharacterView {
  const aliases = Array.isArray(char.aliases) ? char.aliases : [];
  return {
    id: char.id,
    name: typeof char.name === 'string' ? char.name : '',
    translation: translationIn(char, language),
    ...(char.sex ? { sex: char.sex } : {}),
    ...(char.description !== undefined ? { description: char.description } : {}),
    ...(char.speakingStyle !== undefined ? { speakingStyle: char.speakingStyle } : {}),
    aliases: aliases
      .filter((alias) => Boolean(alias) && typeof alias.name === 'string' && alias.name.length > 0)
      .map((alias) => ({
        ...(alias.id ? { id: alias.id } : {}),
        name: alias.name,
        translation: translationIn(alias, language),
      })),
  };
}

// ---------------------------------------------------------------------------
// 补丁的规范化与校验
// ---------------------------------------------------------------------------

/** 工具参数里读出的原始值（各适配层把自己的参数名对应到这些字段） */
export interface EntityPatchInput {
  name?: unknown;
  translation?: unknown;
  description?: unknown;
  sex?: unknown;
  speakingStyle?: unknown;
  /** 整体替换别名列表 */
  aliases?: unknown;
  /** 在已有别名上追加；名称已存在的改写它的译名 */
  appendAliases?: unknown;
}

/** 别名的写入内容：不带 translation 表示沿用已有译名 */
export interface AliasPatch {
  id?: string;
  name: string;
  translation?: string;
}

/** 规范化之后的补丁：没有给的字段不出现（保留原值） */
export interface EntityPatch {
  name?: string;
  /** 空字符串表示清除目标语言的译名 */
  translation?: string;
  /** 空字符串表示清除 */
  description?: string;
  sex?: CharacterSex;
  /** 空字符串表示清除 */
  speakingStyle?: string;
  aliases?: AliasPatch[];
  appendAliases?: AliasPatch[];
}

export type EntityPatchIssue =
  | 'NAME_BLANK'
  | 'TRANSLATION_BLANK'
  | 'CREATE_FIELDS_REQUIRED'
  | 'SEX_INVALID'
  | 'ALIAS_INVALID';

export interface EntityPatchOptions {
  /**
   * 译名给了空字符串时：clear 清除目标语言的译名（别名同样可以清除）；
   * keep 视为没给、保留原译名（别名的译名则必须有内容）。
   */
  emptyTranslation: 'clear' | 'keep';
  /** 新建：名称与译名都必须有内容 */
  create?: boolean;
}

export type EntityPatchResult =
  | { ok: true; patch: EntityPatch }
  | { ok: false; issue: EntityPatchIssue };

function normalizeAliases(
  raw: unknown,
  options: EntityPatchOptions,
): AliasPatch[] | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) return null;
  const aliases: AliasPatch[] = [];
  for (const item of raw as unknown[]) {
    if (!item || typeof item !== 'object') return null;
    const { id, name, translation } = item as Record<string, unknown>;
    if (typeof name !== 'string' || !name.trim() || typeof translation !== 'string') return null;
    const text = translation.trim();
    if (!text && options.emptyTranslation !== 'clear') return null;
    aliases.push({
      ...(typeof id === 'string' && id ? { id } : {}),
      name: name.trim(),
      translation: text,
    });
  }
  return aliases;
}

/**
 * 把工具参数规范化成补丁并校验，两边用同一套规则：
 * - 各字段去掉首尾空白；说明、口吻给空白表示清除
 * - 名称给了却是空白算错误；译名只有空白算错误，空字符串按 emptyTranslation 处理
 * - 性别只接受 male / female / other（没给、null、空字符串视为没给）
 * - 别名的名称不能是空白、译名必须是字符串，不合格时整项拒绝而不是悄悄丢掉
 * 术语只取名称、译名与说明。校验顺序：名称、译名、性别、别名。
 */
export function normalizeEntityPatch(
  kind: EntityKind,
  input: EntityPatchInput,
  options: EntityPatchOptions,
): EntityPatchResult {
  const patch: EntityPatch = {};
  const fail = (issue: EntityPatchIssue): EntityPatchResult => ({ ok: false, issue });
  const identityIssue = (issue: EntityPatchIssue) =>
    fail(options.create ? 'CREATE_FIELDS_REQUIRED' : issue);

  if (typeof input.name === 'string') {
    const name = input.name.trim();
    if (!name) return identityIssue('NAME_BLANK');
    patch.name = name;
  }
  if (typeof input.translation === 'string') {
    const translation = input.translation.trim();
    if (translation) patch.translation = translation;
    else if (input.translation !== '') return identityIssue('TRANSLATION_BLANK');
    else if (options.emptyTranslation === 'clear') patch.translation = '';
  }
  if (options.create && (!patch.name || !patch.translation)) {
    return fail('CREATE_FIELDS_REQUIRED');
  }
  if (typeof input.description === 'string') patch.description = input.description.trim();
  if (kind === 'term') return { ok: true, patch };

  if (input.sex !== undefined && input.sex !== null && input.sex !== '') {
    if (!SEXES.includes(input.sex)) return fail('SEX_INVALID');
    patch.sex = input.sex as CharacterSex;
  }
  if (typeof input.speakingStyle === 'string') patch.speakingStyle = input.speakingStyle.trim();
  for (const key of ['aliases', 'appendAliases'] as const) {
    const aliases = normalizeAliases(input[key], options);
    if (aliases === null) return fail('ALIAS_INVALID');
    if (aliases !== undefined) patch[key] = aliases;
  }
  return { ok: true, patch };
}

// ---------------------------------------------------------------------------
// 查找与筛选
// ---------------------------------------------------------------------------

export type EntityLookup<T> =
  | { status: 'found'; entity: T }
  /** 给了 id 但没有这个条目 */
  | { status: 'missing-id' }
  /** 按名称找到不止一个 */
  | { status: 'ambiguous' }
  | { status: 'none' };

/**
 * 找出一个已有条目。给了 id 就只按 id 找：按「id 或名称」一起找时，名称撞上排在前面的
 * 另一个条目，会把内容写到那个条目上；id 找不到也不退回按名称匹配。
 * 没给 id 时按名称精确匹配，同名的条目不止一个时不猜。
 */
export function findEntity<T extends { id: string; name: string }>(
  entries: readonly T[],
  ref: { id?: string | undefined; name?: string | undefined },
): EntityLookup<T> {
  if (ref.id) {
    const entity = entries.find((entry) => entry.id === ref.id);
    return entity ? { status: 'found', entity } : { status: 'missing-id' };
  }
  if (!ref.name) return { status: 'none' };
  const matches = entries.filter((entry) => entry.name === ref.name);
  if (matches.length > 1) return { status: 'ambiguous' };
  return matches[0] ? { status: 'found', entity: matches[0] } : { status: 'none' };
}

export interface EntitySearchOptions {
  /** 译名取哪种语言 */
  language: AppLocale;
  /** 写法略有出入也算命中，最接近的排在前面（默认 false） */
  fuzzy?: boolean;
  /** 只在有译名的条目里找，并且不看原名与说明（默认 false） */
  translationOnly?: boolean;
}

function searchTexts(
  kind: EntityKind,
  entity: Terminology | CharacterSetting,
  options: EntitySearchOptions,
): string[] {
  if (kind === 'term') {
    const view = describeTerm(entity, options.language);
    return options.translationOnly
      ? [view.translation]
      : [view.name, view.translation, view.description ?? ''];
  }
  const view = describeCharacter(entity as CharacterSetting, options.language);
  const aliasTexts = view.aliases.flatMap((alias) => [alias.name, alias.translation]);
  return options.translationOnly
    ? [view.translation, ...aliasTexts]
    : [view.name, view.translation, view.description ?? '', ...aliasTexts];
}

/**
 * 按关键词筛选术语 / 角色，任一关键词命中即算；没有有效关键词时返回全部。
 * 匹配名称、译名与说明，角色还匹配别名及其译名。精确匹配保持原有顺序。
 */
export function searchEntities<K extends EntityKind>(
  kind: K,
  entities: readonly EntityByKind[K][],
  keywords: readonly string[],
  options: EntitySearchOptions,
): EntityByKind[K][] {
  const candidates = options.translationOnly
    ? entities.filter((entity) => translationIn(entity, options.language))
    : entities;
  return matchByKeywords(candidates, (entity) => searchTexts(kind, entity, options), keywords, {
    fuzzy: options.fuzzy === true,
  });
}

function findChapter(book: Novel, chapterId: string): Chapter | undefined {
  for (const volume of book.volumes ?? []) {
    const chapter = (volume.chapters ?? []).find((entry) => entry.id === chapterId);
    if (chapter) return chapter;
  }
  return undefined;
}

/** 在某一章原文里出现的术语 / 角色；章节不存在或没有正文时为空 */
export async function entitiesInChapter<K extends EntityKind>(
  kind: K,
  book: Novel,
  chapterId: string,
): Promise<EntityByKind[K][]> {
  const chapter = findChapter(book, chapterId);
  if (!chapter) return [];
  const text = getChapterContentText(await ensureChapterContentLoaded(chapter));
  if (!text) return [];
  const found =
    kind === 'term'
      ? findUniqueTermsInText(text, book.terminologies ?? [])
      : findUniqueCharactersInText(text, book.characterSettings ?? []);
  return found as EntityByKind[K][];
}

// ---------------------------------------------------------------------------
// 写入与删除
// ---------------------------------------------------------------------------

export type EntityWriteIssue =
  | EntityPatchIssue
  /** 更新必须给 id；新增或更新时 id 与名称至少给一个 */
  | 'TARGET_REQUIRED'
  | 'ID_NOT_FOUND'
  | 'NAME_AMBIGUOUS'
  /** 写入之后在书里读不到这个条目 */
  | 'WRITE_REJECTED';

export type EntityWriteResult<E> =
  | {
      ok: true;
      /** 写入之后存储里的条目 */
      entity: E;
      action: 'created' | 'updated';
      /** 更新之前的副本（撤销用） */
      previous?: E;
    }
  | { ok: false; issue: EntityWriteIssue };

export interface EntityWriteRequest {
  /** 已有条目的 id；给了就只按它找 */
  id?: string | undefined;
  input: EntityPatchInput;
}

export interface EntityWriteOptions {
  /**
   * create 只新建（重名由存储层报冲突）；update 必须按 id 找到已有条目；
   * upsert 给了 id 按 id、否则按名称找，都没匹配上就新建。
   */
  mode: 'create' | 'update' | 'upsert';
  emptyTranslation: EntityPatchOptions['emptyTranslation'];
}

function requireBook(bookId: string): Novel {
  const book = useBooksStore().getBookById(bookId);
  if (!book) {
    throw new LocalizedError('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', { id: bookId });
  }
  return book;
}

function entitiesOf<K extends EntityKind>(kind: K, book: Novel | undefined): EntityByKind[K][] {
  return ((kind === 'term' ? book?.terminologies : book?.characterSettings) ??
    []) as EntityByKind[K][];
}

/**
 * 算出要写入的别名列表。aliases 整体替换；appendAliases 在此基础上（没给 aliases 时
 * 在已有别名上）追加，名称已存在的改写它的译名。返回 undefined 表示别名不变。
 * 沿用的已有别名只带 id、不带译名，保留它在其他语言下的译名。
 */
function resolveAliasUpdate(
  existing: CharacterSetting | undefined,
  replace: AliasPatch[] | undefined,
  append: AliasPatch[] | undefined,
): AliasPatch[] | undefined {
  if (!append || append.length === 0) return replace;
  const merged: AliasPatch[] =
    replace ??
    (existing?.aliases ?? []).map((alias) => ({
      ...(alias.id ? { id: alias.id } : {}),
      name: alias.name,
    }));
  for (const alias of append) {
    const index = merged.findIndex((entry) => entry.name === alias.name);
    if (index < 0) merged.push(alias);
    else if (alias.translation !== undefined) {
      merged[index] = { ...merged[index]!, translation: alias.translation };
    }
  }
  return merged;
}

async function persist(
  kind: EntityKind,
  bookId: string,
  language: AppLocale,
  existing: Terminology | CharacterSetting | undefined,
  patch: EntityPatch,
): Promise<{ id: string }> {
  const shared = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.translation !== undefined ? { translation: patch.translation } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
  };
  if (kind === 'term') {
    return existing
      ? TerminologyService.updateTerminology(bookId, existing.id, shared, language)
      : TerminologyService.addTerminology(bookId, { ...shared, name: patch.name! }, language);
  }
  const aliases = resolveAliasUpdate(
    existing as CharacterSetting | undefined,
    patch.aliases,
    patch.appendAliases,
  );
  const fields = {
    ...shared,
    ...(patch.sex !== undefined ? { sex: patch.sex } : {}),
    ...(patch.speakingStyle !== undefined ? { speakingStyle: patch.speakingStyle } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
  };
  return existing
    ? CharacterSettingService.updateCharacterSetting(bookId, existing.id, fields, language)
    : CharacterSettingService.addCharacterSetting(
        bookId,
        { ...fields, name: patch.name! },
        language,
      );
}

/**
 * 新增或按补丁更新一个术语 / 角色：先校验补丁，再找目标，最后写入。
 * 更新时省略的字段保留原值；新建时名称与译名都必须给。
 * 校验与查找的问题以 issue 返回；存储层的拒绝（重名、与术语 / 角色冲突、书不存在等）
 * 照常抛出 LocalizedError。
 */
export async function writeEntity<K extends EntityKind>(
  kind: K,
  bookId: string,
  language: AppLocale,
  request: EntityWriteRequest,
  options: EntityWriteOptions,
): Promise<EntityWriteResult<EntityByKind[K]>> {
  const normalized = normalizeEntityPatch(kind, request.input, {
    emptyTranslation: options.emptyTranslation,
    create: options.mode === 'create',
  });
  if (!normalized.ok) return normalized;
  const { patch } = normalized;

  let existing: EntityByKind[K] | undefined;
  if (options.mode !== 'create') {
    const id = typeof request.id === 'string' ? request.id.trim() : '';
    if (!id && (options.mode === 'update' || !patch.name)) {
      return { ok: false, issue: 'TARGET_REQUIRED' };
    }
    const found = findEntity(
      entitiesOf(kind, requireBook(bookId)),
      id ? { id } : { name: patch.name },
    );
    if (found.status === 'missing-id') return { ok: false, issue: 'ID_NOT_FOUND' };
    if (found.status === 'ambiguous') return { ok: false, issue: 'NAME_AMBIGUOUS' };
    if (found.status === 'found') existing = found.entity;
  }
  if (!existing && (!patch.name || !patch.translation)) {
    return { ok: false, issue: 'CREATE_FIELDS_REQUIRED' };
  }

  const previous = existing ? cloneDeep(existing) : undefined;
  const saved = await persist(kind, bookId, language, existing, patch);
  // 各语言的译名槽由存储层的事务生成：返回的是写入之后存储里的条目
  const entity = entitiesOf(kind, useBooksStore().getBookById(bookId)).find(
    (entry) => entry.id === saved.id,
  );
  if (!entity) return { ok: false, issue: 'WRITE_REJECTED' };
  return {
    ok: true,
    entity,
    action: existing ? 'updated' : 'created',
    ...(previous ? { previous } : {}),
  };
}

export type EntityDeleteResult<E> =
  /** previous 是删除之前的副本（撤销用） */
  { ok: true; previous: E } | { ok: false; issue: 'ID_NOT_FOUND' };

/** 按 id 删除一个术语 / 角色；已有译文不受影响 */
export async function deleteEntity<K extends EntityKind>(
  kind: K,
  bookId: string,
  id: string,
): Promise<EntityDeleteResult<EntityByKind[K]>> {
  const existing = entitiesOf(kind, requireBook(bookId)).find((entry) => entry.id === id);
  if (!existing) return { ok: false, issue: 'ID_NOT_FOUND' };
  const previous = cloneDeep(existing);
  if (kind === 'term') await TerminologyService.deleteTerminology(bookId, id);
  else await CharacterSettingService.deleteCharacterSetting(bookId, id);
  return { ok: true, previous };
}
