import './setup';
import { describe, expect, it } from 'vitest';
import { APP_LOCALES } from 'src/models/locale';
import { ALL_AGENT_MCP_TOOLS } from 'src/services/agent-mcp';
import { buildAgentQuickStartGuide } from 'src/services/agent-mcp/agent-quick-start';
import { CHUNK_REFERENCE_FIELDS } from 'src/services/agent-mcp/workflows';
import { getPhaseChecklist } from 'src/services/agent-base/guide/checklists';
import {
  CHUNK_REFERENCE_IDS,
  chunkReferenceNote,
} from 'src/services/agent-base/guide/reference-notes';
import {
  buildCoreRuleSections,
  getDataManagementRules,
  getMemoryWorkflowRules,
} from 'src/services/agent-base/guide/rules';
import { buildTextTaskSystemPrompt } from 'src/services/ai/tasks/prompts/text-task';

/**
 * 指南基底：怎么翻译、各项参考怎么用、各阶段做什么，只写一份（agent-base/guide）。
 * 站内任务的提示词与给外部 Agent 的指南都从它取，各自只加上自己的工具操作步骤。
 */

const savedGuide = (locale: (typeof APP_LOCALES)[number]) =>
  buildAgentQuickStartGuide({ locale, channel: 'desktop-mcp', tools: ALL_AGENT_MCP_TOOLS });

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe('指南基底：翻译参考的说明', () => {
  it('基底里的每一项参考都对应翻译块的一个字段，外部指南用同一句说明解释它', () => {
    expect(Object.keys(CHUNK_REFERENCE_FIELDS).sort()).toEqual([...CHUNK_REFERENCE_IDS].sort());
    for (const locale of APP_LOCALES) {
      const guide = savedGuide(locale);
      for (const id of CHUNK_REFERENCE_IDS) {
        const line = guide
          .split('\n')
          .find((entry) => entry.includes(chunkReferenceNote(id, locale)));
        expect(line, `${locale} ${id}`).toBeDefined();
        expect(line).toContain(`\`${CHUNK_REFERENCE_FIELDS[id]}\``);
      }
    }
  });
});

describe('指南基底：规则与清单两边是同一份', () => {
  it('站内系统提示词与外部规则以同样的几节开头，只有工具名不同', () => {
    const builtin = buildCoreRuleSections({
      taskTypes: ['translation'],
      targetLanguage: 'zh-CN',
      audience: 'builtin',
    });
    const external = buildCoreRuleSections({
      taskTypes: ['translation'],
      targetLanguage: 'zh-CN',
      audience: 'external',
    });
    expect(builtin).toHaveLength(external.length);
    // 总则与标点格式不含工具名，逐字相同
    expect(builtin[0]).toBe(external[0]);
    expect(builtin[2]).toBe(external[2]);
    expect(builtin[3]).toContain('find_paragraph_by_keywords');
    expect(external[3]).toContain('search_paragraphs');

    const prompt = buildTextTaskSystemPrompt('translation', {});
    for (const section of builtin) expect(prompt).toContain(section);
    // 指南不针对某一本书：目标语言未定时的写法
    const guide = savedGuide('zh-CN');
    const unbound = buildCoreRuleSections({ taskTypes: ['translation'], audience: 'external' });
    for (const section of unbound) expect(guide).toContain(section);
  });

  it('批量翻译和外部 Agent 主动填写必要的原文触发词，单段翻译不引入写入步骤', () => {
    const batch = buildTextTaskSystemPrompt('translation', {});
    const guide = savedGuide('zh-CN');
    for (const text of [batch, guide]) {
      expect(text).toContain('@trigger 俺');
      expect(text).toContain('旧约定');
      expect(text).toContain('原记忆');
      expect(text).toContain('新建或修改记忆时');
      expect(text).toContain('自行');
      expect(text).toContain('不要让用户');
      expect(text).toContain('原文');
      expect(text).toContain('去重');
    }
    expect(batch).toContain('create_memory/update_memory');
    expect(guide).toContain('upsert_memory');
    expect(buildTextTaskSystemPrompt('translation', {}, true)).not.toContain('@trigger');
  });

  it('建不建术语、记忆怎么带出的标准写在共用规则里，外部指南的步骤不再另写一遍', () => {
    for (const audience of ['builtin', 'external'] as const) {
      expect(getDataManagementRules(audience)).toContain('无歧义的日常词不建术语');
      expect(getDataManagementRules(audience)).toContain('需要全书统一的词');
      expect(getMemoryWorkflowRules(audience)).toContain('原文出现即带出');
    }
    const guide = savedGuide('zh-CN');
    expect(count(guide, '无歧义的日常词不建术语')).toBe(1);
    expect(count(guide, '原文出现即带出')).toBe(1);
  });

  it('复核要点写在共用的复核清单里：站内待办与外部指南都有', () => {
    for (const locale of APP_LOCALES) {
      const builtin = getPhaseChecklist('review', locale);
      const external = getPhaseChecklist('review', locale, 'external');
      expect(builtin[1]).toContain('add_translation_batch');
      expect(external[1]).toContain('submit_translations');
      expect(builtin[2]).toContain('speaking_style');
      const guide = savedGuide(locale);
      for (const item of external) expect(guide).toContain(item);
    }
    const review = getPhaseChecklist('review', 'zh-CN').join('\n');
    expect(review).toContain('性别不明');
    expect(review).toContain('原文没有的引号与破折号');
    expect(review).toContain('机械校验');
    // 外部指南的复核步骤只留它自己的操作说明
    expect(count(savedGuide('zh-CN'), '性别不明')).toBe(1);
  });
});
