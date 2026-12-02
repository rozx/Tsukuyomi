import type { MessageKey } from 'src/i18n/types';
import { deleteEntity } from 'src/services/agent-base/worldbuilding/entities';
import type {
  EntityImportIssue,
  EntityKind,
  EntityWriteIssue,
} from 'src/services/agent-base/worldbuilding/entities';
import type { MemorySaveResult } from 'src/services/agent-base/worldbuilding/memories';
import { LocalizedError } from 'src/utils/localized-error';

/**
 * 界面上手动改术语 / 角色 / 记忆：改动都经由基底（agent-base），与 Agent 的工具遵守同一套规则。
 * 这里是面板一侧共用的部分——手动编辑的写入约定、把基底没通过的原因换成界面文字、撤销新建。
 */

/** 手动编辑的写入约定：空译名即清除、新建可以先不给译名、按书当前的目标语言写入 */
export const MANUAL_ENTITY_WRITE = {
  emptyTranslation: 'clear',
  translationOptional: true,
  followsBookLanguage: true,
} as const;

/**
 * 术语 / 角色写入没通过的原因对应的界面文字。
 * 返回 null 的原因在面板上不会出现（面板总是按 id 更新、新建只要名称）或没有更具体的说法，
 * 由调用方显示各自的兜底说明。
 */
export function entityIssueMessageKey(
  kind: EntityKind,
  issue: EntityWriteIssue,
): MessageKey | null {
  const term = kind === 'term';
  switch (issue) {
    case 'NAME_BLANK':
      return term ? 'panelUi.termNameRequired' : 'panelUi.characterNameRequired';
    case 'TRANSLATION_BLANK':
      return 'panelUi.translationBlank';
    case 'SEX_INVALID':
      return 'panelUi.sexInvalid';
    case 'ALIAS_INVALID':
      return 'panelUi.aliasInvalid';
    case 'ID_NOT_FOUND':
      return term ? 'panelUi.termMissing' : 'panelUi.characterMissing';
    case 'CREATE_FIELDS_REQUIRED':
    case 'TARGET_REQUIRED':
    case 'NAME_AMBIGUOUS':
    case 'WRITE_REJECTED':
      return null;
  }
}

/** 整批导入没通过的原因对应的界面文字（importSexInvalid / importAliasInvalid 带 {name}） */
export function entityImportIssueMessageKey(issue: EntityImportIssue): MessageKey {
  switch (issue) {
    case 'NAME_BLANK':
      return 'panelUi.importNameBlank';
    case 'SEX_INVALID':
      return 'panelUi.importSexInvalid';
    case 'ALIAS_INVALID':
      return 'panelUi.importAliasInvalid';
  }
}

/** 记忆保存 / 删除没通过的原因对应的界面文字；null 的含义同 entityIssueMessageKey */
export function memoryIssueMessageKey(
  reason: Extract<MemorySaveResult, { ok: false }>['reason'],
): MessageKey | null {
  switch (reason) {
    case 'CONTENT_REQUIRED':
      return 'memoryUi.contentRequired';
    case 'SUMMARY_REQUIRED':
      return 'memoryUi.summaryRequired';
    case 'NOT_FOUND':
      return 'memoryUi.memoryMissing';
    case 'ID_REQUIRED':
      return null;
  }
}

/** 撤销新建：把那一条删掉；它已经不在书里时与以前一样算撤销失败 */
export async function undoEntityCreate(kind: EntityKind, bookId: string, id: string) {
  const result = await deleteEntity(kind, bookId, id);
  if (result.ok) return;
  throw kind === 'term'
    ? new LocalizedError('TERM_NOT_FOUND', 'aiEntityFeedback.termMissing', { id })
    : new LocalizedError('CHARACTER_NOT_FOUND', 'aiEntityFeedback.characterMissing', { id });
}
