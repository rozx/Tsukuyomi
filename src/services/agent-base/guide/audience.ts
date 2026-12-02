/**
 * 指南基底 · 使用方。指南的正文是同一份文字，只有工具名与阶段限制这些片段因使用方而异：
 * - builtin：站内翻译 / 润色 / 校对任务（有 planning / working / review 阶段）
 * - external：外部 Agent（MCP），工具名不同，没有阶段限制
 */
export type GuideAudience = 'builtin' | 'external';

/** 提交译文的工具 */
export const SUBMIT_TOOL: Record<GuideAudience, string> = {
  builtin: 'add_translation_batch',
  external: 'submit_translations',
};
