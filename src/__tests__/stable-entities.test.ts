import { describe, expect, it } from 'vitest';
import {
  areCharacterSettingsEqual,
  areTerminologiesEqual,
} from '../composables/book-details/stable-entities';
import type { CharacterSetting, Terminology } from '../models/novel';

function makeTerm(overrides: Partial<Terminology> = {}): Terminology {
  return {
    id: 't1',
    name: '月詠',
    translation: { id: 'tr1', translation: '月咏', aiModelId: 'm1', language: 'zh-CN' },
    description: '书灵',
    ...overrides,
  };
}

function makeCharacter(overrides: Partial<CharacterSetting> = {}): CharacterSetting {
  return {
    id: 'c1',
    name: 'アリス',
    sex: 'female',
    translation: { id: 'ct1', translation: '爱丽丝', aiModelId: 'm1', language: 'zh-CN' },
    description: '主角',
    speakingStyle: '礼貌',
    aliases: [
      {
        name: 'アリ',
        translation: { id: 'at1', translation: '爱莉', aiModelId: 'm1', language: 'zh-CN' },
      },
    ],
    ...overrides,
  };
}

describe('P2 术语与角色设定结构稳定性判定', () => {
  it('反序列化产生的新数组实例在内容未变时判为相等，任意字段改变时判为不等', () => {
    const prevTerms = [makeTerm()];
    const clonedTerms = structuredClone(prevTerms);
    expect(areTerminologiesEqual(prevTerms, clonedTerms)).toBe(true);

    expect(
      areTerminologiesEqual(prevTerms, [
        makeTerm({
          translation: { id: 'tr1', translation: '月咏改', aiModelId: 'm1', language: 'zh-CN' },
        }),
      ]),
    ).toBe(false);
    expect(areTerminologiesEqual(prevTerms, [makeTerm({ description: '修改说明' })])).toBe(false);
    expect(areTerminologiesEqual(prevTerms, [])).toBe(false);
  });

  it('角色设定及其别名内容未变时判为相等，别名/译名/多语言槽变化时判为不等', () => {
    const prevChars = [makeCharacter()];
    const clonedChars = structuredClone(prevChars);
    expect(areCharacterSettingsEqual(prevChars, clonedChars)).toBe(true);

    const aliasChanged = structuredClone(prevChars);
    aliasChanged[0]!.aliases[0]!.translation.translation = '小爱';
    expect(areCharacterSettingsEqual(prevChars, aliasChanged)).toBe(false);

    const langSlotChanged = structuredClone(prevChars);
    langSlotChanged[0]!.translationsByLanguage = {
      'en-US': {
        value: { id: 'en1', translation: 'Alice', aiModelId: 'm1', language: 'en-US' },
        revision: { counter: 1, actorId: 'a' },
        updatedAt: 1,
      },
    };
    expect(areCharacterSettingsEqual(prevChars, langSlotChanged)).toBe(false);
  });
});
