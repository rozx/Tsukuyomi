import type { AppLocale } from 'src/models/locale';
import {
  buildCoreRuleSections,
  getDataManagementRules,
  getMemoryWorkflowRules,
} from 'src/services/agent-base/guide/rules';

export type ExternalTaskType = 'translation' | 'polish' | 'proofreading';

/**
 * 给外部 Agent 的翻译规则。正文取自指南基底（agent-base/guide/rules），与站内翻译 / 润色 /
 * 校对任务的系统提示词是同一份文字，只有工具名与阶段限制换成外部的说法。
 * 规则是给模型读的，与站内一样固定用简体中文。
 *
 * @param taskTypes 需要哪些任务的核心规则；公共规则（标点、格式、敬语、数据与记忆管理）只出现一次
 * @param targetLanguage 书籍的目标语言；不知道时同时给出中文与英文两套标点规则
 */
export function buildExternalTaskRules(
  taskTypes: readonly ExternalTaskType[],
  targetLanguage?: AppLocale,
): string {
  return [
    ...buildCoreRuleSections({ taskTypes, targetLanguage, audience: 'external' }),
    getDataManagementRules('external'),
    getMemoryWorkflowRules('external'),
  ].join('\n\n');
}
