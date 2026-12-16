import { describe, expect, it } from 'vitest';
import type { Chapter } from 'src/models/novel';
import {
  getChapterStatus,
  chapterStatusLabel,
  chapterStatusPercent,
  countVolumeDoneChapters,
} from '../utils/chapter-status';

const mkChapter = (id: string): Chapter => ({
  id,
  title: id,
  createdAt: new Date(0),
  lastEdited: new Date(0),
});

describe('chapter-status helpers', () => {
  const byChapter = new Map([
    ['done', { total: 10, translated: 10 }],
    ['partial', { total: 10, translated: 6 }],
    ['pending', { total: 10, translated: 0 }],
    ['empty', { total: 0, translated: 0 }],
  ]);

  it('chapterStatusPercent 返回各状态的四舍五入百分比或 null', () => {
    expect(chapterStatusPercent(byChapter, 'done')).toBe(100);
    expect(chapterStatusPercent(byChapter, 'partial')).toBe(60);
    expect(chapterStatusPercent(byChapter, 'pending')).toBe(0);
    expect(chapterStatusPercent(byChapter, 'empty')).toBeNull();
    expect(chapterStatusPercent(byChapter, 'missing')).toBeNull();
    expect(chapterStatusPercent(null, 'done')).toBeNull();
  });

  it('countVolumeDoneChapters 统计卷内已完成章节数', () => {
    const chapters = [
      mkChapter('done'),
      mkChapter('partial'),
      mkChapter('pending'),
      mkChapter('empty'),
    ];
    expect(countVolumeDoneChapters(byChapter, chapters)).toBe(1);
    expect(countVolumeDoneChapters(null, chapters)).toBe(0);
    expect(countVolumeDoneChapters(byChapter, undefined)).toBe(0);
    expect(countVolumeDoneChapters(byChapter, [])).toBe(0);
  });

  it('既有 getChapterStatus 与 chapterStatusLabel 保持一致', () => {
    expect(getChapterStatus(byChapter, 'done')).toBe('done');
    expect(getChapterStatus(byChapter, 'partial')).toBe('inProgress');
    expect(getChapterStatus(byChapter, 'pending')).toBe('pending');
    expect(chapterStatusLabel(byChapter, 'partial')).toBe('60%');
    expect(chapterStatusLabel(byChapter, 'empty')).toBe('—');
  });
});
