import './setup';
import { describe, expect, it } from 'bun:test';
import type { Novel } from 'src/models/novel';

describe('pickChangedFormFields', () => {
  const volumes = [
    {
      id: 'v1',
      title: '第一卷',
      chapters: [{ id: 'c1', title: '序章', createdAt: new Date(0), lastEdited: new Date(0) }],
    },
  ] as unknown as Novel['volumes'];
  const snapshot: Partial<Novel> = {
    title: '书',
    author: '作者',
    tags: ['奇幻'],
    translationInstructions: '',
    cover: { url: 'http://c' },
    volumes,
  };

  it('只保留相对打开时快照改动的字段，未改动的 volumes 等字段不携带', async () => {
    const { pickChangedFormFields } = await import('../utils/novel-form');
    const formData = { ...structuredClone(snapshot), author: '新作者' };
    expect(pickChangedFormFields(formData, snapshot)).toEqual({ author: '新作者' });
  });

  it('未改动时返回空对象（title 也不携带）', async () => {
    const { pickChangedFormFields } = await import('../utils/novel-form');
    const result = pickChangedFormFields(structuredClone(snapshot), snapshot);
    expect(result).toEqual({});
    expect(result).not.toHaveProperty('title');
  });

  it('清空卷章节时携带 volumes: []', async () => {
    const { pickChangedFormFields } = await import('../utils/novel-form');
    const formData = { ...structuredClone(snapshot), volumes: [] };
    expect(pickChangedFormFields(formData, snapshot)).toEqual({ volumes: [] });
  });

  it('章节被修改时携带完整 volumes', async () => {
    const { pickChangedFormFields } = await import('../utils/novel-form');
    const edited = structuredClone(volumes)!;
    edited[0]!.chapters![0]!.title = '改名';
    const formData = { ...structuredClone(snapshot), volumes: edited };
    expect(pickChangedFormFields(formData, snapshot)).toEqual({ volumes: edited });
  });

  it('表单删除的字段（清除封面）以显式 undefined 键表示清除', async () => {
    const { pickChangedFormFields } = await import('../utils/novel-form');
    const { cover: _cover, ...formData } = structuredClone(snapshot);
    const result = pickChangedFormFields(formData, snapshot);
    expect(result).toHaveProperty('cover');
    expect(result.cover).toBeUndefined();
    expect(Object.keys(result)).toEqual(['cover']);
  });

  it('快照尚未捕获时保守返回完整表单数据', async () => {
    const { pickChangedFormFields } = await import('../utils/novel-form');
    const formData = structuredClone(snapshot);
    expect(pickChangedFormFields(formData, null)).toBe(formData);
  });

  it('不修改传入的表单对象', async () => {
    const { pickChangedFormFields } = await import('../utils/novel-form');
    const formData = { ...structuredClone(snapshot), author: '新作者' };
    pickChangedFormFields(formData, snapshot);
    expect(formData.volumes).toEqual(volumes);
    expect(formData.title).toBe('书');
  });
});
