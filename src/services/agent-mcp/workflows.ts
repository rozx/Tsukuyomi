import { translateText } from 'src/i18n/translate';
import type { MessageKey } from 'src/i18n/types';
import type { AppLocale } from 'src/models/locale';
import { getPhaseChecklist, type ChecklistPhase } from 'src/services/agent-base/guide/checklists';
import {
  CHUNK_REFERENCE_IDS,
  chunkReferenceNote,
  type ChunkReferenceId,
} from 'src/services/agent-base/guide/reference-notes';
import { taskPhases, type TaskPhase, type TaskType } from 'src/services/agent-base/guide/task-flow';

/**
 * 外部 Agent 各类任务的步骤。快速上手指南与 MCP 工作流模板（Prompt / get_workflow_guide）
 * 都从这里生成，所以两边是同一份文字，Agent 读过其中一份就不需要再读另一份。
 *
 * 翻译、润色、校对的阶段顺序与各阶段的清单不在这里另写：取自指南基底
 * （agent-base/guide 的 task-flow 与 checklists），与站内任务是同一份。
 */

/**
 * 一个步骤。带 checklist 时，步骤下面列出站内对应阶段的待办清单；
 * 带 references 时，列出翻译块里各项参考的字段名与说明。两者的文字都取自指南基底
 */
export type WorkflowStep =
  | MessageKey
  | { key: MessageKey; checklist: ChecklistPhase }
  | { key: MessageKey; references: true };

/**
 * 翻译基底的每一项参考在翻译块（get_translation_chunk）里是哪个字段。
 * 说明不在这里写：取自指南基底的 reference-notes，与站内提示词里的小节标题是同一句话。
 * 基底加了一项参考而这里没有登记字段时，类型检查不通过。
 */
export const CHUNK_REFERENCE_FIELDS: Record<ChunkReferenceId, string> = {
  recentTitles: 'recent_chapter_titles',
  similarTitles: 'similar_chapter_titles',
  previousTail: 'previous_chapter_tail',
  styleHints: 'style_hints',
  ambiguousCharacters: 'ambiguous_match',
  possibleTerms: 'possible_terms',
  possibleCharacters: 'possible_characters',
  repeatedPassages: 'repeated_passages',
};
/** 站内任务在结束之前经过的阶段 */
export type WorkflowPhase = TaskPhase;

/** 按站内阶段组织的步骤：阶段之前、各阶段、阶段之后 */
export interface PhasedWorkflowSteps {
  before: readonly WorkflowStep[];
  phases: Partial<Record<WorkflowPhase, readonly WorkflowStep[]>>;
  after: readonly WorkflowStep[];
}

export type AgentWorkflowId =
  | 'translate-chapter'
  | 'polish-chapter'
  | 'import-book'
  | 'follow-updates'
  | 'maintain-worldbuilding'
  | 'rename-everywhere';

type AgentWorkflow = {
  id: AgentWorkflowId;
  titleKey: MessageKey;
  /**
   * 用得少的工作流：保存下来的指南（AGENTS.md）每次会话都整份注入，这类工作流只在指南里留一行索引，
   * 步骤由 get_workflow_guide 按需读取。
   */
  onDemand?: true;
} & ({ steps: readonly WorkflowStep[] } | { taskType: TaskType; phased: PhasedWorkflowSteps });

/**
 * 按给定的阶段顺序排出步骤。
 * @throws 某个阶段没有对应的步骤：说明站内流程变了而这里没有跟上，必须补上步骤而不是漏掉
 */
export function arrangeWorkflowSteps(
  workflow: PhasedWorkflowSteps,
  phases: readonly WorkflowPhase[],
): WorkflowStep[] {
  return [
    ...workflow.before,
    ...phases.flatMap((phase) => {
      const steps = workflow.phases[phase];
      if (!steps) {
        throw new Error(
          `External agent workflow has no steps for the built-in "${phase}" phase; add them in agent-mcp/workflows.ts.`,
        );
      }
      return steps;
    }),
    ...workflow.after,
  ];
}

/** 指南里按这个顺序列出 */
export const AGENT_WORKFLOWS: readonly AgentWorkflow[] = [
  {
    id: 'translate-chapter',
    titleKey: 'agentMcp.guide.wfTranslateTitle',
    taskType: 'translation',
    phased: {
      before: [
        'agentMcp.guide.wfTranslate1',
        { key: 'agentMcp.guide.wfTranslate2', references: true },
      ],
      phases: {
        planning: [{ key: 'agentMcp.guide.wfTranslatePlan', checklist: 'planning' }],
        working: ['agentMcp.guide.wfTranslate3', 'agentMcp.guide.wfTranslate4'],
        review: [{ key: 'agentMcp.guide.wfTranslateReview', checklist: 'review' }],
      },
      after: [
        'agentMcp.guide.wfTranslate5',
        { key: 'agentMcp.guide.wfTranslateBrief', checklist: 'brief' },
      ],
    },
  },
  {
    id: 'polish-chapter',
    titleKey: 'agentMcp.guide.wfPolishTitle',
    onDemand: true,
    // 润色与校对在站内走同一套阶段
    taskType: 'polish',
    phased: {
      before: ['agentMcp.guide.wfPolish1'],
      phases: {
        planning: [{ key: 'agentMcp.guide.wfPolishPlan', checklist: 'planning' }],
        working: ['agentMcp.guide.wfPolish2', 'agentMcp.guide.wfPolish3'],
      },
      after: ['agentMcp.guide.wfPolish4'],
    },
  },
  {
    id: 'import-book',
    titleKey: 'agentMcp.guide.wfImportTitle',
    onDemand: true,
    steps: ['agentMcp.guide.wfImport1', 'agentMcp.guide.wfImport2', 'agentMcp.guide.wfImport3'],
  },
  {
    id: 'follow-updates',
    titleKey: 'agentMcp.guide.wfUpdateTitle',
    steps: [
      'agentMcp.guide.wfUpdate1',
      'agentMcp.guide.wfUpdate2',
      'agentMcp.guide.wfUpdate3',
      'agentMcp.guide.wfUpdate4',
    ],
  },
  {
    id: 'maintain-worldbuilding',
    titleKey: 'agentMcp.guide.wfWorldTitle',
    steps: [
      'agentMcp.guide.wfWorld1',
      'agentMcp.guide.wfWorld2',
      'agentMcp.guide.wfWorld3',
      'agentMcp.guide.wfWorld4',
      'agentMcp.guide.wfWorld5',
    ],
  },
  {
    id: 'rename-everywhere',
    titleKey: 'agentMcp.guide.wfRenameTitle',
    onDemand: true,
    steps: [
      'agentMcp.guide.wfRename1',
      'agentMcp.guide.wfRename2',
      'agentMcp.guide.wfRename3',
      'agentMcp.guide.wfRename4',
      'agentMcp.guide.wfRename5',
    ],
  },
];

/** 一个工作流的编号步骤（Markdown 行），清单作为步骤下的子项 */
export function renderWorkflowSteps(id: AgentWorkflowId, locale: AppLocale): string[] {
  const workflow = AGENT_WORKFLOWS.find((entry) => entry.id === id)!;
  const steps =
    'steps' in workflow
      ? workflow.steps
      : arrangeWorkflowSteps(workflow.phased, taskPhases(workflow.taskType));
  return steps.flatMap((step, index) => {
    const head = `${index + 1}. ${translateText(locale, typeof step === 'string' ? step : step.key)}`;
    if (typeof step === 'string') return [head];
    const items =
      'checklist' in step
        ? getPhaseChecklist(step.checklist, locale, 'external')
        : CHUNK_REFERENCE_IDS.map(
            (id) =>
              `\`${CHUNK_REFERENCE_FIELDS[id]}\`${translateText(locale, 'agentMcp.guide.toolSeparator')}${chunkReferenceNote(id, locale)}`,
          );
    return [head, ...items.map((item) => `   - ${item}`)];
  });
}

/** 所有任务都要遵守的通用规则；指南与工作流模板共用 */
export const AGENT_GENERAL_RULE_KEYS: readonly MessageKey[] = [
  'agentMcp.guide.ruleWriteBack',
  'agentMcp.guide.ruleIds',
  'agentMcp.guide.ruleNoRepeat',
  'agentMcp.guide.ruleConfirm',
  'agentMcp.guide.ruleAsk',
];
