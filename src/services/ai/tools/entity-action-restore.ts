import type { ActionInfo } from './types';
import type { CharacterSetting, Terminology } from 'src/models/novel';
import {
  restoreDeletedEntity,
  revertEntityUpdate,
} from 'src/services/agent-base/worldbuilding/entity-restore';

/**
 * 撤销站内工具上报的术语 / 角色操作：从操作记录里取出范围（书、执行语言）与前后内容，
 * 交给基底（agent-base/worldbuilding/entity-restore）。单语更新撤销走字段 diff；删除撤销仍走显式身份恢复协议。
 */
export async function restoreEntityAction(
  action: ActionInfo,
  fallbackBookId: string,
  operationId: string,
): Promise<void> {
  const bookId = action.execution?.bookId ?? fallbackBookId;
  const kind = action.entity === 'term' ? 'term' : 'character';
  const before = action.previousData as Terminology | CharacterSetting;
  if (action.type !== 'update' || !action.execution) {
    await restoreDeletedEntity(bookId, kind, before, operationId);
    return;
  }
  const result = await revertEntityUpdate({
    bookId,
    kind,
    before,
    after: action.data as Terminology | CharacterSetting,
    language: action.execution.languages.targetLanguage,
    operationId,
  });
  // 沿用原有约定：书不存在 / 条目已删除时以原因码作为错误抛给撤销回调
  if (!result.ok) throw new Error(result.reason);
}
