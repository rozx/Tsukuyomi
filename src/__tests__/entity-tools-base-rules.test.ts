import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chapterTranslationFixture, translationChapter } from './chapter-translation-fixture';
import { captureExecutionLanguages } from '../services/ai/tasks/utils/execution-languages';
import { characterTools } from '../services/ai/tools/character-tools';
import { memoryTools } from '../services/ai/tools/memory-tools';
import { terminologyTools } from '../services/ai/tools/terminology-tools';
import type { ActionInfo, ToolContext } from '../services/ai/tools/types';
import { MemoryService } from '../services/memory-service';
import { useBooksStore } from '../stores/books';

const BOOK_ID = 'fixture-book';
const context: ToolContext = { bookId: BOOK_ID, languages: captureExecutionLanguages('zh-CN') };

async function invoke(name: string, args: Record<string, unknown>, taskContext = context) {
  const entry = [...terminologyTools, ...characterTools, ...memoryTools].find(
    (tool) => tool.definition.function.name === name,
  )!;
  return JSON.parse(await entry.handler(args, taskContext));
}
const book = () => useBooksStore().getBookById(BOOK_ID)!;

afterEach(() => vi.restoreAllMocks());

/** 站内工具经由基底（agent-base）得到的、与外部 Agent 工具一致的规则 */
describe('站内术语 / 角色 / 记忆工具走基底的统一规则', () => {
  it('create_character / update_character：性别不在 male / female / other 之内时拒绝，不写入', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    await expect(
      invoke('create_character', { name: 'レオン', translation: '莱昂', sex: 'robot' }),
    ).rejects.toMatchObject({ code: 'CHARACTER_SEX_INVALID' });
    expect(book().characterSettings ?? []).toEqual([]);

    const created = await invoke('create_character', {
      name: 'レオン',
      translation: '莱昂',
      sex: 'male',
    });
    await expect(
      invoke('update_character', { character_id: created.character.id, sex: '男' }),
    ).rejects.toMatchObject({ code: 'CHARACTER_SEX_INVALID' });
    // 空字符串视为没给，原值保留
    await invoke('update_character', { character_id: created.character.id, sex: '' });
    expect(book().characterSettings![0]!.sex).toBe('male');
  });

  it('说明与口吻去掉首尾空白，只有空白时清除', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const term = await invoke('create_term', {
      name: '魔力炉',
      translation: '魔力炉',
      description: '  核心能源  ',
    });
    expect(term.term.description).toBe('核心能源');
    const updatedTerm = await invoke('update_term', { term_id: term.term.id, description: '   ' });
    expect(updatedTerm.term.description).toBeUndefined();

    const character = await invoke('create_character', {
      name: 'レオン',
      translation: '莱昂',
      description: ' 骑士 ',
      speaking_style: ' 沉稳 ',
    });
    expect(character.character).toMatchObject({ description: '骑士', speaking_style: '沉稳' });
    const updated = await invoke('update_character', {
      character_id: character.character.id,
      description: ' 王国骑士 ',
      speaking_style: '  ',
    });
    expect(updated.character.description).toBe('王国骑士');
    expect(updated.character.speaking_style).toBeUndefined();
  });

  it('更新与删除照常带上改之前的数据，供撤销使用', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const actions: ActionInfo[] = [];
    const tracked: ToolContext = { ...context, onAction: (action) => actions.push(action) };
    const term = await invoke(
      'create_term',
      { name: '魔力炉', translation: '魔力炉', description: '旧说明' },
      tracked,
    );
    await invoke('update_term', { term_id: term.term.id, description: '新说明' }, tracked);
    await invoke('delete_term', { term_id: term.term.id }, tracked);
    expect(actions.map((action) => [action.type, action.entity])).toEqual([
      ['create', 'term'],
      ['update', 'term'],
      ['delete', 'term'],
    ]);
    expect(actions[0]).not.toHaveProperty('previousData');
    expect(actions[1]).toMatchObject({
      data: { id: term.term.id, description: '新说明' },
      previousData: { id: term.term.id, description: '旧说明' },
    });
    expect(actions[2]).toMatchObject({
      data: { id: term.term.id, name: '魔力炉' },
      previousData: { id: term.term.id, description: '新说明' },
    });

    actions.length = 0;
    const character = await invoke(
      'create_character',
      { name: 'レオン', translation: '莱昂', speaking_style: '沉稳' },
      tracked,
    );
    const id = character.character.id;
    await invoke('update_character', { character_id: id, speaking_style: '冷峻' }, tracked);
    await invoke('delete_character', { character_id: id }, tracked);
    expect(actions[1]).toMatchObject({
      type: 'update',
      data: { id, speakingStyle: '冷峻' },
      previousData: { id, speakingStyle: '沉稳' },
    });
    expect(actions[2]).toMatchObject({
      type: 'delete',
      data: { id, name: 'レオン' },
      previousData: { id, speakingStyle: '冷峻' },
    });
    await expect(invoke('delete_term', { term_id: 'nope' })).rejects.toMatchObject({
      code: 'TERM_NOT_FOUND',
    });
    await expect(invoke('update_character', { character_id: 'nope' })).rejects.toMatchObject({
      code: 'CHARACTER_NOT_FOUND',
    });
  });

  it('关键词搜索与 get_* 的近似结果也匹配说明', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    await invoke('create_term', {
      name: '魔力炉',
      translation: '魔力炉',
      description: '王国的核心能源',
    });
    await invoke('create_term', { name: '白銀の塔', translation: '白银之塔' });
    await invoke('create_character', {
      name: 'レオン',
      translation: '莱昂',
      description: '守卫能源设施的骑士',
    });

    const terms = await invoke('search_terms_by_keywords', {
      keywords: ['能源'],
      include_memory: false,
    });
    expect(terms.terms.map((term: { name: string }) => term.name)).toEqual(['魔力炉']);
    // 只看译名时不匹配说明
    const translationOnly = await invoke('search_terms_by_keywords', {
      keywords: ['能源'],
      translation_only: true,
      include_memory: false,
    });
    expect(translationOnly.terms).toEqual([]);

    const fallback = await invoke('get_term', { name: '能源', include_memory: false });
    expect(fallback.terms.map((term: { name: string }) => term.name)).toEqual(['魔力炉']);

    const characters = await invoke('search_characters_by_keywords', {
      keywords: ['能源'],
      include_memory: false,
    });
    expect(characters.characters.map((char: { name: string }) => char.name)).toEqual(['レオン']);
    const characterFallback = await invoke('get_character', {
      name: '能源',
      include_memory: false,
    });
    expect(characterFallback.characters.map((char: { name: string }) => char.name)).toEqual([
      'レオン',
    ]);
  });

  it('get_term：同名的术语不止一个时拒绝，不随数组顺序选择', async () => {
    const { books } = await chapterTranslationFixture([translationChapter('c', '11111111')]);
    await books.updateBook(BOOK_ID, {
      terminologies: ['one', 'two'].map((id) => ({
        id,
        name: 'Same',
        translation: { id: `${id}-t`, translation: '同名术语', aiModelId: '' },
      })),
    });
    await expect(invoke('get_term', { name: 'Same', include_memory: false })).rejects.toMatchObject(
      { code: 'AMBIGUOUS_TERM_NAME' },
    );
  });

  it('list_memories：同一时刻的记忆按 ID 排，翻页顺序稳定', async () => {
    const memory = (id: string, at: number) => ({
      id,
      bookId: BOOK_ID,
      content: id,
      summary: id,
      createdAt: at,
      lastAccessedAt: at,
    });
    vi.spyOn(MemoryService, 'getAllMemories').mockResolvedValue([
      memory('m3', 5),
      memory('m1', 5),
      memory('m2', 9),
    ]);
    const page = await invoke('list_memories', { sort_by: 'createdAt' });
    expect(page.memories.map((entry: { id: string }) => entry.id)).toEqual(['m2', 'm1', 'm3']);
    expect(page).toMatchObject({ total: 3, count: 3, offset: 0, limit: 20, sort_by: 'createdAt' });
  });

  it('create_memory / update_memory / delete_memory：校验、查找与写入走基底，错误码不变', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const actions: ActionInfo[] = [];
    const tracked: ToolContext = { ...context, onAction: (action) => actions.push(action) };
    const created = await invoke(
      'create_memory',
      { content: ' 正文 ', summary: ' 摘要 ' },
      tracked,
    );
    expect(created).toMatchObject({ success: true, memory: { summary: '摘要' } });
    const id = created.memory.id;

    // 先报内容 / 摘要，再报 ID
    expect(await invoke('update_memory', { content: ' ', summary: '摘要' })).toMatchObject({
      success: false,
      error_code: 'MEMORY_CONTENT_REQUIRED',
    });
    expect(await invoke('update_memory', { content: '正文', summary: '摘要' })).toMatchObject({
      success: false,
      error_code: 'MEMORY_ID_REQUIRED',
    });
    expect(
      await invoke('update_memory', { memory_id: 'nope', content: '正文', summary: '摘要' }),
    ).toMatchObject({ success: false, error_code: 'MEMORY_NOT_FOUND' });

    const updated = await invoke(
      'update_memory',
      { memory_id: id, content: '新正文', summary: '新摘要' },
      tracked,
    );
    expect(updated).toMatchObject({ success: true, memory: { id, summary: '新摘要' } });
    expect(await invoke('delete_memory', { memory_id: id }, tracked)).toMatchObject({
      success: true,
    });
    expect(await invoke('delete_memory', { memory_id: id })).toMatchObject({
      success: false,
      error_code: 'MEMORY_NOT_FOUND',
    });
    expect(actions).toMatchObject([
      { type: 'create', entity: 'memory', data: { id, summary: '摘要' } },
      {
        type: 'update',
        entity: 'memory',
        data: { id, summary: '新摘要' },
        previousData: { id, summary: '摘要' },
      },
      { type: 'delete', entity: 'memory', data: { id, summary: '新摘要' } },
    ]);
  });
});
