import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Novel } from 'src/models/novel';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useSettingsStore } from 'src/stores/settings';
import { MemoryService } from 'src/services/memory-service';
import { TerminologyService } from 'src/services/terminology-service';
import { createAgentMcpKernel } from 'src/services/agent-mcp/kernel';
import { agentMcpWorldbuildingTools } from 'src/services/agent-mcp/tools/worldbuilding';

function createBook(): Novel {
  const now = new Date();
  return {
    id: 'book-wb-1',
    title: '世界观测试书',
    targetLanguage: 'zh-CN',
    volumes: [
      {
        id: 'vol-1',
        title: { original: '第一卷', translation: { id: 'vt-1', translation: '', aiModelId: '' } },
        chapters: [
          {
            id: 'ch-1',
            title: {
              original: '第一章',
              translation: { id: 'ct-1', translation: '', aiModelId: '' },
            },
            content: [],
            contentLoaded: true,
            createdAt: now,
            lastEdited: now,
          },
        ],
      },
    ],
    terminologies: [],
    characterSettings: [],
    createdAt: now,
    lastEdited: now,
  };
}

describe('AgentMcp worldbuilding tools', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    useContextStore().setCurrentBook(null);
    await useBooksStore().addBook(createBook());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('新增术语、角色、记忆的工具说明取自站内工具的同一份说明', async () => {
    const { describeTool } = await import('src/services/agent-base/tooling/tool-descriptions');
    const tool = (name: string) => agentMcpWorldbuildingTools.find((entry) => entry.name === name)!;
    const itemProps = (name: string, key: string) =>
      (
        tool(name).inputSchema.properties[key] as {
          items: { properties: Record<string, { description?: string }> };
        }
      ).items.properties;

    // 术语：什么该建条目、每个术语只留一个译名、描述要短
    expect(tool('upsert_terms').description).toContain(describeTool('create_term'));
    const termProps = itemProps('upsert_terms', 'terms');
    expect(termProps.translation?.description).toBe(
      describeTool('create_term.parameters.properties.translation'),
    );
    expect(termProps.description?.description).toBe(
      describeTool('create_term.parameters.properties.description'),
    );

    // 角色：全名为主名、不自动生成带敬语的别名、描述要短、说话口吻
    const charProps = itemProps('upsert_characters', 'characters');
    expect(charProps.name?.description).toBe(
      describeTool('create_character.parameters.properties.name'),
    );
    expect(charProps.aliases?.description).toBe(
      describeTool('create_character.parameters.properties.aliases'),
    );
    expect(charProps.speaking_style?.description).toBe(
      describeTool('create_character.parameters.properties.speaking_style'),
    );
    expect(tool('upsert_characters').description).toContain('禁止放术语');

    // 记忆：只记可复用的翻译决定，不记剧情
    const memory = tool('upsert_memory');
    expect(memory.description).toContain('严禁保存故事设定、背景、世界观、剧情及情节发展');
    const memoryProps = memory.inputSchema.properties as Record<string, { description?: string }>;
    expect(memoryProps.summary?.description).toBe(
      describeTool('create_memory.parameters.properties.summary'),
    );
    expect(memoryProps.content?.description).toBe(
      describeTool('create_memory.parameters.properties.content'),
    );
    expect(JSON.stringify(memory.inputSchema)).not.toContain('plot point');
  });

  it('upsert_terms 与 list_terms 支持批量新增和按名称/ID幂等更新', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });

    const createRes = await kernel.callTool(
      'upsert_terms',
      {
        book_id: 'book-wb-1',
        terms: [
          { name: '魔力炉', translation: '魔力炉', description: '核心能源' },
          { name: '白銀の塔', translation: '白银之塔' },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    expect(createRes.isError).toBe(false);
    const created = (
      createRes.data as { results: Array<{ id: string; action: string; name: string }> }
    ).results;
    expect(created.map((r) => r.action)).toEqual(['created', 'created']);

    // 按 name 幂等更新 + 按 id 更新
    const updateRes = await kernel.callTool(
      'upsert_terms',
      {
        book_id: 'book-wb-1',
        terms: [
          { name: '魔力炉', translation: '魔导炉', description: '改译为魔导炉' },
          { id: created[1]!.id, name: '白銀の塔', translation: '银白之塔' },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    expect(updateRes.isError).toBe(false);
    const updated = (updateRes.data as { results: Array<{ action: string }> }).results;
    expect(updated.map((r) => r.action)).toEqual(['updated', 'updated']);

    const listRes = await kernel.callTool(
      'list_terms',
      { book_id: 'book-wb-1', keyword: '魔' },
      { channel: 'desktop-mcp' },
    );
    expect(listRes.isError).toBe(false);
    const terms = (listRes.data as { terms: Array<{ name: string; translation: string }> }).terms;
    expect(terms).toHaveLength(1);
    expect(terms[0]?.translation).toBe('魔导炉');
  });

  it('给了 id 时只按 id 找要更新的条目：名称撞上别的条目时报冲突，不会改到那个条目', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    type Row = { id?: string; name: string; action: string; error?: string };
    const upsert = async (tool: 'upsert_terms' | 'upsert_characters', items: unknown[]) =>
      (
        (
          await kernel.callTool(
            tool,
            { book_id: 'book-wb-1', [tool === 'upsert_terms' ? 'terms' : 'characters']: items },
            { channel: 'desktop-mcp' },
          )
        ).data as { results: Row[] }
      ).results;

    for (const tool of ['upsert_terms', 'upsert_characters'] as const) {
      const [first, second] = await upsert(tool, [
        { name: `${tool}-甲`, translation: '甲的译名' },
        { name: `${tool}-乙`, translation: '乙的译名' },
      ]);
      // 用乙的 id、甲的名称提交：目标是乙，改名撞上甲，应当报冲突
      const [conflict] = await upsert(tool, [
        { id: second!.id, name: `${tool}-甲`, translation: '写错对象的译名' },
      ]);
      expect(conflict!.action).toBe('failed');
      // id 不存在时不退回按名称匹配
      const [missing] = await upsert(tool, [
        { id: 'no-such-id', name: `${tool}-甲`, translation: '写错对象的译名' },
      ]);
      expect(missing!.action).toBe('failed');

      const book = useBooksStore().getBookById('book-wb-1')!;
      const entries = tool === 'upsert_terms' ? book.terminologies : book.characterSettings;
      const translationOf = (id: string | undefined) =>
        (entries ?? []).find((entry) => entry.id === id)?.translation.translation;
      expect(translationOf(first!.id)).toBe('甲的译名');
      expect(translationOf(second!.id)).toBe('乙的译名');
    }
  });

  it('upsert_characters 与 list_characters 支持批量创建、别名与幂等更新', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });

    const createRes = await kernel.callTool(
      'upsert_characters',
      {
        book_id: 'book-wb-1',
        characters: [
          {
            name: 'レオン',
            translation: '莱昂',
            sex: 'male',
            speaking_style: '沉稳',
            aliases: [{ name: '黒騎士', translation: '黑骑士' }],
          },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    expect(createRes.isError).toBe(false);
    const created = (createRes.data as { results: Array<{ id: string; action: string }> }).results;
    expect(created[0]?.action).toBe('created');

    const updateRes = await kernel.callTool(
      'upsert_characters',
      {
        book_id: 'book-wb-1',
        characters: [
          {
            name: 'レオン',
            translation: '里昂',
            speaking_style: '克制冷峻',
          },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    expect(updateRes.isError).toBe(false);
    expect((updateRes.data as { results: Array<{ action: string }> }).results[0]?.action).toBe(
      'updated',
    );

    const listRes = await kernel.callTool(
      'list_characters',
      { book_id: 'book-wb-1' },
      { channel: 'desktop-mcp' },
    );
    const chars = (
      listRes.data as {
        characters: Array<{ name: string; translation: string; aliases: unknown[] }>;
      }
    ).characters;
    expect(chars).toHaveLength(1);
    expect(chars[0]?.translation).toBe('里昂');
    expect(chars[0]?.aliases).toHaveLength(1);
  });

  it('upsert_characters / upsert_terms 按补丁更新：省略的字段保留原值，更新时可只给 id；append_aliases 追加或改写单个别名而不覆盖其余别名', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    const call = async (tool: string, args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        tool,
        { book_id: 'book-wb-1', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as {
        results: Array<{ id?: string; name: string; action: string; error?: string }>;
      };
    };
    const longDescription = '長い紹介文。'.repeat(60);
    const created = await call('upsert_characters', {
      characters: [
        {
          name: 'レオン',
          translation: '莱昂',
          sex: 'male',
          description: longDescription,
          speaking_style: '沉稳',
          aliases: [{ name: '黒騎士', translation: '黑骑士' }],
        },
      ],
    });
    const id = created.results[0]!.id!;
    const stored = () => useBooksStore().getBookById('book-wb-1')!.characterSettings![0]!;
    // 别名的先后由存储层的合并决定，这里只比较内容
    const aliasPairs = () =>
      stored()
        .aliases.map((alias) => [alias.name, alias.translation.translation])
        .sort(([a], [b]) => a!.localeCompare(b!));

    // 只给 id 和要追加的别名：名称、译名、说明、口吻、已有别名都保留
    const appended = await call('upsert_characters', {
      characters: [{ id, append_aliases: [{ name: 'レオ', translation: '小莱' }] }],
    });
    expect(appended.results[0]).toMatchObject({ id, name: 'レオン', action: 'updated' });
    expect(stored()).toMatchObject({
      name: 'レオン',
      sex: 'male',
      description: longDescription,
      speakingStyle: '沉稳',
    });
    expect(stored().translation.translation).toBe('莱昂');
    expect(aliasPairs()).toEqual([
      ['レオ', '小莱'],
      ['黒騎士', '黑骑士'],
    ]);

    // 追加已有的别名名称时改写它的译名，不重复添加
    await call('upsert_characters', {
      characters: [
        { name: 'レオン', append_aliases: [{ name: '黒騎士', translation: '漆黑骑士' }] },
      ],
    });
    expect(aliasPairs()).toEqual([
      ['レオ', '小莱'],
      ['黒騎士', '漆黑骑士'],
    ]);

    // 按名称只补口吻，不传译名：译名与说明不变
    await call('upsert_characters', {
      characters: [{ name: 'レオン', speaking_style: '克制冷峻' }],
    });
    expect(stored()).toMatchObject({ speakingStyle: '克制冷峻', description: longDescription });
    expect(stored().translation.translation).toBe('莱昂');

    // aliases 仍是整体替换；空字符串清空说明
    await call('upsert_characters', {
      characters: [{ id, aliases: [{ name: 'レオ', translation: '小莱' }], description: '' }],
    });
    expect(aliasPairs()).toEqual([['レオ', '小莱']]);
    expect(stored().description).toBeUndefined();

    // 新建时名称和译名都必须给
    const missing = await call('upsert_characters', {
      characters: [{ name: '新キャラ', speaking_style: '活泼' }, { speaking_style: '活泼' }],
    });
    expect(missing.results.map((r) => r.action)).toEqual(['failed', 'failed']);
    expect(missing.results[0]!.error).toContain('translation');

    // 术语同样：只给说明时译名保留，只给 id 也能更新
    const term = (
      await call('upsert_terms', {
        terms: [{ name: '魔導具', translation: '魔导具', description: '魔力驱动的道具' }],
      })
    ).results[0]!;
    await call('upsert_terms', { terms: [{ name: '魔導具', description: '魔力驱动的器具' }] });
    await call('upsert_terms', { terms: [{ id: term.id, translation: '魔道具' }] });
    const storedTerm = useBooksStore().getBookById('book-wb-1')!.terminologies![0]!;
    expect(storedTerm).toMatchObject({ name: '魔導具', description: '魔力驱动的器具' });
    expect(storedTerm.translation.translation).toBe('魔道具');
  });

  it('upsert 的校验走基底、与站内工具一致：不合格的性别、别名、空白名称 / 译名、同名歧义整项报失败，不会悄悄忽略', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    type Row = { id?: string; name: string; action: string; error?: string };
    const upsert = async (items: unknown[]) =>
      (
        (
          await kernel.callTool(
            'upsert_characters',
            { book_id: 'book-wb-1', characters: items },
            { channel: 'desktop-mcp' },
          )
        ).data as { results: Row[] }
      ).results;
    const stored = () => useBooksStore().getBookById('book-wb-1')!.characterSettings ?? [];

    const [created] = await upsert([
      {
        name: ' レオン ',
        translation: ' 莱昂 ',
        sex: 'male',
        description: '  王国骑士  ',
        aliases: [{ name: ' 黒騎士 ', translation: ' 黑骑士 ' }],
      },
    ]);
    expect(created).toMatchObject({ name: 'レオン', action: 'created' });
    expect(stored()[0]).toMatchObject({ name: 'レオン', sex: 'male', description: '王国骑士' });
    const id = created!.id!;

    const failures = await upsert([
      { id, sex: 'robot' },
      { id, aliases: [{ name: 'レオ', translation: '' }] },
      { id, append_aliases: [{ name: '', translation: '小莱' }] },
      { id, aliases: 'レオ' },
      { id, translation: '   ' },
      { id, name: '  ' },
    ]);
    expect(failures.map((row) => row.action)).toEqual(Array(6).fill('failed'));
    expect(failures[0]!.error).toContain('sex');
    expect(failures[1]!.error).toContain('aliases');
    expect(failures[4]!.error).toContain('translation');
    expect(failures[5]!.error).toContain('name');
    // 失败的条目没有改动任何字段，别名也没有被清掉
    expect(stored()[0]).toMatchObject({ name: 'レオン', sex: 'male', description: '王国骑士' });
    expect(stored()[0]!.translation.translation).toBe('莱昂');
    expect(stored()[0]!.aliases.map((alias) => alias.name)).toEqual(['黒騎士']);

    // 空字符串的译名仍按省略处理，其余字段照常更新
    const [kept] = await upsert([{ id, translation: '', speaking_style: '沉稳' }]);
    expect(kept!.action).toBe('updated');
    expect(stored()[0]).toMatchObject({ speakingStyle: '沉稳' });
    expect(stored()[0]!.translation.translation).toBe('莱昂');

    // 同名的条目不止一个时按名称更新不猜
    await useBooksStore().updateBook('book-wb-1', {
      characterSettings: [
        ...stored(),
        ...['one', 'two'].map((dup) => ({
          id: dup,
          name: 'Same',
          sex: undefined,
          aliases: [],
          translation: { id: `${dup}-t`, translation: '同名', aiModelId: '' },
        })),
      ],
    });
    const [ambiguous] = await upsert([{ name: 'Same', description: '写给谁？' }]);
    expect(ambiguous).toMatchObject({ name: 'Same', action: 'failed' });
    expect(ambiguous!.error).toContain('id');
    expect(stored().filter((char) => char.name === 'Same' && char.description)).toEqual([]);
  });

  it('upsert_memory 与 search_memories 支持新增、更新和检索记忆', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });

    const createRes = await kernel.callTool(
      'upsert_memory',
      {
        book_id: 'book-wb-1',
        summary: '王国议会通过远征法案',
        content: '在第三章结尾，王国议会正式投票通过向北方冰原派遣远征军。',
      },
      { channel: 'desktop-mcp' },
    );
    expect(createRes.isError).toBe(false);
    const memId = (createRes.data as { id: string; action: string }).id;
    expect((createRes.data as { action: string }).action).toBe('created');

    const updateRes = await kernel.callTool(
      'upsert_memory',
      {
        book_id: 'book-wb-1',
        memory_id: memId,
        summary: '王国议会通过北方远征法案',
        content: '在第三章结尾，王国议会以微弱优势通过北方冰原远征法案。',
      },
      { channel: 'desktop-mcp' },
    );
    expect(updateRes.isError).toBe(false);
    expect((updateRes.data as { action: string }).action).toBe('updated');

    const searchRes = await kernel.callTool(
      'search_memories',
      { book_id: 'book-wb-1', query: '北方远征', limit: 5 },
      { channel: 'desktop-mcp' },
    );
    expect(searchRes.isError).toBe(false);
    const memories = (searchRes.data as { memories: Array<{ id: string; summary: string }> })
      .memories;
    expect(memories.some((m) => m.id === memId)).toBe(true);
  });

  it('search_memories 按相关度排序返回并带上分数，不套用翻译注入的严格阈值', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    const entries: Array<[string, string]> = [
      ['魔王与地球', '第16卷：魔王开始侵攻地球。'],
      ['女神的委托', '女神委托勇者前往地球。'],
      ['奶奶登场', '勇者的奶奶在第16卷登场。'],
      ['无关条目', '关于料理比赛的记录。'],
    ];
    for (const [summary, content] of entries) {
      await kernel.callTool(
        'upsert_memory',
        { book_id: 'book-wb-1', summary, content },
        { channel: 'desktop-mcp' },
      );
    }
    const searchSpy = vi.spyOn(MemoryService, 'searchMemoriesWithScores');

    const query = '第16卷 魔王 地球 女神 勇者 奶奶';
    const res = await kernel.callTool(
      'search_memories',
      { book_id: 'book-wb-1', query, limit: 10 },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError).toBe(false);
    // 外部 Agent 的主动搜索用「排序」方式，条数由 limit 决定
    expect(searchSpy).toHaveBeenCalledWith('book-wb-1', query, 10, 'zh-CN', { ranked: true });
    const memories = (res.data as { memories: Array<{ summary: string; score: number }> }).memories;
    expect(memories.map((m) => m.summary).sort()).toEqual(
      ['奶奶登场', '女神的委托', '魔王与地球'].sort(),
    );
    const scores = memories.map((m) => m.score);
    expect(scores.every((score) => typeof score === 'number')).toBe(true);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);

    const limited = await kernel.callTool(
      'search_memories',
      { book_id: 'book-wb-1', query, limit: 2 },
      { channel: 'desktop-mcp' },
    );
    expect((limited.data as { memories: unknown[] }).memories).toHaveLength(2);
  });

  it('get_special_instructions 与 update_special_instructions 支持书级与章级读写', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });

    const updateBookRes = await kernel.callTool(
      'update_special_instructions',
      {
        book_id: 'book-wb-1',
        translation_instructions: '全书保持轻小说口语风格',
        polish_instructions: '润色时减少被动语态',
      },
      { channel: 'desktop-mcp' },
    );
    expect(updateBookRes.isError).toBe(false);

    const updateChapRes = await kernel.callTool(
      'update_special_instructions',
      {
        book_id: 'book-wb-1',
        chapter_id: 'ch-1',
        translation_instructions: '本章战斗节奏紧凑',
      },
      { channel: 'desktop-mcp' },
    );
    expect(updateChapRes.isError).toBe(false);

    const getRes = await kernel.callTool(
      'get_special_instructions',
      { book_id: 'book-wb-1', chapter_id: 'ch-1' },
      { channel: 'desktop-mcp' },
    );
    expect(getRes.isError).toBe(false);
    const data = getRes.data as {
      book: { translation_instructions: string; polish_instructions: string };
      chapter: { translation_instructions: string };
    };
    expect(data.book.translation_instructions).toBe('全书保持轻小说口语风格');
    expect(data.book.polish_instructions).toBe('润色时减少被动语态');
    expect(data.chapter.translation_instructions).toBe('本章战斗节奏紧凑');
  });

  it('update_special_instructions 默认把新规则追加到已有指令之后（与站内一致），mode: "replace" 才整体替换，未知 mode 报错而不覆盖', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    const call = (args: Record<string, unknown>) =>
      kernel.callTool(
        'update_special_instructions',
        { book_id: 'book-wb-1', ...args },
        { channel: 'desktop-mcp' },
      );
    const read = async (chapterId?: string) => {
      const res = await kernel.callTool(
        'get_special_instructions',
        { book_id: 'book-wb-1', ...(chapterId ? { chapter_id: chapterId } : {}) },
        { channel: 'desktop-mcp' },
      );
      return res.data as {
        book: Record<string, string>;
        chapter?: Record<string, string>;
      };
    };

    // 原指令为空时追加不留多余换行
    expect(
      (await call({ mode: 'append', translation_instructions: '  保留原文的「」『』  ' })).isError,
    ).toBe(false);
    expect((await read()).book.translation_instructions).toBe('保留原文的「」『』');

    // 已有指令时按行追加，只改传入的字段，结果里带上写入后的全文
    const appended = await call({
      mode: 'append',
      translation_instructions: '标题格式：第X话　标题',
    });
    expect(appended.isError).toBe(false);
    expect(appended.data).toMatchObject({
      mode: 'append',
      instructions: { translation_instructions: '保留原文的「」『』\n标题格式：第X话　标题' },
    });
    expect(appended.data).not.toHaveProperty('instructions.polish_instructions');
    expect((await read()).book.translation_instructions).toBe(
      '保留原文的「」『』\n标题格式：第X话　标题',
    );

    // 章节级同样可以追加；不传 mode 就是追加
    await call({ chapter_id: 'ch-1', translation_instructions: '本章战斗节奏紧凑' });
    const defaulted = await call({
      chapter_id: 'ch-1',
      translation_instructions: '招式名保留原文',
    });
    expect(defaulted.data).toMatchObject({ mode: 'append' });
    expect((await read('ch-1')).chapter!.translation_instructions).toBe(
      '本章战斗节奏紧凑\n招式名保留原文',
    );

    // replace：整体替换
    await call({ mode: 'replace', translation_instructions: '替换后的指令' });
    expect((await read()).book.translation_instructions).toBe('替换后的指令');

    // 未知 mode、append 空内容：报错，原指令不变
    const badMode = await call({ mode: 'merge', translation_instructions: '新规则' });
    expect(badMode.isError).toBe(true);
    expect(badMode.text).toContain('INVALID_ARGS');
    const emptyAppend = await call({ mode: 'append', translation_instructions: '   ' });
    expect(emptyAppend.isError).toBe(true);
    expect((await read()).book.translation_instructions).toBe('替换后的指令');

    // 术语说明：无歧义的日常词不建，有多种常见译法、需要全书统一的词要建
    const termsTool = agentMcpWorldbuildingTools.find((t) => t.name === 'upsert_terms')!;
    expect(termsTool.description).toMatch(/多种常见译法[^。]*全书统一/);
    expect(termsTool.description).not.toMatch(/不为通用词汇/);

    // schema 里列出 mode，客户端才不会把它当成未知参数
    const schema = agentMcpWorldbuildingTools.find((t) => t.name === 'update_special_instructions')!
      .inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(schema.mode?.enum).toEqual(['append', 'replace']);
  });

  it('list_terms 与 list_characters 支持分页和精简输出，设定很多的书不会一次塞满上下文', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    await kernel.callTool(
      'upsert_terms',
      {
        book_id: 'book-wb-1',
        terms: [1, 2, 3, 4, 5].map((n) => ({
          name: `用語${n}`,
          translation: `术语${n}`,
          description: `很长的说明${n}`,
        })),
      },
      { channel: 'desktop-mcp' },
    );
    type TermPage = {
      total: number;
      has_more: boolean;
      next_offset: number | null;
      terms: Array<Record<string, unknown>>;
    };
    const listTerms = async (args: Record<string, unknown>) =>
      (
        await kernel.callTool(
          'list_terms',
          { book_id: 'book-wb-1', ...args },
          { channel: 'desktop-mcp' },
        )
      ).data as TermPage;

    // 默认仍返回全部，带完整说明
    const all = await listTerms({});
    expect(all.total).toBe(5);
    expect(all.terms).toHaveLength(5);
    expect(all.has_more).toBe(false);
    expect(String(all.terms[0]?.description)).toContain('很长的说明');

    const page = await listTerms({ limit: 2, offset: 2, compact: true });
    expect(page.total).toBe(5);
    // 翻页顺序与不分页时一致
    expect(page.terms.map((t) => t.name)).toEqual(all.terms.slice(2, 4).map((t) => t.name));
    expect(page.has_more).toBe(true);
    expect(page.next_offset).toBe(4);
    // 精简输出只有 ID、名称与译法
    expect(Object.keys(page.terms[0]!).sort()).toEqual(['id', 'name', 'translation']);

    // 关键词过滤后的总数与分页都按过滤结果算
    const filtered = await listTerms({ keyword: '用語5', limit: 10 });
    expect(filtered.total).toBe(1);
    expect(filtered.has_more).toBe(false);

    await kernel.callTool(
      'upsert_characters',
      {
        book_id: 'book-wb-1',
        characters: [
          {
            name: 'レオン',
            translation: '莱昂',
            sex: 'male',
            description: '很长的角色说明',
            speaking_style: '粗鲁',
            aliases: [{ name: 'レオ', translation: '莱奥' }],
          },
          { name: 'ミナ', translation: '米娜' },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    const chars = (
      await kernel.callTool(
        'list_characters',
        { book_id: 'book-wb-1', limit: 1, compact: true },
        { channel: 'desktop-mcp' },
      )
    ).data as {
      total: number;
      has_more: boolean;
      characters: Array<Record<string, unknown>>;
    };
    expect(chars.total).toBe(2);
    expect(chars.has_more).toBe(true);
    // 精简输出保留别名（翻译时要靠它认人），去掉说明与说话风格
    expect(Object.keys(chars.characters[0]!).sort()).toEqual([
      'aliases',
      'id',
      'name',
      'translation',
    ]);
    const leon = (
      await kernel.callTool(
        'list_characters',
        { book_id: 'book-wb-1', keyword: 'レオン', compact: true },
        { channel: 'desktop-mcp' },
      )
    ).data as { characters: Array<Record<string, unknown>> };
    expect(leon.characters[0]).toMatchObject({
      name: 'レオン',
      translation: '莱昂',
      aliases: [{ name: 'レオ', translation: '莱奥' }],
    });
  });

  it('list_terms 与 list_characters 的关键词过滤可选模糊匹配，最接近的排在前面', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    await kernel.callTool(
      'upsert_terms',
      {
        book_id: 'book-wb-1',
        terms: [
          { name: 'エロ聖女', translation: '色情圣女' },
          { name: '聖銀騎士団', translation: '圣银骑士团' },
          { name: '魔力炉', translation: '魔力炉' },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    const listTerms = async (args: Record<string, unknown>) =>
      (
        await kernel.callTool(
          'list_terms',
          { book_id: 'book-wb-1', ...args },
          { channel: 'desktop-mcp' },
        )
      ).data as { total: number; terms: Array<{ name: string }> };

    // 默认精确：写错一个字就找不到
    expect((await listTerms({ keyword: 'エロ性女' })).total).toBe(0);
    // 模糊：能找到，且不会把无关的条目带出来
    const fuzzy = await listTerms({ keyword: 'エロ性女', fuzzy: true });
    expect(fuzzy.terms.map((t) => t.name)).toEqual(['エロ聖女']);
    // 模糊匹配也看译名
    expect((await listTerms({ keyword: '圣银骑土团', fuzzy: true })).terms[0]?.name).toBe(
      '聖銀騎士団',
    );
    // 没有关键词时 fuzzy 不起作用，照常列出全部
    expect((await listTerms({ fuzzy: true })).total).toBe(3);

    await kernel.callTool(
      'upsert_characters',
      {
        book_id: 'book-wb-1',
        characters: [
          {
            name: 'アレクサンドラ',
            translation: '亚历山德拉',
            aliases: [{ name: 'サンドラ姫殿下', translation: '桑德拉公主殿下' }],
          },
          { name: 'ミナ', translation: '米娜' },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    const listChars = async (args: Record<string, unknown>) =>
      (
        await kernel.callTool(
          'list_characters',
          { book_id: 'book-wb-1', ...args },
          { channel: 'desktop-mcp' },
        )
      ).data as { total: number; characters: Array<{ name: string }> };
    expect((await listChars({ keyword: 'アレクサンドロ' })).total).toBe(0);
    expect(
      (await listChars({ keyword: 'アレクサンドロ', fuzzy: true })).characters.map((c) => c.name),
    ).toEqual(['アレクサンドラ']);
    // 别名同样参与模糊匹配
    expect(
      (await listChars({ keyword: 'サンドラ妃殿下', fuzzy: true })).characters.map((c) => c.name),
    ).toEqual(['アレクサンドラ']);
  });

  it('delete_terms 与 delete_characters 按 ID 批量删除，找不到的逐项报告', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });

    const terms = (
      (
        await kernel.callTool(
          'upsert_terms',
          {
            book_id: 'book-wb-1',
            terms: [
              { name: '魔力炉', translation: '魔力炉' },
              { name: '白銀の塔', translation: '白银之塔' },
            ],
          },
          { channel: 'desktop-mcp' },
        )
      ).data as { results: Array<{ id: string }> }
    ).results;

    const deleteRes = await kernel.callTool(
      'delete_terms',
      { book_id: 'book-wb-1', term_ids: [terms[0]!.id, 'missing-id'] },
      { channel: 'desktop-mcp' },
    );
    expect(deleteRes.isError).toBe(false);
    expect(deleteRes.data).toMatchObject({
      deleted_count: 1,
      results: [
        { id: terms[0]!.id, name: '魔力炉', action: 'deleted' },
        { id: 'missing-id', action: 'not_found' },
      ],
    });
    expect(
      (useBooksStore().getBookById('book-wb-1')?.terminologies ?? []).map((t) => t.name),
    ).toEqual(['白銀の塔']);

    const chars = (
      (
        await kernel.callTool(
          'upsert_characters',
          { book_id: 'book-wb-1', characters: [{ name: 'レオン', translation: '莱昂' }] },
          { channel: 'desktop-mcp' },
        )
      ).data as { results: Array<{ id: string }> }
    ).results;
    const deleteCharRes = await kernel.callTool(
      'delete_characters',
      { book_id: 'book-wb-1', character_ids: [chars[0]!.id] },
      { channel: 'desktop-mcp' },
    );
    expect(deleteCharRes.data).toMatchObject({
      deleted_count: 1,
      results: [{ id: chars[0]!.id, name: 'レオン', action: 'deleted' }],
    });
    expect(useBooksStore().getBookById('book-wb-1')?.characterSettings ?? []).toEqual([]);
  });

  it('删除失败的条目仍带名称（存储层拒绝时）', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    const call = (name: string, args: Record<string, unknown>) =>
      kernel.callTool(name, { book_id: 'book-wb-1', ...args }, { channel: 'desktop-mcp' });
    const created = (
      (await call('upsert_terms', { terms: [{ name: '魔力炉', translation: '魔力炉' }] })).data as {
        results: Array<{ id: string }>;
      }
    ).results;
    vi.spyOn(TerminologyService, 'deleteTerminology').mockRejectedValue(new Error('存储失败'));
    expect((await call('delete_terms', { term_ids: [created[0]!.id] })).data).toMatchObject({
      deleted_count: 0,
      results: [{ id: created[0]!.id, name: '魔力炉', action: 'failed', error: '存储失败' }],
    });

    const memory = await MemoryService.createMemory('book-wb-1', '正文', '摘要一');
    vi.spyOn(MemoryService, 'deleteMemory').mockRejectedValue(new Error('存储失败'));
    expect((await call('delete_memories', { memory_ids: [memory.id] })).data).toMatchObject({
      deleted_count: 0,
      results: [{ id: memory.id, name: '摘要一', action: 'failed', error: '存储失败' }],
    });
  });

  it('delete_memories 按 ID 删除记忆；list_memories 分页列出全部记忆，默认不带正文', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });

    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const res = await kernel.callTool(
        'upsert_memory',
        { book_id: 'book-wb-1', summary: `记忆${n}`, content: `第${n}条记忆的正文` },
        { channel: 'desktop-mcp' },
      );
      ids.push((res.data as { id: string }).id);
    }

    const listRes = await kernel.callTool(
      'list_memories',
      { book_id: 'book-wb-1', limit: 2 },
      { channel: 'desktop-mcp' },
    );
    expect(listRes.isError).toBe(false);
    const page = listRes.data as {
      total: number;
      has_more: boolean;
      next_offset: number | null;
      memories: Array<{ id: string; summary: string; content?: string }>;
    };
    expect(page.total).toBe(3);
    expect(page.memories).toHaveLength(2);
    expect(page.has_more).toBe(true);
    expect(page.next_offset).toBe(2);
    expect(page.memories[0]).not.toHaveProperty('content');

    const rest = (
      await kernel.callTool(
        'list_memories',
        { book_id: 'book-wb-1', limit: 2, offset: 2, include_content: true },
        { channel: 'desktop-mcp' },
      )
    ).data as { has_more: boolean; memories: Array<{ id: string; content?: string }> };
    expect(rest.memories).toHaveLength(1);
    expect(rest.has_more).toBe(false);
    expect(rest.memories[0]?.content).toContain('条记忆的正文');
    // 两页合起来恰好是全部记忆，没有重复
    expect([...page.memories, ...rest.memories].map((m) => m.id).sort()).toEqual([...ids].sort());

    // sort_by 与站内的同名工具相同：默认按创建时间，可改为按最后访问时间
    const listTool = agentMcpWorldbuildingTools.find((t) => t.name === 'list_memories')!;
    expect(
      (listTool.inputSchema.properties as Record<string, { enum?: string[] }>).sort_by?.enum,
    ).toEqual(['createdAt', 'lastAccessedAt']);
    const { MemoryService } = await import('src/services/memory-service');
    const stored = await MemoryService.getAllMemories('book-wb-1');
    const byAccess = [...stored]
      .sort((a, b) => b.lastAccessedAt - a.lastAccessedAt || a.id.localeCompare(b.id))
      .map((m) => m.id);
    const sorted = (
      await kernel.callTool(
        'list_memories',
        { book_id: 'book-wb-1', sort_by: 'lastAccessedAt' },
        { channel: 'desktop-mcp' },
      )
    ).data as { sort_by: string; memories: Array<{ id: string }> };
    expect(sorted.sort_by).toBe('lastAccessedAt');
    expect(sorted.memories.map((m) => m.id)).toEqual(byAccess);

    const deleteRes = await kernel.callTool(
      'delete_memories',
      { book_id: 'book-wb-1', memory_ids: [ids[0]!, 'missing-memory'] },
      { channel: 'desktop-mcp' },
    );
    expect(deleteRes.data).toMatchObject({
      deleted_count: 1,
      results: [
        { id: ids[0]!, action: 'deleted' },
        { id: 'missing-memory', action: 'not_found' },
      ],
    });
    const after = (
      await kernel.callTool('list_memories', { book_id: 'book-wb-1' }, { channel: 'desktop-mcp' })
    ).data as { total: number };
    expect(after.total).toBe(2);
  });

  it('删除类工具在「翻译与编辑」权限下可用，只读权限下被拦截；ID 列表为空时报错', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });

    await useSettingsStore().updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });
    const names = kernel.listTools('desktop-mcp').map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['delete_terms', 'delete_characters', 'delete_memories']),
    );

    const empty = await kernel.callTool(
      'delete_terms',
      { book_id: 'book-wb-1', term_ids: [] },
      { channel: 'desktop-mcp' },
    );
    expect(empty.errorCode).toBe('INVALID_ARGS');

    await useSettingsStore().updateAgentMcpSettings({ permissionMode: 'read_only' });
    for (const [tool, key] of [
      ['delete_terms', 'term_ids'],
      ['delete_characters', 'character_ids'],
      ['delete_memories', 'memory_ids'],
    ] as const) {
      const denied = await kernel.callTool(
        tool,
        { book_id: 'book-wb-1', [key]: ['x'] },
        { channel: 'desktop-mcp' },
      );
      expect(denied.errorCode).toBe('PERMISSION_DENIED');
    }
    expect(kernel.listTools('desktop-mcp').map((t) => t.name)).toContain('list_memories');
  });

  it('upsert_memory 在指定不存在的 memory_id 时返回结构化 MEMORY_NOT_FOUND 错误', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpWorldbuildingTools });
    await useSettingsStore().updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });
    const res = await kernel.callTool(
      'upsert_memory',
      {
        book_id: 'book-wb-1',
        memory_id: 'nonexistent-mem-id',
        summary: '摘要',
        content: '正文',
      },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError).toBe(true);
    expect(res.errorCode).toBe('MEMORY_NOT_FOUND');
  });
});
