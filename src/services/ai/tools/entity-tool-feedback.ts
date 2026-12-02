import type { EntityKind, EntityWriteIssue } from 'src/services/agent-base/worldbuilding/entities';
import { LocalizedError } from 'src/utils/localized-error';

/**
 * 把基底（agent-base/worldbuilding/entities）校验 / 查找没通过的原因写成站内工具的错误：
 * 错误码与说明沿用各工具原有的写法，由工具调用方统一包装成错误 JSON。
 */
export function entityIssueError(
  kind: EntityKind,
  issue: EntityWriteIssue,
  id: string | undefined,
): LocalizedError {
  const term = kind === 'term';
  switch (issue) {
    case 'CREATE_FIELDS_REQUIRED':
      return term
        ? new LocalizedError('TERM_FIELDS_REQUIRED', 'aiEntityFeedback.termNameAndTranslation')
        : new LocalizedError(
            'CHARACTER_FIELDS_REQUIRED',
            'aiEntityFeedback.characterNameAndTranslation',
          );
    case 'NAME_BLANK':
      return term
        ? new LocalizedError('TERM_NAME_REQUIRED', 'aiEntityFeedback.termNameRequired')
        : new LocalizedError('CHARACTER_NAME_REQUIRED', 'aiEntityFeedback.characterNameRequired');
    case 'TRANSLATION_BLANK':
      return term
        ? new LocalizedError(
            'TERM_TRANSLATION_REQUIRED',
            'aiEntityFeedback.termTranslationRequired',
          )
        : new LocalizedError(
            'CHARACTER_TRANSLATION_REQUIRED',
            'aiEntityFeedback.characterTranslationRequired',
          );
    case 'SEX_INVALID':
      return new LocalizedError('CHARACTER_SEX_INVALID', 'aiEntityFeedback.characterSexInvalid');
    case 'ALIAS_INVALID':
      return new LocalizedError('ALIAS_INVALID', 'aiEntityFeedback.aliasInvalid');
    case 'TARGET_REQUIRED':
      return term
        ? new LocalizedError('TERM_ID_REQUIRED', 'aiEntityFeedback.termIdRequired')
        : new LocalizedError('CHARACTER_ID_REQUIRED', 'aiEntityFeedback.characterIdRequired');
    case 'ID_NOT_FOUND':
      return term
        ? new LocalizedError('TERM_NOT_FOUND', 'aiEntityFeedback.termMissing', { id: id ?? '' })
        : new LocalizedError('CHARACTER_NOT_FOUND', 'aiEntityFeedback.characterMissing', {
            id: id ?? '',
          });
    case 'NAME_AMBIGUOUS':
      return term
        ? new LocalizedError('AMBIGUOUS_TERM_NAME', 'aiEntityFeedback.ambiguousTerm')
        : new LocalizedError('AMBIGUOUS_CHARACTER_NAME', 'aiEntityFeedback.ambiguousCharacter');
    case 'WRITE_REJECTED':
      return term
        ? new LocalizedError('TERM_WRITE_REJECTED', 'aiEntityFeedback.termWriteRejected')
        : new LocalizedError('CHARACTER_WRITE_REJECTED', 'aiEntityFeedback.characterWriteRejected');
  }
}
