import { APP_LOCALES } from 'src/models/locale';
import type { CharacterSetting, Terminology, Translation } from 'src/models/novel';
import type { LocalizedMap } from 'src/models/localized-data';

function isTranslationEqual(
  a: Translation | null | undefined,
  b: Translation | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.translation === b.translation &&
    a.aiModelId === b.aiModelId &&
    a.language === b.language
  );
}

function isLocalizedTranslationMapEqual(
  a: LocalizedMap<Translation> | undefined,
  b: LocalizedMap<Translation> | undefined,
): boolean {
  if (a === b) return true;
  for (const locale of APP_LOCALES) {
    const slotA = a?.[locale];
    const slotB = b?.[locale];
    if (slotA === slotB) continue;
    if (!slotA || !slotB) return false;
    if (
      slotA.updatedAt !== slotB.updatedAt ||
      slotA.revision.counter !== slotB.revision.counter ||
      slotA.revision.actorId !== slotB.revision.actorId ||
      !isTranslationEqual(slotA.value, slotB.value)
    ) {
      return false;
    }
  }
  return true;
}

interface BaseNamedEntity {
  id: string;
  name: string;
  description?: string | undefined;
  translation: Translation;
  translationsByLanguage?: LocalizedMap<Translation> | undefined;
}

function isBaseNamedEntityEqual(a: BaseNamedEntity, b: BaseNamedEntity): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.description === b.description &&
    isTranslationEqual(a.translation, b.translation) &&
    isLocalizedTranslationMapEqual(a.translationsByLanguage, b.translationsByLanguage)
  );
}

function areArraysEqual<T>(
  prev: readonly T[],
  next: readonly T[],
  itemEqual: (a: T, b: T) => boolean,
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a !== b && !itemEqual(a, b)) return false;
  }
  return true;
}

function isAliasEqual(
  a: CharacterSetting['aliases'][number],
  b: CharacterSetting['aliases'][number],
): boolean {
  return (
    a.name === b.name &&
    isTranslationEqual(a.translation, b.translation) &&
    isLocalizedTranslationMapEqual(a.translationsByLanguage, b.translationsByLanguage)
  );
}

/** 判定两组术语列表在渲染与高亮依赖的字段上是否完全等价 */
export function areTerminologiesEqual(
  prev: readonly Terminology[],
  next: readonly Terminology[],
): boolean {
  return areArraysEqual(prev, next, isBaseNamedEntityEqual);
}

/** 判定两组角色设定（含别名与多语言槽）是否完全等价 */
export function areCharacterSettingsEqual(
  prev: readonly CharacterSetting[],
  next: readonly CharacterSetting[],
): boolean {
  return areArraysEqual(
    prev,
    next,
    (a, b) =>
      isBaseNamedEntityEqual(a, b) &&
      a.sex === b.sex &&
      a.speakingStyle === b.speakingStyle &&
      areArraysEqual(a.aliases, b.aliases, isAliasEqual),
  );
}
