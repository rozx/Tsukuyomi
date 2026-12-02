import { describe, expect, it } from 'vitest';
import {
  mergeInstructions,
  planInstructionsUpdate,
  readInstructions,
  resolveSpecialInstructionsForTask,
} from 'src/services/agent-base/worldbuilding/special-instructions';

describe('基底 · 特殊指令（站内与外部 Agent 的同名工具共用）', () => {
  const holder = { translationInstructions: '保留「」', polishInstructions: '' };

  it('读取：三类任务都给出，没有的为空字符串', () => {
    expect(readInstructions(holder)).toEqual({
      translation: '保留「」',
      polish: '',
      proofreading: '',
    });
  });

  it('按任务取用：章节级有内容时覆盖书籍级，章节级为空时用书籍级', () => {
    const book = { translationInstructions: '书', polishInstructions: '书润色' };
    expect(resolveSpecialInstructionsForTask(book, undefined, 'translation')).toBe('书');
    expect(
      resolveSpecialInstructionsForTask(book, { translationInstructions: '章' }, 'translation'),
    ).toBe('章');
    expect(resolveSpecialInstructionsForTask(book, { polishInstructions: '' }, 'polish')).toBe(
      '书润色',
    );
    expect(resolveSpecialInstructionsForTask(book, undefined, 'proofreading')).toBeUndefined();
  });

  it('合并：追加按行接在后面，原指令为空时不留多余换行；替换整体换掉', () => {
    expect(mergeInstructions('一\n', ' 二 ', 'append')).toBe('一\n二');
    expect(mergeInstructions('  ', '二', 'append')).toBe('二');
    expect(mergeInstructions('一', '二', 'replace')).toBe('二');
  });

  it('计划：只动给出的任务，返回改前改后的全文', () => {
    expect(planInstructionsUpdate(holder, { translation: '数字用半角' }, 'append')).toEqual({
      ok: true,
      previous: { translation: '保留「」' },
      next: { translation: '保留「」\n数字用半角' },
    });
    expect(
      planInstructionsUpdate(holder, { translation: '新', proofreading: '校' }, 'replace'),
    ).toEqual({
      ok: true,
      previous: { translation: '保留「」', proofreading: '' },
      next: { translation: '新', proofreading: '校' },
    });
  });

  it('计划：替换成空字符串表示清除；追加空内容、什么都没给是错误', () => {
    expect(planInstructionsUpdate(holder, { translation: '' }, 'replace')).toEqual({
      ok: true,
      previous: { translation: '保留「」' },
      next: { translation: '' },
    });
    expect(planInstructionsUpdate(holder, { translation: '  ' }, 'append')).toEqual({
      ok: false,
      reason: 'EMPTY_APPEND',
    });
    expect(planInstructionsUpdate(holder, {}, 'replace')).toEqual({
      ok: false,
      reason: 'NO_FIELDS',
    });
  });
});
