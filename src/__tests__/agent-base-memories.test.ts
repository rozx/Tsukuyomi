import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Memory } from 'src/models/memory';
import {
  deleteMemory,
  findRelatedMemories,
  getMemory,
  importMemories,
  readMemoryListRequest,
  listMemories,
  parseMemoryFields,
  saveMemory,
  searchMemories,
} from 'src/services/agent-base/worldbuilding/memories';
import { EmbeddingService } from 'src/services/embedding-service';
import { MemoryService } from 'src/services/memory-service';

const BOOK_ID = 'book-memories';

const memory = (id: string, createdAt: number, lastAccessedAt: number): Memory => ({
  id,
  bookId: BOOK_ID,
  content: `content-${id}`,
  summary: `summary-${id}`,
  createdAt,
  lastAccessedAt,
});

describe('基底 · 记忆（站内工具与外部 Agent 工具共用）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('列出', () => {
    const all = [
      memory('m1', 100, 900),
      memory('m2', 300, 100),
      memory('m3', 200, 500),
      memory('m0', 300, 100),
    ];

    it('按创建时间或最后访问时间从新到旧，同一时刻按 ID 排，翻页顺序稳定', async () => {
      vi.spyOn(MemoryService, 'getAllMemories').mockResolvedValue([...all]);
      const ids = async (sortBy: 'createdAt' | 'lastAccessedAt') =>
        (await listMemories(BOOK_ID, { sortBy, offset: 0, limit: 10 })).memories.map((m) => m.id);
      expect(await ids('createdAt')).toEqual(['m0', 'm2', 'm3', 'm1']);
      expect(await ids('lastAccessedAt')).toEqual(['m1', 'm3', 'm0', 'm2']);
    });

    it('按 offset / limit 取一页，并给出总数与下一页的位置', async () => {
      vi.spyOn(MemoryService, 'getAllMemories').mockResolvedValue([...all]);
      const first = await listMemories(BOOK_ID, { sortBy: 'createdAt', offset: 0, limit: 3 });
      expect(first).toMatchObject({ total: 4, offset: 0, limit: 3, hasMore: true, nextOffset: 3 });
      expect(first.memories.map((m) => m.id)).toEqual(['m0', 'm2', 'm3']);

      const rest = await listMemories(BOOK_ID, { sortBy: 'createdAt', offset: 3, limit: 3 });
      expect(rest).toMatchObject({ total: 4, hasMore: false, nextOffset: null });
      expect(rest.memories.map((m) => m.id)).toEqual(['m1']);

      const beyond = await listMemories(BOOK_ID, { sortBy: 'createdAt', offset: 9, limit: 3 });
      expect(beyond).toMatchObject({ total: 4, hasMore: false, nextOffset: null, memories: [] });
    });

    it('工具参数的读法两个通道相同：默认按创建时间、每页 50 条，最多 200 条', () => {
      expect(readMemoryListRequest({})).toEqual({ sortBy: 'createdAt', offset: 0, limit: 50 });
      expect(readMemoryListRequest({ sort_by: 'lastAccessedAt', offset: 3, limit: 999 })).toEqual({
        sortBy: 'lastAccessedAt',
        offset: 3,
        limit: 200,
      });
      // 不认识的排序方式、非法的数字按默认值
      expect(readMemoryListRequest({ sort_by: 'name', offset: -1, limit: 'x' })).toEqual({
        sortBy: 'createdAt',
        offset: 0,
        limit: 50,
      });
    });

    it('没有记忆时返回空页', async () => {
      vi.spyOn(MemoryService, 'getAllMemories').mockResolvedValue([]);
      expect(await listMemories(BOOK_ID, { sortBy: 'createdAt', offset: 0, limit: 5 })).toEqual({
        memories: [],
        total: 0,
        offset: 0,
        limit: 5,
        hasMore: false,
        nextOffset: null,
      });
    });
  });

  describe('搜索', () => {
    const hit = (m: Memory, total: number) =>
      ({ memory: m, breakdown: { total } }) as Awaited<
        ReturnType<typeof MemoryService.searchMemoriesWithScores>
      >[number];

    it('按调用方给的条数、语言与是否排序检索，带上分数；查询去掉首尾空白', async () => {
      const spy = vi
        .spyOn(MemoryService, 'searchMemoriesWithScores')
        .mockResolvedValue([hit(memory('m1', 1, 1), 0.8123), hit(memory('m2', 1, 1), 0.4)]);
      const result = await searchMemories(BOOK_ID, '  北方远征 ', {
        limit: 5,
        language: 'zh-TW',
        ranked: true,
        emptyQuery: 'reject',
      });
      expect(spy).toHaveBeenCalledWith(BOOK_ID, '北方远征', 5, 'zh-TW', { ranked: true });
      expect(result).toEqual({
        ok: true,
        mode: 'search',
        query: '北方远征',
        hits: [
          { memory: memory('m1', 1, 1), score: 0.8123 },
          { memory: memory('m2', 1, 1), score: 0.4 },
        ],
      });

      await searchMemories(BOOK_ID, '北方', { limit: 8, ranked: false, emptyQuery: 'reject' });
      expect(spy).toHaveBeenLastCalledWith(BOOK_ID, '北方', 8, undefined, { ranked: false });
    });

    it('查询为空：按调用方的约定报错，或改为列出最近的记忆（不带分数、不刷新访问时间）', async () => {
      const search = vi.spyOn(MemoryService, 'searchMemoriesWithScores');
      const recent = vi
        .spyOn(MemoryService, 'getRecentMemories')
        .mockResolvedValue([memory('m1', 1, 9)]);
      for (const query of ['', '   ', undefined, 42]) {
        expect(
          await searchMemories(BOOK_ID, query, { limit: 5, ranked: true, emptyQuery: 'reject' }),
        ).toEqual({ ok: false, reason: 'QUERY_REQUIRED' });
      }
      expect(
        await searchMemories(BOOK_ID, ' ', { limit: 5, ranked: true, emptyQuery: 'recent' }),
      ).toEqual({ ok: true, mode: 'recent', query: '', hits: [{ memory: memory('m1', 1, 9) }] });
      expect(recent).toHaveBeenCalledWith(BOOK_ID, 5, 'lastAccessedAt', false);
      expect(search).not.toHaveBeenCalled();
    });
  });

  describe('按 ID 读取', () => {
    it('带回这条记忆；没有时为 null', async () => {
      const get = vi
        .spyOn(MemoryService, 'getMemory')
        .mockImplementation((_bookId, id) =>
          Promise.resolve(id === 'm1' ? memory('m1', 1, 2) : null),
        );
      expect(await getMemory(BOOK_ID, 'm1')).toMatchObject({ id: 'm1', summary: 'summary-m1' });
      expect(await getMemory(BOOK_ID, 'nope')).toBeNull();
      expect(get).toHaveBeenCalledWith(BOOK_ID, 'm1');
    });
  });

  describe('与关键词相关的记忆（附在术语、角色、段落的查询结果里）', () => {
    it('把关键词并成一条查询，只带回前几条的 ID 与摘要', async () => {
      const search = vi
        .spyOn(MemoryService, 'searchMemories')
        .mockResolvedValue([memory('m1', 1, 1), memory('m2', 1, 1), memory('m3', 1, 1)]);
      expect(await findRelatedMemories(BOOK_ID, ['魔导炉', '学院'], 2, 'zh-TW')).toEqual([
        { id: 'm1', summary: 'summary-m1' },
        { id: 'm2', summary: 'summary-m2' },
      ]);
      expect(search).toHaveBeenCalledWith(BOOK_ID, '魔导炉 学院', 'zh-TW', { rerank: false });
    });

    it('没有书或没有关键词时不搜索；搜索出错时当作没有', async () => {
      const search = vi.spyOn(MemoryService, 'searchMemories').mockRejectedValue(new Error('坏了'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await findRelatedMemories('', ['词'], 5)).toEqual([]);
      expect(await findRelatedMemories(BOOK_ID, [], 5)).toEqual([]);
      expect(search).not.toHaveBeenCalled();
      expect(await findRelatedMemories(BOOK_ID, ['词'], 5)).toEqual([]);
      expect(search).toHaveBeenCalledTimes(1);
    });
  });

  describe('新增、更新与删除', () => {
    it('内容与摘要都必须有内容，去掉首尾空白', () => {
      expect(parseMemoryFields({ content: '  内容 ', summary: ' 摘要 ' })).toEqual({
        ok: true,
        content: '内容',
        summary: '摘要',
      });
      expect(parseMemoryFields({ content: '   ', summary: '摘要' })).toEqual({
        ok: false,
        reason: 'CONTENT_REQUIRED',
      });
      expect(parseMemoryFields({ content: '内容', summary: 42 })).toEqual({
        ok: false,
        reason: 'SUMMARY_REQUIRED',
      });
      // 两项都缺时先报内容
      expect(parseMemoryFields({})).toEqual({ ok: false, reason: 'CONTENT_REQUIRED' });
    });

    it('新增、按 ID 更新（带上改之前的记忆）、删除走同一条路径', async () => {
      vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
      const created = await saveMemory(
        BOOK_ID,
        { content: ' 译名统一为「魔导炉」 ', summary: ' 魔导炉 ' },
        { mode: 'create' },
      );
      if (!created.ok) throw new Error(created.reason);
      expect(created).toMatchObject({
        action: 'created',
        memory: { content: '译名统一为「魔导炉」', summary: '魔导炉' },
      });
      expect(created.previous).toBeUndefined();
      const id = created.memory.id;

      const updated = await saveMemory(
        BOOK_ID,
        { id, content: '译名统一为「魔力炉」', summary: '魔力炉' },
        { mode: 'upsert' },
      );
      expect(updated).toMatchObject({
        ok: true,
        action: 'updated',
        memory: { id, summary: '魔力炉' },
        previous: { id, summary: '魔导炉' },
      });
      expect((await MemoryService.getMemory(BOOK_ID, id))?.summary).toBe('魔力炉');

      expect(await deleteMemory(BOOK_ID, id)).toMatchObject({
        ok: true,
        previous: { id, summary: '魔力炉' },
      });
      expect(await MemoryService.getMemory(BOOK_ID, id)).toBeNull();
      expect(await deleteMemory(BOOK_ID, id)).toEqual({ ok: false, reason: 'NOT_FOUND' });
    });

    it('先校验内容与摘要，再看 ID；更新时 ID 必须给且存在；新增或更新不给 ID 就新建', async () => {
      vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
      const create = vi.spyOn(MemoryService, 'createMemory');
      const fields = { content: '内容', summary: '摘要' };
      expect(
        await saveMemory(BOOK_ID, { content: ' ', summary: '摘要' }, { mode: 'update' }),
      ).toEqual({ ok: false, reason: 'CONTENT_REQUIRED' });
      expect(await saveMemory(BOOK_ID, { ...fields, id: '  ' }, { mode: 'update' })).toEqual({
        ok: false,
        reason: 'ID_REQUIRED',
      });
      expect(await saveMemory(BOOK_ID, { ...fields, id: 'nope' }, { mode: 'update' })).toEqual({
        ok: false,
        reason: 'NOT_FOUND',
      });
      expect(await saveMemory(BOOK_ID, { ...fields, id: 'nope' }, { mode: 'upsert' })).toEqual({
        ok: false,
        reason: 'NOT_FOUND',
      });
      expect(create).not.toHaveBeenCalled();

      // 新建时不看 ID
      const created = await saveMemory(BOOK_ID, { ...fields, id: 'nope' }, { mode: 'create' });
      expect(created).toMatchObject({ ok: true, action: 'created' });
      expect(await saveMemory(BOOK_ID, fields, { mode: 'upsert' })).toMatchObject({
        ok: true,
        action: 'created',
      });
    });
  });

  describe('整批导入', () => {
    it('内容相同的更新摘要，其余新增；内容或摘要为空、不是对象的条目跳过并计数', async () => {
      vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
      const existing = await MemoryService.createMemory(BOOK_ID, '魔力炉是能源', '旧摘要');
      const result = await importMemories(BOOK_ID, [
        { content: ' 魔力炉是能源 ', summary: ' 新摘要 ' },
        { content: '塔在北方', summary: '塔' },
        { content: '没有摘要' },
        { summary: '没有内容' },
        { content: '   ', summary: '空白内容' },
        null,
        '不是对象',
      ]);
      expect(result).toEqual({ added: 1, updated: 1, skipped: 5 });
      const stored = await MemoryService.getAllMemories(BOOK_ID);
      expect(stored).toHaveLength(2);
      expect(stored.find((item) => item.id === existing.id)).toMatchObject({
        content: '魔力炉是能源',
        summary: '新摘要',
      });
      expect(stored.find((item) => item.id !== existing.id)).toMatchObject({
        content: '塔在北方',
        summary: '塔',
      });
    });

    it('文件里重复的内容只留一条：后面的覆盖前面的摘要', async () => {
      vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
      const result = await importMemories(BOOK_ID, [
        { content: '同一条', summary: '第一次' },
        { content: '同一条', summary: '第二次' },
      ]);
      expect(result).toEqual({ added: 1, updated: 1, skipped: 0 });
      const stored = await MemoryService.getAllMemories(BOOK_ID);
      expect(stored.map((item) => item.summary)).toEqual(['第二次']);
    });
  });
});
