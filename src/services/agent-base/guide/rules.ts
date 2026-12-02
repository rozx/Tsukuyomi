import { agentText } from 'src/i18n/translate';
import type { AppLocale } from 'src/models/locale';
import type { GuideAudience } from './audience';
import { aiLanguageName } from './language';
import type { TaskType } from './task-flow';

/**
 * 指南基底 · 翻译规则。站内任务的系统提示词与给外部 Agent 的指南用的是这同一份文字
 * （src/i18n/zh-CN/ai-text-tasks.ts），规则是给模型读的，固定用简体中文。
 * 改规则时改那份文字或这里的拼装，两边一起变；只属于某一方的内容（站内的输出协议、
 * 外部的取块步骤）不放在这里。
 */

/** 原文语言与目标语言的总则 */
function getSourceRule(targetLanguageName: string): string {
  return agentText('aiText.source', { targetLanguage: targetLanguageName });
}

/** 标点与格式规则 */
function getSymbolFormatRules(targetLanguage: AppLocale = 'zh-CN'): string {
  return [
    agentText(targetLanguage === 'en-US' ? 'aiText.symbolEnglish' : 'aiText.symbolChinese'),
    agentText('aiText.preserveFormat'),
  ].join('\n\n');
}

/** 核心规则（准确性、段落一一对应、一致性等），按任务类型 */
function getCoreTaskRules(
  taskType: TaskType,
  options: { single?: boolean; audience?: GuideAudience } = {},
): string {
  const audience = options.audience ?? 'builtin';
  return agentText(`aiText.core.${taskType}`, {
    scope: agentText(options.single ? 'aiText.singleScope' : 'aiText.batchScope'),
    maintain: agentText(`aiText.audience.${audience}.maintain`),
    submit: agentText(
      taskType === 'translation'
        ? `aiText.audience.${audience}.submit`
        : `aiText.audience.${audience}.submitChanged`,
    ),
  });
}

/**
 * 敬语处理规则
 * [警告] 核心规则：严禁将敬语添加为别名
 */
function getHonorificRules(
  targetLanguageName: string,
  audience: GuideAudience = 'builtin',
): string {
  return agentText('aiText.honorific', {
    targetLanguage: targetLanguageName,
    historyTool: agentText(`aiText.audience.${audience}.historyTool`),
  });
}

/** 数据维护规则（术语、角色），协议状态名称保持固定 */
export function getDataManagementRules(audience: GuideAudience = 'builtin'): string {
  return agentText('aiText.data', {
    phases: agentText(`aiText.audience.${audience}.phases`),
    update: agentText(`aiText.audience.${audience}.update`),
  });
}

/** 记忆规则，用户内容不被重译 */
export function getMemoryWorkflowRules(audience: GuideAudience = 'builtin'): string {
  return agentText('aiText.memory', {
    lookup: agentText(`aiText.audience.${audience}.lookup`),
    write: agentText(`aiText.audience.${audience}.write`),
  });
}

/**
 * 规则的主体：总则、各任务的核心规则、标点与格式、敬语。站内任务的系统提示词与给外部 Agent 的
 * 规则都以这几节开头，之后各自接上数据维护、记忆规则与只属于自己的部分。
 * @param options.taskTypes 需要哪些任务的核心规则；其余几节只出现一次
 * @param options.targetLanguage 书籍的目标语言；不知道时（外部 Agent 还没选定书）同时给出中文与英文两套标点规则
 */
export function buildCoreRuleSections(options: {
  taskTypes: readonly TaskType[];
  targetLanguage?: AppLocale | undefined;
  audience: GuideAudience;
  single?: boolean;
}): string[] {
  const { targetLanguage, audience } = options;
  const languageName = targetLanguage
    ? aiLanguageName(targetLanguage)
    : agentText('aiText.audience.external.bookTargetLanguage');
  const symbolRules = targetLanguage
    ? [getSymbolFormatRules(targetLanguage)]
    : // 两套标点规则的后半段（保持格式）相同，只保留一份
      [agentText('aiText.symbolChinese'), getSymbolFormatRules('en-US')];
  return [
    getSourceRule(languageName),
    ...options.taskTypes.map((taskType) =>
      getCoreTaskRules(taskType, { audience, ...(options.single ? { single: true } : {}) }),
    ),
    ...symbolRules,
    getHonorificRules(languageName, audience),
  ];
}
