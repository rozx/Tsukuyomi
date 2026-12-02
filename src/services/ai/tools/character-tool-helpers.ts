import type { AppLocale } from 'src/models/locale';
import type { CharacterSetting } from 'src/models/novel';
import { describeCharacter } from 'src/services/agent-base/worldbuilding/entities';
import { LocalizedError } from 'src/utils/localized-error';
import type { ToolContext } from './types';

/**
 * 将 `CharacterSetting` 序列化为工具返回给 AI 的扁平 JSON 结构。
 * 所有 character* 工具的响应都使用这同一套字段命名（snake_case）；
 * 目标语言的译名与别名由基底（agent-base/worldbuilding/entities）选取。
 */
export function serializeCharacterForTool(char: CharacterSetting, language: AppLocale = 'zh-CN') {
  const view = describeCharacter(char, language);
  return {
    id: view.id,
    name: view.name,
    translation: view.translation,
    sex: view.sex,
    description: view.description,
    speaking_style: view.speakingStyle,
    aliases: view.aliases,
  };
}

/**
 * update_character / delete_character handler 的共用前置：
 * 从 context 读取 bookId / onAction / 执行语言，从参数读取 character_id，缺失则抛错。
 */
export function characterEditContext(args: Record<string, unknown>, context: ToolContext) {
  const { bookId, onAction } = context;
  if (!bookId) {
    throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
  }
  const character_id = args.character_id;
  if (typeof character_id !== 'string' || !character_id) {
    throw new LocalizedError('CHARACTER_ID_REQUIRED', 'aiEntityFeedback.characterIdRequired');
  }
  return {
    bookId,
    onAction,
    character_id,
    language: context.languages?.targetLanguage ?? 'zh-CN',
  };
}
