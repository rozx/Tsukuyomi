import type { AppLocale } from 'src/models/locale';
import type { Paragraph } from 'src/models/novel';
import type { ParagraphTranslationEdit } from 'src/services/localization/paragraph-edit';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { generateShortId } from 'src/utils/id-generator';

/**
 * 基底 · 把「这一段的译文改成这样」变成一条写入。提交译文与批量替换译文用的是同一个函数。
 */

export interface TranslationWriteOptions {
  /**
   * append：追加为新版本并选用，旧版本保留。
   * overwrite：就地改写当前选用的版本；这一段还没有选用的版本时改为追加。
   */
  mode: 'append' | 'overwrite';
  language: AppLocale;
  /** 追加的新版本记在哪个模型名下 */
  modelId: string;
  /** 就地改写时要求段落选用的仍是现在这个版本，否则写入被拒绝 */
  guardSelection?: boolean;
}

export function buildTranslationEdit(
  paragraph: Paragraph,
  text: string,
  options: TranslationWriteOptions,
): ParagraphTranslationEdit {
  const target = { paragraphId: paragraph.id, originalText: paragraph.text };
  const selected =
    options.mode === 'overwrite' ? getLanguageTranslation(paragraph, options.language) : undefined;
  if (selected) {
    return {
      ...target,
      type: 'update',
      translationId: selected.id,
      text,
      ...(options.guardSelection ? { expectedSelectedTranslationId: selected.id } : {}),
    };
  }
  return {
    ...target,
    type: 'append',
    translation: {
      id: generateShortId(),
      translation: text,
      aiModelId: options.modelId,
      language: options.language,
    },
    selectNew: true,
  };
}
