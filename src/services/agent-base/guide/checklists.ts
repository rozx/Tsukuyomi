import { translateText } from 'src/i18n/translate';
import type { MessageKey } from 'src/i18n/types';
import type { AppLocale } from 'src/models/locale';
import { SUBMIT_TOOL, type GuideAudience } from './audience';

/**
 * 指南基底 · 阶段清单：完整规划、后续分块的简短规划、翻译后的复核各要做什么。
 * 站内任务的待办与给外部 Agent 的工作流说明取的是这同一份文字（i18n 的 aiWorkflow），
 * 只有提交工具名不同。
 *
 * planning 完整模板（preparing 阶段的数据维护项已并入最后一条）
 *
 * 相比旧版 planning(7) + preparing(3) = 10 条：
 * - 角色/术语/记忆三条独立"确认"项合并为一条（信息本就在同一个上下文块里）
 * - "确认角色口吻" 与 "确认敬语策略" 高度重叠，合并为一条
 * - preparing 的三条创建/更新项合并为一条数据维护项
 */
const PHASE_TEMPLATES = {
  planning: [1, 2, 3, 4, 5].map((index) => `aiWorkflow.planning.${index}` as MessageKey),
  brief: [1, 2].map((index) => `aiWorkflow.brief.${index}` as MessageKey),
  review: [1, 2, 3].map((index) => `aiWorkflow.review.${index}` as MessageKey),
} as const;

export type ChecklistPhase = keyof typeof PHASE_TEMPLATES;

export function getPhaseChecklist(
  phase: ChecklistPhase,
  locale: AppLocale,
  audience: GuideAudience = 'builtin',
): string[] {
  return PHASE_TEMPLATES[phase].map((key) =>
    translateText(locale, key, { submit: SUBMIT_TOOL[audience] }),
  );
}
