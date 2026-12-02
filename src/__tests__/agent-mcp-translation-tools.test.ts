import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Novel } from 'src/models/novel';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useSettingsStore } from 'src/stores/settings';
import { MemoryService } from 'src/services/memory-service';
import {
  clearLastScoreBreakdowns,
  getLastScoreBreakdowns,
} from 'src/services/agent-base/chunk/chunk-memories';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { createAgentMcpKernel } from 'src/services/agent-mcp/kernel';
import { agentMcpTranslationTools } from 'src/services/agent-mcp/tools/translation';

function createTestBook(overrides: Partial<Novel> = {}): Novel {
  const now = new Date();
  return {
    id: 'book-trans-1',
    title: '月光之城',
    author: '作者',
    targetLanguage: 'zh-CN',
    translationInstructions: '保持诗意语风',
    terminologies: [
      {
        id: 'term-1',
        name: '月光石',
        description: '发光矿石',
        translation: { id: 'tt-1', translation: '月光石', aiModelId: 'm1' },
      },
    ],
    characterSettings: [
      {
        id: 'char-1',
        name: 'アリス',
        sex: 'female',
        description: '主角',
        speakingStyle: '礼貌温柔',
        translation: { id: 'ct-1', translation: '爱丽丝', aiModelId: 'm1' },
        aliases: [],
      },
    ],
    volumes: [
      {
        id: 'vol-1',
        title: {
          original: '第一卷',
          translation: { id: 'vt-1', translation: '第一卷', aiModelId: '' },
        },
        chapters: [
          {
            id: 'ch-1',
            title: {
              original: '第1話 月光',
              translation: { id: 'cht-1', translation: '', aiModelId: '' },
            },
            translationInstructions: '本章偏向对话节奏',
            contentLoaded: true,
            content: [
              {
                id: 'p0000001',
                text: 'アリスは静かに窓を開けた。',
                selectedTranslationId: 'tr-init-1',
                translations: [
                  {
                    id: 'tr-init-1',
                    translation: '爱丽丝静静地推开了窗。',
                    aiModelId: 'builtin-model-1',
                    language: 'zh-CN',
                  },
                ],
              },
              {
                id: 'p0000002',
                text: '机の上には月光石が輝いていた。',
                selectedTranslationId: '',
                translations: [],
              },
              {
                id: 'p0000003',
                text: '「今夜は星がきれいですね」とアリスは言った。',
                selectedTranslationId: '',
                translations: [],
              },
              {
                id: 'p0000004',
                text: '遠くから鐘の音が響いてくる。',
                selectedTranslationId: '',
                translations: [],
              },
            ],
            createdAt: now,
            lastEdited: now,
          },
        ],
      },
    ],
    createdAt: now,
    lastEdited: now,
    ...overrides,
  };
}

describe('AgentMcp translation tools', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    useContextStore().setCurrentBook(null);
    clearLastScoreBreakdowns();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('get_translation_chunk 打包待翻段落、前文衔接、命中术语/角色、记忆与特殊指令，且不改写 getLastScoreBreakdowns', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    await MemoryService.createMemory(
      book.id,
      'アリスは月光石を大切にしている。',
      '爱丽丝珍视月光石',
    );

    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'get_translation_chunk',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        mode: 'untranslated',
        context_before: 2,
      },
      { channel: 'desktop-mcp' },
    );

    expect(res.isError).toBe(false);
    const data = res.data as {
      target_language: string;
      paragraphs: Array<{ id: string; text: string }>;
      context_before: Array<{ id: string; translation: string }>;
      matched_terms: Array<{ name: string; translation: string }>;
      matched_characters: Array<{ name: string; translation: string }>;
      memories: Array<{ summary: string }>;
      special_instructions: string;
      remaining_untranslated_count: number;
    };

    expect(data.target_language).toBe('zh-CN');
    expect(data.paragraphs.map((p) => p.id)).toEqual(['p0000002', 'p0000003', 'p0000004']);
    expect(data.context_before).toHaveLength(1);
    expect(data.context_before[0]?.translation).toBe('爱丽丝静静地推开了窗。');
    expect(data.matched_terms.some((t) => t.name === '月光石')).toBe(true);
    expect(data.matched_characters.some((c) => c.name === 'アリス')).toBe(true);
    expect(data.memories.some((m) => m.summary.includes('月光石'))).toBe(true);
    expect(data.special_instructions).toContain('本章偏向对话节奏');
    expect(data.remaining_untranslated_count).toBe(3);

    // 只读 selectRelevantMemoriesForChunk 绝不能污染站内任务的打分明细缓存
    expect(getLastScoreBreakdowns(book.id)).toBeUndefined();
  });

  it('术语很多的书里，取翻译块仍能带出与本块相关的记忆（不被全书术语数量稀释）', async () => {
    // 60 个与本块无关的术语：记忆相关性只应按本块命中的术语和角色计算
    const unrelatedTerms = Array.from({ length: 60 }, (_, i) => ({
      id: `term-x-${i}`,
      name: `無関係語${i}`,
      translation: { id: `tt-x-${i}`, translation: `无关词${i}`, aiModelId: 'm1' },
    }));
    const base = createTestBook();
    const book = createTestBook({
      terminologies: [...(base.terminologies ?? []), ...unrelatedTerms],
    });
    await useBooksStore().addBook(book);
    await MemoryService.createMemory(
      book.id,
      'アリスは月光石を大切にしている。',
      '爱丽丝珍视月光石',
    );

    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1' },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError).toBe(false);
    const data = res.data as {
      matched_terms: Array<{ name: string }>;
      memories: Array<{ summary: string }>;
    };
    expect(data.matched_terms.map((t) => t.name)).toEqual(['月光石']);
    expect(data.memories.map((m) => m.summary)).toEqual(['爱丽丝珍视月光石']);
  });

  it('没有本地嵌入时，记忆里记下的原文写法出现在本块正文里就能带出，不被较新的剧情记忆挤掉', async () => {
    const base = createTestBook();
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                {
                  id: 'p0000001',
                  text: '新しいお嫁さんが来た、とアリスは言った。',
                  selectedTranslationId: '',
                  translations: [],
                },
                {
                  id: 'p0000002',
                  text: '【朗報・速報】フィン(・・・)が帰ってきた。',
                  selectedTranslationId: '',
                  translations: [],
                },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const day = 24 * 60 * 60 * 1000;
    const old = { createdAt: Date.now() - 90 * day, lastAccessedAt: Date.now() - 90 * day };
    const add = (id: string, summary: string, content: string, timestamps?: typeof old) =>
      MemoryService.createMemoryWithId(book.id, id, content, summary, timestamps);
    // 三条翻译约定：摘要里带着原文写法；一条刚用过，两条是很久以前记下的
    await add('m-bride', 'お嫁さん 统一译作「老婆」', '不译作新娘、媳妇。');
    await add('m-news', '弹幕标题【朗報】译作【好消息】', '保留方括号。', old);
    await add('m-dots', '傍点写法 (・・) 保留在译名后', '如 芬恩(・・・)。', old);
    // 刚写下的剧情记忆，提到了本块命中的角色
    await add('m-plot', '第 350 话剧情梗概', 'アリス在王都遇到了旧友，两人一起调查失踪案。');
    // 与本块无关的约定
    await add('m-other', '魔導列車 译作「魔导列车」', '不译作魔法火车。', old);

    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1' },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError, res.text).toBe(false);
    const ids = (res.data as { memories: Array<{ id: string }> }).memories.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['m-bride', 'm-news', 'm-dots']));
    expect(ids).not.toContain('m-other');
  });

  it('角色用姓或名单独出现、带敬称时也能命中（与站内翻译用同一套匹配）', async () => {
    const base = createTestBook();
    const book = createTestBook({
      characterSettings: [
        {
          id: 'char-yu',
          name: '月岡 優',
          sex: 'female',
          description: '学姐',
          speakingStyle: '',
          translation: { id: 'ct-yu', translation: '月冈优', aiModelId: 'm1' },
          aliases: [
            {
              name: '優ちゃん',
              translation: { id: 'at-yu', translation: '小优', aiModelId: 'm1' },
            },
          ],
        },
      ],
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                {
                  id: 'p0000001',
                  text: '「優さん、おはようございます」',
                  selectedTranslationId: '',
                  translations: [],
                },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);

    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1' },
      { channel: 'desktop-mcp' },
    );
    const data = res.data as { matched_characters: Array<{ name: string; translation: string }> };
    expect(data.matched_characters).toEqual([
      expect.objectContaining({ name: '月岡 優', translation: '月冈优' }),
    ]);
  });

  it('原文把术语或角色名写错字时，取翻译块把它们列为「可能相关」并给出原文写法', async () => {
    const base = createTestBook();
    const book = createTestBook({
      terminologies: [
        {
          id: 'term-saint',
          name: 'エロ聖女',
          translation: { id: 'tt-s', translation: '色情圣女', aiModelId: 'm1' },
        },
      ],
      characterSettings: [
        {
          id: 'char-alex',
          name: 'アレクサンドラ',
          sex: 'female',
          description: '',
          speakingStyle: '',
          translation: { id: 'ct-a', translation: '亚历山德拉', aiModelId: 'm1' },
          aliases: [],
        },
      ],
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                {
                  id: 'p0000001',
                  text: 'エロ性女と呼ばれたアレクサンドロは笑った。',
                  selectedTranslationId: '',
                  translations: [],
                },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const data = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-1' },
        { channel: 'desktop-mcp' },
      )
    ).data as {
      matched_terms: unknown[];
      matched_characters: unknown[];
      possible_terms: Array<Record<string, unknown>>;
      possible_characters: Array<Record<string, unknown>>;
    };
    // 不是确定命中，单独列出
    expect(data.matched_terms).toEqual([]);
    expect(data.matched_characters).toEqual([]);
    expect(data.possible_terms).toEqual([
      expect.objectContaining({
        name: 'エロ聖女',
        translation: '色情圣女',
        text_in_source: 'エロ性女',
      }),
    ]);
    expect(data.possible_characters).toEqual([
      expect.objectContaining({
        name: 'アレクサンドラ',
        translation: '亚历山德拉',
        text_in_source: 'アレクサンドロ',
      }),
    ]);
  });

  it('确定命中的角色不会同时出现在「可能相关」里', async () => {
    const base = createTestBook();
    const book = createTestBook({
      terminologies: [],
      characterSettings: [
        {
          id: 'char-alicia',
          name: 'アリシア・ラ・アエラス',
          sex: 'female',
          description: '',
          speakingStyle: '',
          translation: { id: 'ct-al', translation: '艾莉西亚', aiModelId: 'm1' },
          aliases: [],
        },
      ],
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                {
                  id: 'p0000001',
                  text: 'アリシア・ラ・アエラスは頷いた。「アリア、行こう」',
                  selectedTranslationId: '',
                  translations: [],
                },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const data = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-1' },
        { channel: 'desktop-mcp' },
      )
    ).data as {
      matched_characters: Array<{ name: string }>;
      possible_characters: unknown[];
    };
    expect(data.matched_characters.map((c) => c.name)).toEqual(['アリシア・ラ・アエラス']);
    expect(data.possible_characters).toEqual([]);
  });

  it('新章节的第一块带上上一章末尾的已译段落，以及最近几章的标题译法', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const translated = (id: string, text: string, translation: string) => ({
      id,
      text,
      selectedTranslationId: `tr-${id}`,
      translations: [
        { id: `tr-${id}`, translation, aiModelId: 'builtin-model-1', language: 'zh-CN' as const },
      ],
    });
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...firstChapter,
              id: 'ch-prev',
              title: {
                original: '６９５話　前夜',
                translation: { id: 'cht-p', translation: '６９５话　前夜', aiModelId: '' },
              },
              content: [
                translated('pa000001', '一行目。', '第一行。'),
                translated('pa000002', '二行目。', '第二行。'),
                { id: 'pa000003', text: '', selectedTranslationId: '', translations: [] },
                translated('pa000004', '「また明日」', '「明天见」'),
                // 章末的分隔线不算正文，不占衔接的名额
                translated('pa00004b', '---', '---'),
                // 末尾没译的段落不算衔接
                { id: 'pa000005', text: '未訳の行。', selectedTranslationId: '', translations: [] },
              ],
            },
            {
              ...firstChapter,
              id: 'ch-new',
              title: {
                original: '６９６話　朝',
                translation: { id: 'cht-n', translation: '', aiModelId: '' },
              },
              content: [
                { id: 'pb000001', text: '朝が来た。', selectedTranslationId: '', translations: [] },
                { id: 'pb000002', text: '鳥が鳴く。', selectedTranslationId: '', translations: [] },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });

    const first = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-new', context_before: 2 },
        { channel: 'desktop-mcp' },
      )
    ).data as {
      context_before: unknown[];
      previous_chapter_tail: {
        chapter_id: string;
        title_original: string;
        title_translation: string;
        paragraphs: Array<{ original: string; translation: string }>;
      } | null;
      recent_chapter_titles: Array<{
        title_original: string;
        title_translation: string;
      }>;
    };
    expect(first.context_before).toEqual([]);
    expect(first.previous_chapter_tail).toMatchObject({
      chapter_id: 'ch-prev',
      title_original: '６９５話　前夜',
      title_translation: '６９５话　前夜',
    });
    // 取上一章最后 2 段已译的非空段落，按原顺序；只用来对齐语气与标点，不带段落 ID 与序号
    expect(first.previous_chapter_tail?.paragraphs).toEqual([
      { original: '二行目。', translation: '第二行。' },
      { original: '「また明日」', translation: '「明天见」' },
    ]);
    // 最近几章的标题只用来对齐格式，不带章节 ID
    expect(first.recent_chapter_titles).toEqual([
      { title_original: '６９５話　前夜', title_translation: '６９５话　前夜' },
    ]);

    // 本章已有已译前文时用本章的，不再带上一章
    await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-new',
        paragraphs: [{ paragraph_id: 'pb000001', translated_text: '天亮了。' }],
      },
      { channel: 'desktop-mcp' },
    );
    const next = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-new' },
        { channel: 'desktop-mcp' },
      )
    ).data as { context_before: unknown[]; previous_chapter_tail: unknown };
    expect(next.context_before).toHaveLength(1);
    expect(next.previous_chapter_tail).toBeNull();

    // 全书第一章没有上一章；context_before 为 0 时不带衔接
    const firstOfBook = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-prev', mode: 'all' },
        { channel: 'desktop-mcp' },
      )
    ).data as { previous_chapter_tail: unknown; recent_chapter_titles: unknown[] };
    expect(firstOfBook.previous_chapter_tail).toBeNull();
    expect(firstOfBook.recent_chapter_titles).toEqual([]);
  });

  it('submit_translations 支持默认 append、同文去重、版本上限 5 逐出、显式 overwrite（保留原 aiModelId）与无译文退化 append', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });

    // 1. 默认 append 对已有译文段落新增版本并保留历史
    const appendRes = await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        model_label: 'claude-opus-4',
        chapter_title_translation: '第1话 月光',
        paragraphs: [
          { paragraph_id: 'p0000001', translated_text: '爱丽丝悄悄推开了窗户。' },
          { paragraph_id: 'p0000002', translated_text: '桌上的月光石闪耀着光芒。' },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    expect(appendRes.isError).toBe(false);
    const appendData = appendRes.data as {
      saved_count: number;
      remaining_untranslated_count: number;
      chapter_title_updated: boolean;
    };
    expect(appendData.saved_count).toBe(2);
    expect(appendData.remaining_untranslated_count).toBe(2);
    expect(appendData.chapter_title_updated).toBe(true);

    let freshBook = useBooksStore().getBookById(book.id)!;
    let p1 = freshBook.volumes![0]!.chapters![0]!.content![0]!;
    expect(p1.translations).toHaveLength(2);
    expect(getLanguageTranslation(p1, 'zh-CN')?.aiModelId).toBe('mcp:claude-opus-4');

    // 2. 同文提交不新增重复版本，直接选中已有版本
    await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        paragraphs: [{ paragraph_id: 'p0000001', translated_text: '爱丽丝静静地推开了窗。' }],
      },
      { channel: 'desktop-mcp' },
    );
    freshBook = useBooksStore().getBookById(book.id)!;
    p1 = freshBook.volumes![0]!.chapters![0]!.content![0]!;
    expect(p1.translations).toHaveLength(2);
    expect(getLanguageTranslation(p1, 'zh-CN')?.id).toBe('tr-init-1');

    // 3. 显式 overwrite 原地更新当前选中译文且保留原 aiModelId (builtin-model-1)
    await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        write_mode: 'overwrite',
        model_label: 'claude-opus-4',
        paragraphs: [
          { paragraph_id: 'p0000001', translated_text: '爱丽丝轻轻打开了窗户。' },
          // p0000003 尚无译文，overwrite 应退化为 append
          { paragraph_id: 'p0000003', translated_text: '“今晚的星星真美啊。”爱丽丝说道。' },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    freshBook = useBooksStore().getBookById(book.id)!;
    p1 = freshBook.volumes![0]!.chapters![0]!.content![0]!;
    expect(p1.translations).toHaveLength(2);
    expect(getLanguageTranslation(p1, 'zh-CN')?.translation).toBe('爱丽丝轻轻打开了窗户。');
    expect(getLanguageTranslation(p1, 'zh-CN')?.aiModelId).toBe('builtin-model-1');

    const p3 = freshBook.volumes![0]!.chapters![0]!.content![2]!;
    expect(p3.translations).toHaveLength(1);
    expect(getLanguageTranslation(p3, 'zh-CN')?.aiModelId).toBe('mcp:claude-opus-4');

    // 4. 连续追加超过 5 个版本时按每种语言 5 个版本上限逐出最早版本
    for (let i = 1; i <= 6; i++) {
      await kernel.callTool(
        'submit_translations',
        {
          book_id: book.id,
          chapter_id: 'ch-1',
          paragraphs: [{ paragraph_id: 'p0000002', translated_text: `版本-${i}` }],
        },
        { channel: 'desktop-mcp' },
      );
    }
    freshBook = useBooksStore().getBookById(book.id)!;
    const p2 = freshBook.volumes![0]!.chapters![0]!.content![1]!;
    expect(p2.translations.filter((t) => (t.language ?? 'zh-CN') === 'zh-CN')).toHaveLength(5);
    expect(getLanguageTranslation(p2, 'zh-CN')?.translation).toBe('版本-6');
  });

  it('启用原文前缀校验时拒绝错位项，且 untranslated 模式提交部分段落后再次拉取不跳段并重返失败段', async () => {
    const book = createTestBook({ enableOriginalTextValidation: true });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });

    // 拉取前两段（极小 chunk_size 强制分块）
    const chunk1 = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1', mode: 'untranslated', chunk_size: 40 },
      { channel: 'desktop-mcp' },
    );
    expect(chunk1.isError).toBe(false);
    const c1Paragraphs = (chunk1.data as { paragraphs: Array<{ id: string }> }).paragraphs;
    expect(c1Paragraphs[0]?.id).toBe('p0000002');

    // 提交：p0000002 前缀正确，p0000003 前缀错位被拒
    const sub = await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        paragraphs: [
          {
            paragraph_id: 'p0000002',
            original_text_prefix: '机の上には',
            translated_text: '桌上闪耀着月光石。',
          },
          {
            paragraph_id: 'p0000003',
            original_text_prefix: '完全不匹配的前缀',
            translated_text: '错位译文',
          },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    expect(sub.isError).toBe(false);
    const subData = sub.data as {
      saved_count: number;
      failed_items: Array<{ paragraph_id: string; error_code: string }>;
      remaining_untranslated_count: number;
    };
    expect(subData.saved_count).toBe(1);
    expect(subData.failed_items).toHaveLength(1);
    expect(subData.failed_items[0]?.paragraph_id).toBe('p0000003');
    expect(subData.failed_items[0]?.error_code).toBe('ORIGINAL_TEXT_PREFIX_MISMATCH');
    expect(subData.remaining_untranslated_count).toBe(2);

    // 再次不带 cursor 拉取 untranslated：失败的 p0000003 必须排第一，不能被跳过
    const chunk2 = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1', mode: 'untranslated' },
      { channel: 'desktop-mcp' },
    );
    const c2Ids = (chunk2.data as { paragraphs: Array<{ id: string }> }).paragraphs.map(
      (p) => p.id,
    );
    expect(c2Ids).toEqual(['p0000003', 'p0000004']);

    // 即使 Agent 沿用 chunk1 返回的 next_cursor 或显式传入末尾游标，也不得跳过失败段或误报 completed: true
    const c1NextCursor = (chunk1.data as { next_cursor: number | null }).next_cursor;
    const chunkWithPrevCursor = await kernel.callTool(
      'get_translation_chunk',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        mode: 'untranslated',
        cursor: c1NextCursor ?? 0,
      },
      { channel: 'desktop-mcp' },
    );
    expect(
      (chunkWithPrevCursor.data as { paragraphs: Array<{ id: string }> }).paragraphs.map(
        (p) => p.id,
      ),
    ).toContain('p0000003');

    const chunkPastEnd = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1', mode: 'untranslated', cursor: 99 },
      { channel: 'desktop-mcp' },
    );
    const pastEndData = chunkPastEnd.data as {
      completed: boolean;
      remaining_untranslated_count: number;
      paragraphs: Array<{ id: string }>;
    };
    expect(pastEndData.completed).toBe(false);
    expect(pastEndData.remaining_untranslated_count).toBe(2);
    expect(pastEndData.paragraphs.map((p) => p.id)).toEqual(['p0000003', 'p0000004']);
  });

  it('submit_translations 纠正写错的段落 ID 时，带了原文前缀就要对得上候选段落（与站内同一条规则）', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const target = book.volumes![0]!.chapters![0]!.content!.find((p) => p.id === 'p0000004')!;
    const submit = (prefix: string) =>
      kernel.callTool(
        'submit_translations',
        {
          book_id: book.id,
          chapter_id: 'ch-1',
          paragraphs: [
            {
              paragraph_id: 'q0000004',
              original_text_prefix: prefix,
              translated_text: '远处传来钟声。',
            },
          ],
        },
        { channel: 'desktop-mcp' },
      );

    // 前缀不是 p0000004 的原文：候选多半不是它要写的那一段，不纠正也不写入
    const mismatched = (await submit('まったく別の文章')).data as {
      saved_count: number;
      warnings: string[];
      failed_items: Array<{ paragraph_id: string; error_code: string }>;
    };
    expect(mismatched.saved_count).toBe(0);
    expect(mismatched.warnings).toEqual([]);
    expect(mismatched.failed_items).toEqual([
      expect.objectContaining({ paragraph_id: 'q0000004', error_code: 'INVALID_PARAGRAPH_ID' }),
    ]);

    // 前缀出自 p0000004 的原文：纠正并写入
    const matched = (await submit(target.text.slice(0, 4))).data as {
      saved_count: number;
      warnings: string[];
    };
    expect(matched.saved_count).toBe(1);
    expect(matched.warnings).toEqual(['Corrected paragraph_id "q0000004" -> "p0000004"']);
  });

  it('submit_translations 的条目校验（与站内 add_translation_batch 共用基底）：有问题的条目逐条报失败，其余照常写入', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });

    const res = await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        paragraphs: [
          null,
          { translated_text: '没有写段落 ID' },
          { paragraph_id: 'p0000002', translated_text: '  ' },
          // 与四个段落都只差一个字符：无法唯一匹配
          { paragraph_id: 'p000000x', translated_text: '译文' },
          { paragraph_id: 'zzzzzzzz', translated_text: '译文' },
          // 两侧的空白不算拼写偏差
          { paragraph_id: ' p0000003 ', translated_text: '「今晚的星星真美呢」爱丽丝说道。' },
          { paragraph_id: 'p0000003', translated_text: '重复提交的译文' },
          // 只和 p0000004 差一个字符：没带原文前缀，候选唯一即自动纠正
          { paragraph_id: 'q0000004', translated_text: '远处传来钟声。' },
        ],
      },
      { channel: 'desktop-mcp' },
    );

    expect(res.isError).toBe(false);
    const data = res.data as { saved_count: number; warnings: string[]; failed_items: unknown[] };
    expect(data.saved_count).toBe(2);
    expect(data.warnings).toEqual(['Corrected paragraph_id "q0000004" -> "p0000004"']);
    expect(data.failed_items).toEqual([
      {
        paragraph_id: '#0',
        error_code: 'EMPTY_PARAGRAPH_ITEM',
        error: 'Paragraph item must be an object.',
      },
      {
        paragraph_id: '#1',
        error_code: 'MISSING_PARAGRAPH_ID',
        error: 'paragraph_id is required.',
      },
      {
        paragraph_id: 'p0000002',
        error_code: 'MISSING_TRANSLATION',
        error: 'translated_text must be non-empty.',
      },
      {
        paragraph_id: 'p000000x',
        error_code: 'AMBIGUOUS_PARAGRAPH_ID',
        error:
          'Ambiguous paragraph_id "p000000x", candidates: p0000001, p0000002, p0000003, p0000004',
      },
      {
        paragraph_id: 'zzzzzzzz',
        error_code: 'INVALID_PARAGRAPH_ID',
        error: 'Paragraph not found in chapter: zzzzzzzz',
      },
      {
        paragraph_id: 'p0000003',
        error_code: 'DUPLICATE_PARAGRAPHS',
        error: 'Duplicate paragraph_id in batch: p0000003',
      },
    ]);

    const stored = useBooksStore().getBookById(book.id)!.volumes![0]!.chapters![0]!.content!;
    expect(getLanguageTranslation(stored[2]!, 'zh-CN')?.translation).toBe(
      '「今晚的星星真美呢」爱丽丝说道。',
    );
    expect(getLanguageTranslation(stored[3]!, 'zh-CN')?.translation).toBe('远处传来钟声。');
  });

  it('submit_translations 不启用站内才有的拦截：丢了原文引号、长度悬殊的译文照常写入', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });

    const res = await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        paragraphs: [
          // 原文是「…」对白：引号丢了，也不会被还原成「」
          { paragraph_id: 'p0000003', translated_text: '爱丽丝说今晚的星星真美。' },
          { paragraph_id: 'p0000004', translated_text: '钟' },
        ],
      },
      { channel: 'desktop-mcp' },
    );

    expect(res.isError).toBe(false);
    const data = res.data as { saved_count: number; failed_items: unknown[] };
    expect(data.saved_count).toBe(2);
    expect(data.failed_items).toEqual([]);
    const stored = useBooksStore().getBookById(book.id)!.volumes![0]!.chapters![0]!.content!;
    expect(getLanguageTranslation(stored[2]!, 'zh-CN')?.translation).toBe(
      '爱丽丝说今晚的星星真美。',
    );
  });

  it('submit_translations 的 return_next_chunk 在写入之后顺带返回下一块（compact），前文衔接用的是刚提交的译文', async () => {
    const book = createTestBook({ id: 'book-next-chunk-1' });
    await useBooksStore().addBook(book);
    // 与真实使用一致：章节正文按需从存储读取，而不是一直在内存里
    await useBooksStore().refreshBookFromStorage(book.id);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const submit = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'submit_translations',
        { book_id: book.id, chapter_id: 'ch-1', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Record<string, unknown> & {
        next_chunk?: Record<string, unknown> & {
          paragraphs: Array<{ id: string }>;
          context_before?: Array<{ id: string; translation: string }>;
        };
      };
    };

    // 不要求时结果与原来一样，不带下一块
    const plain = await submit({
      paragraphs: [{ paragraph_id: 'p0000002', translated_text: '桌上闪耀着月光石。' }],
    });
    expect(plain).not.toHaveProperty('next_chunk');

    const withNext = await submit({
      paragraphs: [{ paragraph_id: 'p0000003', translated_text: '「今晚的星星真美呢」爱丽丝说。' }],
      return_next_chunk: true,
    });
    expect(withNext).toMatchObject({ saved_count: 1, remaining_untranslated_count: 1 });
    const next = withNext.next_chunk!;
    // 下一块从最早的未译段落开始
    expect(next.paragraphs.map((p) => p.id)).toEqual(['p0000004']);
    expect(next).toMatchObject({ completed: false, has_more: false });
    // 写入完成之后才取块：衔接的前文里有这一次刚提交的译文
    expect(next.context_before!.map((c) => [c.id, c.translation])).toEqual([
      ['p0000001', '爱丽丝静静地推开了窗。'],
      ['p0000002', '桌上闪耀着月光石。'],
      ['p0000003', '「今晚的星星真美呢」爱丽丝说。'],
    ]);
    // 与 compact 的续块一样：不重复全书信息
    for (const key of ['target_language', 'recent_chapter_titles', 'style_hints', 'mode']) {
      expect(next, key).not.toHaveProperty(key);
    }

    // 最后一块提交之后没有可取的段落：与 get_translation_chunk 一样用 completed 表示
    const last = await submit({
      paragraphs: [{ paragraph_id: 'p0000004', translated_text: '远处传来钟声。' }],
      return_next_chunk: true,
    });
    expect(last.remaining_untranslated_count).toBe(0);
    expect(last.next_chunk).toMatchObject({ completed: true, has_more: false, paragraphs: [] });

    await useBooksStore().deleteBook(book.id);
  });

  it('submit_translations 写入后做机械校验，把符号、引号、破折号、译名与残留假名的问题放进 warnings（不拦截写入）', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const submit = async (paragraphs: Array<{ paragraph_id: string; translated_text: string }>) => {
      const res = await kernel.callTool(
        'submit_translations',
        { book_id: book.id, chapter_id: 'ch-1', paragraphs, write_mode: 'overwrite' },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as { saved_count: number; warnings: string[]; failed_items: unknown[] };
    };

    const flawed = await submit([
      // 术语「月光石」的译名没有用上
      { paragraph_id: 'p0000002', translated_text: '桌上的月亮石闪闪发光。' },
      // 对白的引号改成了弯引号，角色名留着假名
      { paragraph_id: 'p0000003', translated_text: '“今晚的星星真美呢”アリス说道。' },
      // 原文没有破折号
      { paragraph_id: 'p0000004', translated_text: '远处传来钟声——' },
    ]);
    // 只是提醒：三段都已写入
    expect(flawed.saved_count).toBe(3);
    expect(flawed.failed_items).toEqual([]);
    expect(flawed.warnings).toEqual([
      'Paragraph p0000002: term 「月光石」 is in the source but its translation 「月光石」 is not in the translation.',
      'Paragraph p0000003: 「」 was changed to “”, while most translations in this chapter keep 「」. kana left in the translation: アリス. name 「アリス」 is in the source but its translation 「爱丽丝」 is not in the translation.',
      'Paragraph p0000004: the translation adds a dash (——) the source does not have.',
    ]);
    const stored = useBooksStore().getBookById(book.id)!.volumes![0]!.chapters![0]!.content!;
    expect(getLanguageTranslation(stored[3]!, 'zh-CN')?.translation).toBe('远处传来钟声——');

    // 用 overwrite 改正之后不再提醒
    const fixed = await submit([
      { paragraph_id: 'p0000002', translated_text: '桌上的月光石闪闪发光。' },
      { paragraph_id: 'p0000003', translated_text: '「今晚的星星真美呢」爱丽丝说道。' },
      { paragraph_id: 'p0000004', translated_text: '远处传来钟声。' },
    ]);
    expect(fixed.warnings).toEqual([]);
  });

  it('submit_translations 有段落提交失败时不带下一块：先改正失败的段落', async () => {
    const book = createTestBook({ id: 'book-next-chunk-2', enableOriginalTextValidation: true });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        return_next_chunk: true,
        paragraphs: [
          {
            paragraph_id: 'p0000002',
            original_text_prefix: '机の上には',
            translated_text: '桌上闪耀着月光石。',
          },
          {
            paragraph_id: 'p0000003',
            original_text_prefix: '完全不匹配的前缀',
            translated_text: '错位译文',
          },
        ],
      },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError, res.text).toBe(false);
    expect(res.data).toMatchObject({
      saved_count: 1,
      next_chunk: null,
      next_chunk_omitted_reason: 'FAILED_ITEMS',
    });
    expect((res.data as { failed_items: unknown[] }).failed_items).toHaveLength(1);

    await useBooksStore().deleteBook(book.id);
  });

  it('submit_translations 带回下一块时整个响应仍在字节预算内，next_chunk_options 可以调整取块参数（润色时按游标续取）', async () => {
    const base = createTestBook();
    const book = createTestBook({
      id: 'book-next-chunk-3',
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              // 60 段、每段 40 个汉字：一块按字节装不下
              content: Array.from({ length: 60 }, (_, i) => ({
                id: `pn${String(i).padStart(6, '0')}`,
                text: '漢'.repeat(40),
                selectedTranslationId: '',
                translations: [],
              })),
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const submit = async (ids: string[], args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'submit_translations',
        {
          book_id: book.id,
          chapter_id: 'ch-1',
          paragraphs: ids.map((id) => ({ paragraph_id: id, translated_text: `译文-${id}` })),
          ...args,
        },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as {
        next_chunk: {
          paragraphs: Array<{ index: number; current_translation?: string | null }>;
          has_more: boolean;
        };
      };
    };

    // 默认预算 9000 字节算的是整个响应（提交结果 + 下一块）
    const first = await submit(['pn000000', 'pn000001'], { return_next_chunk: true });
    expect(bytes(first)).toBeLessThanOrEqual(9000);
    expect(first.next_chunk.paragraphs[0]!.index).toBe(2);
    expect(first.next_chunk.paragraphs.length).toBeGreaterThan(30);
    expect(first.next_chunk.has_more).toBe(true);

    // 取块参数照 get_translation_chunk 的写法放在 next_chunk_options 里
    const small = await submit(['pn000002'], {
      return_next_chunk: true,
      next_chunk_options: { max_response_bytes: 3000, max_paragraphs: 5 },
    });
    expect(bytes(small)).toBeLessThanOrEqual(3000);
    expect(small.next_chunk.paragraphs.map((p) => p.index)).toEqual([3, 4, 5, 6, 7]);

    // 润色、校对按游标往后取（mode: "all"），段落带上现有译文
    const polish = await submit(['pn000003'], {
      write_mode: 'overwrite',
      return_next_chunk: true,
      next_chunk_options: { mode: 'all', cursor: 1, max_paragraphs: 3 },
    });
    expect(polish.next_chunk.paragraphs.map((p) => [p.index, p.current_translation])).toEqual([
      [1, '译文-pn000001'],
      [2, '译文-pn000002'],
      [3, '译文-pn000003'],
    ]);

    await useBooksStore().deleteBook(book.id);
  });

  it('get_translation_chunk 用 has_more 说明这一块之后是否还有下一块（mode="all" 取到章末时为 false）', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    type Chunk = {
      completed: boolean;
      has_more: boolean;
      next_cursor: number | null;
      paragraphs: Array<{ id: string }>;
    };
    const chunk = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-1', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Chunk;
    };

    // 校对时一次取完整章：已到章末，没有下一块
    const whole = await chunk({ mode: 'all', chunk_size: 20000 });
    expect(whole.paragraphs).toHaveLength(4);
    expect(whole.next_cursor).toBeNull();
    expect(whole.has_more).toBe(false);
    // completed 只在这一次没有返回段落时为 true，本块仍需处理
    expect(whole.completed).toBe(false);

    const firstOfMany = await chunk({ mode: 'all', chunk_size: 1 });
    expect(firstOfMany.paragraphs).toHaveLength(1);
    expect(firstOfMany.has_more).toBe(true);
    const last = await chunk({ mode: 'all', chunk_size: 1, cursor: 3 });
    expect(last.paragraphs.map((p) => p.id)).toEqual(['p0000004']);
    expect(last.has_more).toBe(false);

    // untranslated 模式：本块之外还有未译段落时为 true
    expect((await chunk({ chunk_size: 1 })).has_more).toBe(true);
    expect((await chunk({ chunk_size: 20000 })).has_more).toBe(false);
  });

  it('get_translation_chunk 的 compact 模式省略最近章节标题与术语、角色的说明，保留角色的性别与说话风格', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const call = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-1', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Record<string, unknown> & {
        matched_terms: Array<Record<string, unknown>>;
        matched_characters: Array<Record<string, unknown>>;
        paragraphs: unknown[];
      };
    };

    const full = await call({});
    expect(full).toHaveProperty('recent_chapter_titles');
    expect(full.matched_characters[0]).toHaveProperty('speaking_style', '礼貌温柔');
    expect(full.matched_terms[0]).toHaveProperty('description', '发光矿石');

    const compact = await call({ compact: true });
    expect(compact).not.toHaveProperty('recent_chapter_titles');
    expect(compact.matched_terms).toEqual([
      { id: 'term-1', name: '月光石', translation: '月光石' },
    ]);
    // 角色保留性别与说话风格：后续块才出场的角色也要知道口吻，空着时 Agent 能看出需要补
    expect(compact.matched_characters).toEqual([
      {
        id: 'char-1',
        name: 'アリス',
        translation: '爱丽丝',
        sex: 'female',
        speaking_style: '礼貌温柔',
        aliases: [],
      },
    ]);
    // 段落、特殊指令等翻译必需的内容不受影响
    expect(compact.paragraphs).toEqual(full.paragraphs);
    expect(compact.special_instructions).toBe(full.special_instructions);
  });

  it('get_translation_chunk 的 compact 模式省略续块里重复的元数据，以及为空的列表、previous_chapter_tail 与特殊指令', async () => {
    // 用单独的书：同一个 book_id 下前面用例建的记忆还在
    const base = createTestBook({ id: 'book-compact-1' });
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const call = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { chapter_id: 'ch-1', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Record<string, unknown>;
    };
    const repeatedMetadata = [
      'chapter_title_original',
      'chapter_title_translation',
      'target_language',
      'enable_original_text_validation',
      'mode',
    ];
    const emptyLists = ['possible_terms', 'possible_characters', 'repeated_passages', 'memories'];

    await useBooksStore().addBook(base);
    const full = await call({ book_id: base.id });
    // 非 compact（新章节的第一块）字段齐全，空列表也照常给出
    for (const key of [...repeatedMetadata, ...emptyLists, 'previous_chapter_tail']) {
      expect(full).toHaveProperty(key);
    }

    const compact = await call({ book_id: base.id, compact: true });
    for (const key of [...repeatedMetadata, ...emptyLists, 'previous_chapter_tail']) {
      expect(compact, key).not.toHaveProperty(key);
    }
    // 定位、进度、续取与翻译必需的内容照常给出；有内容的列表与特殊指令不省略
    expect(compact).toMatchObject({
      book_id: base.id,
      chapter_id: 'ch-1',
      completed: false,
      has_more: false,
      chapter_total_count: 4,
      chapter_translated_count: 1,
      remaining_untranslated_count: 3,
      next_cursor: 1,
      special_instructions: full.special_instructions,
      paragraphs: full.paragraphs,
      context_before: full.context_before,
    });
    expect(compact.matched_terms).toHaveLength(1);
    expect(compact.matched_characters).toHaveLength(1);

    // 特殊指令为空时 compact 也省略
    const plain = createTestBook({ id: 'book-compact-2', translationInstructions: '' });
    plain.volumes![0]!.chapters![0]!.translationInstructions = '';
    await useBooksStore().addBook(plain);
    expect(await call({ book_id: plain.id })).toHaveProperty('special_instructions', '');
    expect(await call({ book_id: plain.id, compact: true })).not.toHaveProperty(
      'special_instructions',
    );

    // 没有可处理的段落：compact 只留 completed、空的 paragraphs 与进度
    const done = await call({ book_id: base.id, compact: true, mode: 'all', cursor: 99 });
    expect(done).toMatchObject({ completed: true, has_more: false, paragraphs: [] });
    expect(done).not.toHaveProperty('context_before');
    expect(done).not.toHaveProperty('matched_terms');

    await useBooksStore().deleteBook(base.id);
    await useBooksStore().deleteBook(plain.id);
  });

  it('get_translation_chunk 把过长的术语与角色说明截短并标明，首块不会因为大段剧情简介而过大', async () => {
    const base = createTestBook();
    const longText = '設'.repeat(300);
    const book = createTestBook({
      terminologies: [{ ...base.terminologies![0]!, description: longText }],
      characterSettings: [
        { ...base.characterSettings![0]!, description: longText },
        {
          id: 'char-near',
          name: 'アレクサンドラ',
          sex: 'female',
          description: longText,
          speakingStyle: '',
          translation: { id: 'ct-near', translation: '亚历珊德拉', aiModelId: 'm1' },
          aliases: [],
        },
      ],
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                {
                  id: 'p0000001',
                  text: 'アリスは月光石を手に、アレクサンドロを見た。',
                  selectedTranslationId: '',
                  translations: [],
                },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    type Entity = {
      description?: string;
      description_truncated?: boolean;
      speaking_style?: string;
    };
    const res = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1' },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError, res.text).toBe(false);
    const data = res.data as {
      matched_terms: Entity[];
      matched_characters: Entity[];
      possible_characters: Entity[];
    };
    for (const entity of [data.matched_terms[0]!, data.matched_characters[0]!]) {
      // 保留开头 150 个字并加省略号；标明被截短，Agent 修改说明前要先读全文
      expect(entity.description).toBe(`${'設'.repeat(150)}…`);
      expect(entity.description_truncated).toBe(true);
    }
    // 「可能相关」的条目不带说明
    expect(data.possible_characters[0]!).not.toHaveProperty('description');
    // 说话风格直接影响译文，不截短
    expect(data.matched_characters[0]!.speaking_style).toBe('礼貌温柔');

    // 说明不长时原样返回，也不带截短标记
    await useBooksStore().updateBook(book.id, {
      terminologies: base.terminologies!,
      characterSettings: base.characterSettings!,
    });
    const short = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-1' },
        { channel: 'desktop-mcp' },
      )
    ).data as typeof data;
    expect(short.matched_terms[0]).toEqual({
      id: 'term-1',
      name: '月光石',
      translation: '月光石',
      description: '发光矿石',
    });
    expect(short.matched_characters[0]).not.toHaveProperty('description_truncated');
    expect(short.matched_characters[0]!.description).toBe('主角');
  });

  it('get_translation_chunk 命中的条目多时收紧说明的截短长度，说明合计不超过预算；include_descriptions: false 时不带说明', async () => {
    const base = createTestBook();
    const longText = '設'.repeat(300);
    const names = (count: number) =>
      Array.from({ length: count }, (_, i) => `人${String.fromCharCode(0x7532 + i * 3)}`);
    const bookWith = (characterNames: string[]) =>
      createTestBook({
        characterSettings: characterNames.map((name, i) => ({
          id: `char-${i}`,
          name,
          sex: 'female' as const,
          description: longText,
          speakingStyle: '平静',
          translation: { id: `ct-${i}`, translation: `译${i}`, aliases: [], aiModelId: 'm1' },
          aliases: [
            {
              id: `al-${i}`,
              name: `${name}様`,
              translation: { id: `at-${i}`, translation: `${i}大人`, aiModelId: 'm1' },
            },
          ],
        })),
        volumes: [
          {
            ...base.volumes![0]!,
            chapters: [
              {
                ...base.volumes![0]!.chapters![0]!,
                content: [
                  {
                    id: 'p0000001',
                    text: `月光石を囲んで、${characterNames.join('と')}が話した。`,
                    selectedTranslationId: '',
                    translations: [],
                  },
                ],
              },
            ],
          },
        ],
      });
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    type Entity = {
      description?: string;
      description_truncated?: boolean;
      sex?: string;
      speaking_style?: string;
      aliases?: unknown[];
    };
    type Chunk = { matched_terms: Entity[]; matched_characters: Entity[] };
    const fetchChunk = async (args: Record<string, unknown> = {}) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: base.id, chapter_id: 'ch-1', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Chunk;
    };

    // 12 个角色各有 300 字的说明：短说明（月光石的 4 个字）照常带全，
    // 其余平分剩下的 596 字，每条截到 49 字
    await useBooksStore().addBook(bookWith(names(12)));
    const many = await fetchChunk();
    expect(many.matched_characters).toHaveLength(12);
    expect(many.matched_terms[0]!.description).toBe('发光矿石');
    for (const char of many.matched_characters) {
      expect(char.description).toBe(`${'設'.repeat(49)}…`);
      expect(char.description_truncated).toBe(true);
      // 译名、性别、口吻与别名是翻译必需的，不受预算影响
      expect(char.speaking_style).toBe('平静');
      expect(char.aliases).toHaveLength(1);
    }

    // 条目再多，每条也至少保留 40 字
    await useBooksStore().deleteBook(base.id);
    await useBooksStore().addBook(bookWith(names(30)));
    const crowded = await fetchChunk();
    expect(crowded.matched_characters).toHaveLength(30);
    expect(crowded.matched_characters[0]!.description).toBe(`${'設'.repeat(40)}…`);

    // include_descriptions: false 时第一块也不带说明，其余字段照旧
    const lean = await fetchChunk({ include_descriptions: false });
    expect(lean.matched_terms[0]).toEqual({ id: 'term-1', name: '月光石', translation: '月光石' });
    expect(lean.matched_characters[0]).not.toHaveProperty('description');
    expect(lean.matched_characters[0]).not.toHaveProperty('description_truncated');
    expect(lean.matched_characters[0]).toMatchObject({ sex: 'female', speaking_style: '平静' });
  });

  it('get_translation_chunk 的第一块带上 style_hints：统计本章与前几章已有译文的引号、破折号、省略号、对白句末句号、数字与空格的写法', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const translated = (id: string, text: string, translation: string) => ({
      id,
      text,
      selectedTranslationId: `tr-${id}`,
      translations: [
        { id: `tr-${id}`, translation, aiModelId: 'builtin-model-1', language: 'zh-CN' as const },
      ],
    });
    const previousContent = [
      ...Array.from({ length: 10 }, (_, i) =>
        translated(`pa${String(i).padStart(6, '0')}`, `「行${i}」`, `「第${i + 1}行」`),
      ),
      translated('pb000001', '彼は――と言った。', '他——这么说了。'),
      translated('pb000002', 'そうか……', '是吗……'),
      translated('pb000003', '「わかった。」', '「知道了。」'),
      translated('pb000004', '３つ目！', '第3个! 真的吗？'),
      translated('pb000005', '『秘密』', '“秘密”和　全角空格 与 半角'),
      // 原样照搬的段落（分隔线、纯符号行）不反映译者的习惯，不计入
      translated('pb000006', '---', '---'),
    ];
    const book = createTestBook({
      translationInstructions: '',
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            { ...firstChapter, id: 'ch-prev', content: previousContent },
            {
              ...firstChapter,
              id: 'ch-new',
              translationInstructions: '',
              content: [
                { id: 'pn000001', text: '朝が来た。', selectedTranslationId: '', translations: [] },
                { id: 'pn000002', text: '鳥が鳴く。', selectedTranslationId: '', translations: [] },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const fetchChunk = async (args: Record<string, unknown> = {}) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-new', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as { style_hints?: Record<string, unknown> };
    };

    const first = await fetchChunk();
    expect(first.style_hints).toEqual({
      sample_paragraphs: 15,
      quotes: { '「」': 11, '“”': 1 },
      dashes: { '——': 1 },
      ellipses: { '……': 1 },
      dialogue_end_period: { with_period: 1, without_period: 11 },
      exclamation_question: { '！？': 1, '!?': 1 },
      digits: { '0-9': 11 },
      spaces: { full_width: 1, half_width: 2 },
    });

    // 续块用 compact 时不再带
    expect(await fetchChunk({ compact: true })).not.toHaveProperty('style_hints');

    // 已有译文太少（不到 10 段）时统计没有意义，不带
    await useBooksStore().updateBook(book.id, {
      volumes: [
        {
          ...book.volumes![0]!,
          chapters: [
            { ...book.volumes![0]!.chapters![0]!, content: previousContent.slice(10, 14) },
            book.volumes![0]!.chapters![1]!,
          ],
        },
      ],
    });
    expect(await fetchChunk()).not.toHaveProperty('style_hints');
  });

  it('get_translation_chunk 每块默认最多 60 段，正好对应一次提交；max_paragraphs 可以调整', async () => {
    const base = createTestBook();
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: Array.from({ length: 120 }, (_, i) => ({
                id: `q${String(i).padStart(7, '0')}`,
                text: `これは${i}行目の短い文です。`,
                selectedTranslationId: '',
                translations: [],
              })),
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    type Chunk = {
      has_more: boolean;
      next_cursor: number | null;
      paragraphs: Array<{ id: string; index: number }>;
    };
    const chunk = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        // 这里只看段数上限：放宽整包的字节预算
        {
          book_id: book.id,
          chapter_id: 'ch-1',
          chunk_size: 50000,
          max_response_bytes: 100000,
          ...args,
        },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Chunk;
    };

    // 字符预算再大，一块也不超过 60 段；网文的短段落 60 段也只有一两千字
    const first = await chunk({});
    expect(first.paragraphs).toHaveLength(60);
    expect(first.has_more).toBe(true);

    // 整块一次提交后，下一块从第 61 段开始
    const submitted = await kernel.callTool(
      'submit_translations',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        paragraphs: first.paragraphs.map((p) => ({
          paragraph_id: p.id,
          translated_text: `译文${p.index}`,
        })),
      },
      { channel: 'desktop-mcp' },
    );
    expect((submitted.data as { saved_count: number }).saved_count).toBe(60);
    const second = await chunk({});
    expect(second.paragraphs[0]!.index).toBe(60);
    expect(second.paragraphs).toHaveLength(60);

    // mode="all" 同样受限，next_cursor 指向下一块的起点
    const review = await chunk({ mode: 'all' });
    expect(review.paragraphs).toHaveLength(60);
    expect(review.next_cursor).toBe(60);
    expect(review.has_more).toBe(true);

    // 可以调小或调大；超过上限时按 200 处理，非法值用默认值
    expect((await chunk({ mode: 'all', max_paragraphs: 20 })).paragraphs).toHaveLength(20);
    expect((await chunk({ mode: 'all', max_paragraphs: 80 })).paragraphs).toHaveLength(80);
    expect((await chunk({ mode: 'all', max_paragraphs: 9999 })).paragraphs).toHaveLength(120);
    expect((await chunk({ mode: 'all', max_paragraphs: 0 })).paragraphs).toHaveLength(60);
    expect((await chunk({ mode: 'all', max_paragraphs: 'abc' })).paragraphs).toHaveLength(60);

    // 字符预算更紧时仍以字符预算为准
    expect((await chunk({ mode: 'all', chunk_size: 1 })).paragraphs).toHaveLength(1);
  });

  it('get_translation_chunk 按整个响应的 UTF-8 字节预算（默认 9000）收口：先放上下文，剩下的空间装段落，首块不会超出客户端约 10 KiB 的内联上限', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const translated = (id: string, text: string, translation: string) => ({
      id,
      text,
      selectedTranslationId: `tr-${id}`,
      translations: [
        { id: `tr-${id}`, translation, aiModelId: 'builtin-model-1', language: 'zh-CN' as const },
      ],
    });
    const names = Array.from({ length: 8 }, (_, i) => `人${String.fromCharCode(0x7532 + i * 3)}`);
    const book = createTestBook({
      characterSettings: names.map((name, i) => ({
        id: `char-${i}`,
        name,
        sex: 'male' as const,
        description: '長'.repeat(300),
        speakingStyle: '说话简短，常用反问',
        translation: { id: `ct-${i}`, translation: `译名${i}`, aiModelId: 'm1' },
        aliases: [],
      })),
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...firstChapter,
              id: 'ch-prev',
              content: Array.from({ length: 12 }, (_, i) =>
                translated(`pp${String(i).padStart(6, '0')}`, `前章${i}行目。`, `前章第${i}行。`),
              ),
            },
            {
              ...firstChapter,
              id: 'ch-new',
              // 60 段、每段 40 个汉字：段数与字数都没到上限，按字节算却装不下
              content: Array.from({ length: 60 }, (_, i) => ({
                id: `pn${String(i).padStart(6, '0')}`,
                text: `${i === 0 ? names.join('') : ''}${'漢'.repeat(40)}`,
                selectedTranslationId: '',
                translations: [],
              })),
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const fetchChunk = async (args: Record<string, unknown> = {}) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-new', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as {
        paragraphs: Array<{ index: number }>;
        matched_characters: unknown[];
        has_more: boolean;
      };
    };

    const first = await fetchChunk();
    expect(first.matched_characters).toHaveLength(8);
    expect(bytes(first)).toBeLessThanOrEqual(9000);
    expect(first.paragraphs.length).toBeGreaterThan(10);
    expect(first.paragraphs.length).toBeLessThan(60);
    expect(first.has_more).toBe(true);
    // 段落从头连续装入
    expect(first.paragraphs.map((p) => p.index)).toEqual(
      Array.from({ length: first.paragraphs.length }, (_, i) => i),
    );

    // compact 的续块没有说明、上一章末尾和标题，同样的预算能多装段落
    const compactChunk = await fetchChunk({ compact: true });
    expect(bytes(compactChunk)).toBeLessThanOrEqual(9000);
    expect(compactChunk.paragraphs.length).toBeGreaterThan(first.paragraphs.length);

    // 客户端能内联更多时用 max_response_bytes 放宽；过小的值按 2000 处理，至少给一段
    expect((await fetchChunk({ max_response_bytes: 100000 })).paragraphs).toHaveLength(60);
    const tiny = await fetchChunk({ max_response_bytes: 1 });
    expect(tiny.paragraphs.length).toBeGreaterThanOrEqual(1);
    expect((await fetchChunk({ max_response_bytes: 'abc' })).paragraphs).toHaveLength(
      first.paragraphs.length,
    );
  });

  it('get_translation_chunk 的上下文挤得正文只剩几段时收紧上下文：上下文最多占预算的 55%，并说明省掉了什么', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const translated = (id: string, text: string, translation: string) => ({
      id,
      text,
      selectedTranslationId: `tr-${id}`,
      translations: [
        { id: `tr-${id}`, translation, aiModelId: 'builtin-model-1', language: 'zh-CN' as const },
      ],
    });
    const spellings = ['ヴァシリ殿', 'お嫁さん', '魔導列車', '朗報速報'];
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...firstChapter,
              id: 'ch-prev',
              // 上一章末尾是三段很长的段落：光是衔接就有五千多字节
              content: Array.from({ length: 3 }, (_, i) =>
                translated(`pp00000${i}`, `${i}${'長'.repeat(300)}`, `${i}${'长'.repeat(300)}`),
              ),
            },
            {
              ...firstChapter,
              id: 'ch-new',
              content: Array.from({ length: 60 }, (_, i) => ({
                id: `pn${String(i).padStart(6, '0')}`,
                text: `${i === 0 ? spellings.join('と') : ''}${'漢'.repeat(40)}`,
                selectedTranslationId: '',
                translations: [],
              })),
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    // 四条记下了原文写法的记忆，正文各有三百字
    for (const [i, spelling] of spellings.entries()) {
      await MemoryService.createMemoryWithId(
        book.id,
        `m-${i}`,
        `${'约'.repeat(300)}`,
        `${spelling} → 译法${i}`,
      );
    }
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    type Chunk = {
      paragraphs: Array<{ index: number }>;
      memories: Array<{ id: string }>;
      previous_chapter_tail: { paragraphs: Array<{ original: string }> } | null;
      context_trimmed?: Record<string, unknown>;
      has_more: boolean;
    };
    const fetchChunk = async (args: Record<string, unknown> = {}) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-new', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Chunk;
    };

    // 预算够大时上下文原样给出，不带 context_trimmed
    const roomy = await fetchChunk({ max_response_bytes: 100000 });
    expect(roomy.paragraphs).toHaveLength(60);
    expect(roomy.memories).toHaveLength(4);
    expect(roomy.previous_chapter_tail?.paragraphs).toHaveLength(3);
    expect(roomy).not.toHaveProperty('context_trimmed');

    // 默认预算下上下文本身就超过九千字节：不收紧的话正文只剩一段
    const first = await fetchChunk();
    expect(bytes(first)).toBeLessThanOrEqual(9000);
    expect(first.paragraphs.length).toBeGreaterThanOrEqual(15);
    expect(first.has_more).toBe(true);
    expect(bytes(first) - bytes(first.paragraphs)).toBeLessThanOrEqual(9000 * 0.55);
    // 衔接保留最靠近本章的段落，记忆保留排在前面的；各自至少留下一段、两条
    const tail = first.previous_chapter_tail!.paragraphs;
    expect(tail.length).toBeGreaterThanOrEqual(1);
    expect(tail.map((p) => p.original)).toEqual(
      roomy.previous_chapter_tail!.paragraphs.slice(-tail.length).map((p) => p.original),
    );
    expect(first.memories.length).toBeGreaterThanOrEqual(2);
    expect(first.memories.map((m) => m.id)).toEqual(
      roomy.memories.slice(0, first.memories.length).map((m) => m.id),
    );
    // 省掉了多少如实说明，Agent 需要时可以用 search_memories / get_chapter_paragraphs 补读
    expect(first.context_trimmed).toEqual({
      previous_chapter_tail_omitted: 3 - tail.length,
      memories_omitted: 4 - first.memories.length,
    });
    expect(3 - tail.length).toBeGreaterThan(0);
    expect(4 - first.memories.length).toBeGreaterThan(0);
  });

  it('get_translation_chunk 的正文本身很长时不收紧上下文：上下文没有超过预算的 55%', async () => {
    const base = createTestBook();
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: Array.from({ length: 8 }, (_, i) => ({
                id: `pl${String(i).padStart(6, '0')}`,
                text: '漢'.repeat(900),
                selectedTranslationId: '',
                translations: [],
              })),
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1' },
      { channel: 'desktop-mcp' },
    );
    const data = res.data as { paragraphs: unknown[]; has_more: boolean };
    expect(data.paragraphs.length).toBeLessThan(8);
    expect(data.has_more).toBe(true);
    expect(data).not.toHaveProperty('context_trimmed');
  });

  it('get_translation_chunk 的第一块只带最近 3 章的标题；本章标题是間章这类少见的形式时另给之前同类的已译标题', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const titled = (id: string, original: string, translation: string) => ({
      ...firstChapter,
      id,
      title: { original, translation: { id: `t-${id}`, translation, aiModelId: '' } },
      content: [{ id: `p-${id}`, text: '朝が来た。', selectedTranslationId: '', translations: [] }],
    });
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            titled('c-int', '間章　　馬車にて', '间章　　马车之中'),
            titled('c-45', '第45話　旅立ち', '第45话　启程'),
            titled('c-46', '第46話　再会', '第46话　重逢'),
            titled('c-47', '第47話　決意', '第47话　决意'),
            titled('c-48', '第48話　前夜', '第48话　前夜'),
            titled('c-new-int', '間章　　玉座にて', ''),
            titled('c-new-ep', '第49話　出発', ''),
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const fetchChunk = async (chapterId: string, args: Record<string, unknown> = {}) =>
      (
        await kernel.callTool(
          'get_translation_chunk',
          { book_id: book.id, chapter_id: chapterId, ...args },
          { channel: 'desktop-mcp' },
        )
      ).data as {
        recent_chapter_titles?: Array<{ title_original: string; title_translation: string }>;
        similar_chapter_titles?: Array<{ title_original: string; title_translation: string }>;
      };

    const interlude = await fetchChunk('c-new-int');
    expect(interlude.recent_chapter_titles?.map((t) => t.title_original)).toEqual([
      '第46話　再会',
      '第47話　決意',
      '第48話　前夜',
    ]);
    // 最近三章都是正篇，看不出間章怎么排版：带上之前那条間章
    expect(interlude.similar_chapter_titles).toEqual([
      { title_original: '間章　　馬車にて', title_translation: '间章　　马车之中' },
    ]);
    // 正篇的标题在最近几章里就有同类的，不另给
    const regular = await fetchChunk('c-new-ep');
    expect(regular.recent_chapter_titles).toHaveLength(3);
    expect(regular).not.toHaveProperty('similar_chapter_titles');
    // compact 的续块不带标题参考
    const compact = await fetchChunk('c-new-int', { compact: true });
    expect(compact).not.toHaveProperty('recent_chapter_titles');
    expect(compact).not.toHaveProperty('similar_chapter_titles');
  });

  it('get_translation_chunk 把只靠共用的姓或别名命中的角色标为 ambiguous_match，不带说明、不占说明的额度', async () => {
    const base = createTestBook();
    const member = (id: string, name: string, description: string) => ({
      id,
      name,
      sex: 'female' as const,
      description,
      speakingStyle: '',
      translation: { id: `ct-${id}`, translation: `译-${id}`, aiModelId: 'm1' },
      aliases: [],
    });
    const book = createTestBook({
      characterSettings: [
        member('aria', 'アリア・ルクスリア', '主角。'.repeat(20)),
        member('alisha', 'アリーシャ・ルクスリア', '姐姐。'.repeat(20)),
        member('astrea', 'アストレア・ルクスリア', '母亲。'.repeat(20)),
      ],
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                {
                  id: 'p0000001',
                  text: 'アリアはルクスリア家の娘だ。',
                  selectedTranslationId: '',
                  translations: [],
                },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-1' },
      { channel: 'desktop-mcp' },
    );
    const characters = (
      res.data as {
        matched_characters: Array<{
          id: string;
          description?: string;
          ambiguous_match?: string[];
        }>;
      }
    ).matched_characters;
    const byId = new Map(characters.map((c) => [c.id, c]));
    expect([...byId.keys()].sort()).toEqual(['alisha', 'aria', 'astrea']);
    // 自己的名字出现了的角色照常带说明
    expect(byId.get('aria')).not.toHaveProperty('ambiguous_match');
    expect(byId.get('aria')!.description).toContain('主角。');
    // 只靠一家人共用的姓带出来的：标明命中的写法，不带说明
    for (const id of ['alisha', 'astrea']) {
      expect(byId.get(id)!.ambiguous_match).toEqual(['ルクスリア']);
      expect(byId.get(id)).not.toHaveProperty('description');
    }
  });

  it('get_translation_chunk 裁短后按实际带出的设定重新装段落：后文才出场的角色不占首块的预算', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const names = Array.from({ length: 12 }, (_, i) => `人${String.fromCharCode(0x7532 + i * 3)}`);
    const characterSettings = names.map((name, i) => ({
      id: `char-${i}`,
      name,
      sex: 'male' as const,
      description: '',
      speakingStyle: '口癖が多い。'.repeat(15),
      translation: { id: `ct-${i}`, translation: `译名${i}`, aiModelId: 'm1' },
      aliases: [0, 1].map((n) => ({
        name: `${name}様${n}`,
        translation: { id: `at-${i}-${n}`, translation: `译名${i}大人${n}`, aiModelId: 'm1' },
      })),
    }));
    // 60 段、每段 40 个汉字，整章按字节装不进一块；12 个角色只在第 namesAt 段出场
    const buildBook = (id: string, namesAt: number) =>
      createTestBook({
        id,
        terminologies: [],
        characterSettings,
        volumes: [
          {
            ...base.volumes![0]!,
            chapters: [
              {
                ...firstChapter,
                id: 'ch-new',
                content: Array.from({ length: 60 }, (_, i) => ({
                  id: `pn${String(i).padStart(6, '0')}`,
                  text: `${i === namesAt ? names.join('') : ''}${'漢'.repeat(40)}`,
                  selectedTranslationId: '',
                  translations: [],
                })),
              },
            ],
          },
        ],
      });
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const fetchFirst = async (bookId: string) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: bookId, chapter_id: 'ch-new' },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as {
        paragraphs: Array<{ index: number }>;
        matched_characters: unknown[];
        has_more: boolean;
      };
    };

    // 角色在章末才出场：首块里一个都没命中，预算应当基本用在段落上，而不是按整章命中的角色扣掉大半
    const late = buildBook('book-refit-late', 55);
    await useBooksStore().addBook(late);
    const lateChunk = await fetchFirst(late.id);
    expect(lateChunk.matched_characters).toEqual([]);
    expect(lateChunk.has_more).toBe(true);
    expect(bytes(lateChunk)).toBeLessThanOrEqual(9000);
    expect(bytes(lateChunk)).toBeGreaterThan(9000 * 0.85);

    // 角色在第 20 段出场：带上它们就超出预算，所以装到它之前为止，仍然不超预算
    const middle = buildBook('book-refit-middle', 20);
    await useBooksStore().addBook(middle);
    const middleChunk = await fetchFirst(middle.id);
    expect(middleChunk.matched_characters).toEqual([]);
    expect(bytes(middleChunk)).toBeLessThanOrEqual(9000);
    expect(middleChunk.paragraphs.length).toBeGreaterThanOrEqual(17);
    expect(middleChunk.paragraphs.length).toBeLessThanOrEqual(20);
    expect(middleChunk.paragraphs.map((p) => p.index)).toEqual(
      Array.from({ length: middleChunk.paragraphs.length }, (_, i) => i),
    );

    await useBooksStore().deleteBook(late.id);
    await useBooksStore().deleteBook(middle.id);
  });

  it('get_translation_chunk 的「可能相关」条目只给名称、译法与原文写法，不带说明，也不摊薄确定命中条目的说明额度', async () => {
    const base = createTestBook();
    const longText = '長'.repeat(300);
    const nearTerm = (id: string, name: string) => ({
      id,
      name,
      description: longText,
      translation: { id: `tt-${id}`, translation: `译-${name}`, aiModelId: 'm1' },
    });
    const book = createTestBook({
      id: 'book-possible-slim',
      terminologies: [
        { ...nearTerm('term-stone', '月光石') },
        nearTerm('term-saint', 'エロ聖女'),
        nearTerm('term-rice', 'おにぎり定食'),
        nearTerm('term-uni', 'ユニコーン幼女'),
      ],
      characterSettings: [
        {
          id: 'char-alex',
          name: 'アレクサンドラ',
          sex: 'female',
          description: longText,
          speakingStyle: '语气强硬',
          translation: { id: 'ct-a', translation: '亚历山德拉', aiModelId: 'm1' },
          aliases: [
            {
              name: 'サーシャ',
              translation: { id: 'at-a', translation: '萨沙', aiModelId: 'm1' },
            },
          ],
        },
      ],
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                {
                  id: 'p0000001',
                  text: '月光石を持ったエロ性女がおにがり定食を頼んだ。ユニコーン妖女とアレクサンドロは笑った。',
                  selectedTranslationId: '',
                  translations: [],
                },
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const data = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-1' },
        { channel: 'desktop-mcp' },
      )
    ).data as {
      matched_terms: Array<{ id: string; description: string }>;
      possible_terms: Array<Record<string, unknown>>;
      possible_characters: Array<Record<string, unknown>>;
    };

    expect(data.possible_terms).toHaveLength(3);
    expect(data.possible_terms).toContainEqual({
      id: 'term-saint',
      name: 'エロ聖女',
      translation: '译-エロ聖女',
      text_in_source: 'エロ性女',
    });
    // 角色多带一个性别：确认是同一个人之后，其余设定用 list_characters 读
    expect(data.possible_characters).toEqual([
      {
        id: 'char-alex',
        name: 'アレクサンドラ',
        translation: '亚历山德拉',
        sex: 'female',
        text_in_source: 'アレクサンドロ',
      },
    ]);
    // 确定命中的只有一条长说明：截短长度不因为 4 条「可能相关」而收紧（150 字 + 省略号）
    expect(data.matched_terms.map((t) => t.id)).toEqual(['term-stone']);
    expect(Array.from(data.matched_terms[0]!.description)).toHaveLength(151);

    await useBooksStore().deleteBook(book.id);
  });

  it('get_translation_chunk 的 compact 用在新章节的第一块时保留章节标题与上一章末尾：连着翻译同一本书的几章时不必重复取全书信息', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const book = createTestBook({
      id: 'book-compact-next',
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...firstChapter,
              id: 'ch-prev',
              title: {
                original: '第1話 月光',
                translation: { id: 'cht-p', translation: '第1话 月光', aiModelId: 'm1' },
              },
              content: Array.from({ length: 12 }, (_, i) => ({
                id: `pp${String(i).padStart(6, '0')}`,
                text: `前章${i}行目。`,
                selectedTranslationId: `tr-pp${i}`,
                translations: [
                  {
                    id: `tr-pp${i}`,
                    translation: `前章第${i}行。`,
                    aiModelId: 'builtin-model-1',
                    language: 'zh-CN' as const,
                  },
                ],
              })),
            },
            {
              ...firstChapter,
              id: 'ch-next',
              title: {
                original: '第2話 星空',
                translation: { id: 'cht-n', translation: '', aiModelId: '' },
              },
              content: ['p1', 'p2', 'p3'].map((id, i) => ({
                id: `pn00000${i}`,
                text: `${id}：アリスは星を見上げた。`,
                selectedTranslationId: '',
                translations: [],
              })),
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const res = await kernel.callTool(
      'get_translation_chunk',
      { book_id: book.id, chapter_id: 'ch-next', compact: true },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError, res.text).toBe(false);
    const data = res.data as Record<string, unknown>;

    // 这一块是章节的开头：标题要翻译，上一章末尾用来衔接
    expect(data).toMatchObject({
      chapter_title_original: '第2話 星空',
      chapter_title_translation: '',
      previous_chapter_tail: { title_original: '第1話 月光', title_translation: '第1话 月光' },
    });
    // 全书层面、上一章已经给过的内容照常省略
    for (const key of ['recent_chapter_titles', 'style_hints', 'target_language', 'mode']) {
      expect(data, key).not.toHaveProperty(key);
    }
    expect((data.matched_characters as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'description',
    );

    await useBooksStore().deleteBook(book.id);
  });

  it('get_translation_chunk 并入章末尾巴时整包最多超出字节预算的 5%，超出更多就不并入', async () => {
    const base = createTestBook();
    const bookWith = (count: number) =>
      createTestBook({
        translationInstructions: '',
        volumes: [
          {
            ...base.volumes![0]!,
            chapters: [
              {
                ...base.volumes![0]!.chapters![0]!,
                translationInstructions: '',
                // 每段 30 个字（90 字节），一段约 128 字节
                content: Array.from({ length: count }, (_, i) => ({
                  id: `b${String(i).padStart(7, '0')}`,
                  text: 'あ'.repeat(30),
                  selectedTranslationId: '',
                  translations: [],
                })),
              },
            ],
          },
        ],
      });
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const fetchChunk = async () => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: base.id, chapter_id: 'ch-1' },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as { paragraphs: unknown[]; has_more: boolean };
    };

    // 60 段约 8.3 KB；再并入 5 段约 8.9 KB，在 9450 字节以内：并入
    await useBooksStore().addBook(bookWith(65));
    const folded = await fetchChunk();
    expect(folded.paragraphs).toHaveLength(65);
    expect(folded.has_more).toBe(false);
    expect(bytes(folded)).toBeLessThanOrEqual(9450);

    // 剩 15 段时并入后约 10.2 KB：不并入，这一块仍在预算之内
    await useBooksStore().deleteBook(base.id);
    await useBooksStore().addBook(bookWith(75));
    const bounded = await fetchChunk();
    expect(bounded.paragraphs).toHaveLength(60);
    expect(bounded.has_more).toBe(true);
    expect(bytes(bounded)).toBeLessThanOrEqual(9000);
  });

  it('get_translation_chunk 章末只会剩下几段零头时宁可略微超出字节预算（最多 12%），不留一个三五段的尾块', async () => {
    const base = createTestBook();
    const bookWith = (count: number, length: number) =>
      createTestBook({
        translationInstructions: '',
        volumes: [
          {
            ...base.volumes![0]!,
            chapters: [
              {
                ...base.volumes![0]!.chapters![0]!,
                translationInstructions: '',
                content: Array.from({ length: count }, (_, i) => ({
                  id: `t${String(i).padStart(7, '0')}`,
                  text: 'あ'.repeat(length),
                  selectedTranslationId: '',
                  translations: [],
                })),
              },
            ],
          },
        ],
      });
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const fetchChunk = async (count: number, length: number) => {
      await useBooksStore().deleteBook(base.id);
      await useBooksStore().addBook(bookWith(count, length));
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: base.id, chapter_id: 'ch-1' },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as { paragraphs: unknown[]; has_more: boolean };
    };

    // 60 段已经贴近 9000 字节，后面只剩 6 段：并入后超出 5% 但不到 12%，仍然并入
    const tail = await fetchChunk(66, 33);
    expect(tail.paragraphs).toHaveLength(66);
    expect(tail.has_more).toBe(false);
    expect(bytes(tail)).toBeGreaterThan(9450);
    expect(bytes(tail)).toBeLessThanOrEqual(10080);

    // 按字节裁短后只会剩 6 段（63 段里装得下 57 段）：同样整章一次给完
    const cut = await fetchChunk(63, 36);
    expect(cut.paragraphs).toHaveLength(63);
    expect(cut.has_more).toBe(false);
    expect(bytes(cut)).toBeLessThanOrEqual(10080);

    // 剩下的不止几段时照常按预算裁短
    const many = await fetchChunk(72, 36);
    expect(many.has_more).toBe(true);
    expect(bytes(many)).toBeLessThanOrEqual(9000);

    // 零头再少，超出 12% 也不并入
    const heavy = await fetchChunk(62, 45);
    expect(heavy.has_more).toBe(true);
    expect(bytes(heavy)).toBeLessThanOrEqual(9000);
  });

  it('get_translation_chunk 里极短的段落（不计标点不超过 8 个字）按半段计入段数上限，弹幕式的短行不会拆成很多块', async () => {
    const base = createTestBook();
    const bookWith = (texts: string[]) =>
      createTestBook({
        volumes: [
          {
            ...base.volumes![0]!,
            chapters: [
              {
                ...base.volumes![0]!.chapters![0]!,
                content: texts.map((text, i) => ({
                  id: `s${String(i).padStart(7, '0')}`,
                  text,
                  selectedTranslationId: '',
                  translations: [],
                })),
              },
            ],
          },
        ],
      });
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const count = async (args: Record<string, unknown> = {}) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: base.id, chapter_id: 'ch-1', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return (res.data as { paragraphs: unknown[] }).paragraphs.length;
    };

    // 2～5 字的短弹幕、纯符号行：60 段的配额可以放下 120 段，默认的字节预算也装得下
    await useBooksStore().addBook(
      bookWith(Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 'えっ？' : '……'))),
    );
    expect(await count()).toBe(120);
    expect(await count({ max_paragraphs: 10 })).toBe(20);

    // 恰好 8 个字仍算短段落；9 个字起按一整段计（放宽字节预算，只看段数配额）
    await useBooksStore().deleteBook(base.id);
    await useBooksStore().addBook(
      bookWith(Array.from({ length: 200 }, () => 'あいうえおかきく！')),
    );
    expect(await count({ max_response_bytes: 100000 })).toBe(120);
    await useBooksStore().deleteBook(base.id);
    await useBooksStore().addBook(
      bookWith(Array.from({ length: 200 }, () => 'あいうえおかきくけ！')),
    );
    expect(await count({ max_response_bytes: 100000 })).toBe(60);
  });

  it('get_translation_chunk 把章末剩下的几段并入最后一块，不单独留一个很小的尾块', async () => {
    const base = createTestBook();
    const bookWith = (texts: string[]) =>
      createTestBook({
        volumes: [
          {
            ...base.volumes![0]!,
            chapters: [
              {
                ...base.volumes![0]!.chapters![0]!,
                content: texts.map((text, i) => ({
                  id: `t${String(i).padStart(7, '0')}`,
                  text,
                  selectedTranslationId: '',
                  translations: [],
                })),
              },
            ],
          },
        ],
      });
    const short = (count: number) =>
      Array.from({ length: count }, (_, i) => `これは${i}行目の短い文です。`);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    type Chunk = {
      has_more: boolean;
      next_cursor: number | null;
      paragraphs: Array<{ id: string; index: number }>;
    };
    const chunk = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        // 这里只看段数与字数的规则：放宽整包的字节预算
        { book_id: base.id, chapter_id: 'ch-1', max_response_bytes: 100000, ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Chunk;
    };
    const replaceBook = async (texts: string[]) => {
      if (useBooksStore().getBookById(base.id)) await useBooksStore().deleteBook(base.id);
      await useBooksStore().addBook(bookWith(texts));
    };

    // 135 段：第二块之后只剩 15 段（段数上限的四分之一），并入第二块（75 段），不再有第三块
    await replaceBook(short(135));
    const first = await chunk({ mode: 'all' });
    expect(first.paragraphs).toHaveLength(60);
    expect(first.next_cursor).toBe(60);
    const last = await chunk({ mode: 'all', cursor: 60 });
    expect(last.paragraphs).toHaveLength(75);
    expect(last.has_more).toBe(false);
    expect(last.next_cursor).toBeNull();

    // untranslated 模式同理：提交第一块后，剩下的 75 段一次取完
    await kernel.callTool(
      'submit_translations',
      {
        book_id: base.id,
        chapter_id: 'ch-1',
        paragraphs: first.paragraphs.map((p) => ({
          paragraph_id: p.id,
          translated_text: `译文${p.index}`,
        })),
      },
      { channel: 'desktop-mcp' },
    );
    const rest = await chunk({});
    expect(rest.paragraphs).toHaveLength(75);
    expect(rest.has_more).toBe(false);

    // 显式的 max_paragraphs 同样适用，尾巴不超过它的四分之一
    expect((await chunk({ mode: 'all', cursor: 110, max_paragraphs: 20 })).paragraphs).toHaveLength(
      25,
    );
    expect((await chunk({ mode: 'all', cursor: 109, max_paragraphs: 20 })).paragraphs).toHaveLength(
      20,
    );
    expect((await chunk({ mode: 'all', cursor: 130, max_paragraphs: 4 })).paragraphs).toHaveLength(
      5,
    );
    expect((await chunk({ mode: 'all', cursor: 129, max_paragraphs: 4 })).paragraphs).toHaveLength(
      4,
    );

    // 剩下 16 段超过四分之一：仍然单独成块
    await replaceBook(short(76));
    expect((await chunk({ mode: 'all' })).paragraphs).toHaveLength(60);

    // 尾巴里的极短段落按半段计：30 段短弹幕只算 15 段，一并带上
    await replaceBook([...short(60), ...Array.from({ length: 30 }, () => 'えっ？')]);
    const withShortTail = await chunk({ mode: 'all' });
    expect(withShortTail.paragraphs).toHaveLength(90);
    expect(withShortTail.has_more).toBe(false);

    // 并入后合计不超过字符预算的 1.25 倍（默认 4000 → 5000 字）：60 × 50 + 5 × 300 = 4500 字，并入
    const medium = (count: number) =>
      Array.from({ length: count }, (_, i) => `${String(i).padStart(2, '0')}${'中'.repeat(48)}`);
    await replaceBook([...medium(60), ...Array.from({ length: 5 }, () => '長'.repeat(300))]);
    expect((await chunk({ mode: 'all' })).paragraphs).toHaveLength(65);

    // 60 × 50 + 5 × 500 = 5500 字，超过 1.25 倍：不并入，避免响应过大
    await replaceBook([...medium(60), ...Array.from({ length: 5 }, () => '長'.repeat(500))]);
    const bounded = await chunk({ mode: 'all' });
    expect(bounded.paragraphs).toHaveLength(60);
    expect(bounded.has_more).toBe(true);
  });

  it('get_translation_chunk 的默认字符预算不超过 4000：长段落的文体不会因为书籍分块大小设得大而返回过大的块', async () => {
    const base = createTestBook();
    const longChapter = (translationChunkSize: number | undefined) =>
      createTestBook({
        translationChunkSize,
        volumes: [
          {
            ...base.volumes![0]!,
            chapters: [
              {
                ...base.volumes![0]!.chapters![0]!,
                // 40 段，每段 300 字，共 12000 字
                content: Array.from({ length: 40 }, (_, i) => ({
                  id: `L${String(i).padStart(7, '0')}`,
                  text: `${String(i).padStart(2, '0')}${'長'.repeat(298)}`,
                  selectedTranslationId: '',
                  translations: [],
                })),
              },
            ],
          },
        ],
      });
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const count = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        // 这里只看字符预算：放宽整包的字节预算
        { book_id: base.id, chapter_id: 'ch-1', max_response_bytes: 100000, ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return (res.data as { paragraphs: unknown[] }).paragraphs.length;
    };

    // 书籍没有设置分块大小（站内默认 6000）：按 4000 收口，13 段 × 300 字 = 3900
    await useBooksStore().addBook(longChapter(undefined));
    expect(await count({})).toBe(13);
    expect(await count({ mode: 'all' })).toBe(13);
    // 明确传入 chunk_size 时按传入的值
    expect(await count({ chunk_size: 20000 })).toBe(40);

    // 书籍的分块大小是给站内翻译定的，设得再大也不放大外部 Agent 的块
    await useBooksStore().updateBook(base.id, { translationChunkSize: 20000 });
    expect(await count({})).toBe(13);

    // 书籍设得更小时按书籍的来
    await useBooksStore().updateBook(base.id, { translationChunkSize: 2000 });
    expect(await count({})).toBe(6);
  });

  it('get_translation_chunk 带出与前文同文的已译段落，回忆与首尾呼应的句子可以沿用原来的译法', async () => {
    const base = createTestBook();
    const firstChapter = base.volumes![0]!.chapters![0]!;
    const translated = (id: string, text: string, translation: string) => ({
      id,
      text,
      selectedTranslationId: `tr-${id}`,
      translations: [
        { id: `tr-${id}`, translation, aiModelId: 'builtin-model-1', language: 'zh-CN' as const },
      ],
    });
    const untranslated = (id: string, text: string) => ({
      id,
      text,
      selectedTranslationId: '',
      translations: [],
    });
    const vow = '父さんは言った。「剣は人を守るためにある」と。';
    const vowZh = '父亲说过：「剑是为了守护他人而存在的」。';
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...firstChapter,
              id: 'ch-19',
              title: {
                original: '第19話 前篇',
                translation: { id: 'cht-19', translation: '第19话 前篇', aiModelId: '' },
              },
              content: [
                translated('pa000001', vow, vowZh),
                translated('pa000002', '「はい」', '「是」'),
                translated('pa000003', '夜明け前の空はまだ暗かった。', '黎明前的天空依然昏暗。'),
              ],
            },
            {
              ...firstChapter,
              id: 'ch-20',
              title: {
                original: '第20話 後篇',
                translation: { id: 'cht-20', translation: '', aiModelId: '' },
              },
              content: [
                untranslated('pb000001', '戦いは終わった。'),
                untranslated('pb000002', '「はい」'),
                // 行首缩进不同也算同文
                untranslated('pb000003', `\u3000${vow}`),
                translated('pb000004', '夜明け前の空はまだ暗かった。', '破晓前的天色仍旧漆黑。'),
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    type Chunk = {
      repeated_passages: Array<{
        paragraph_id: string;
        chapter_id: string;
        title_original: string;
        index: number;
        translation: string;
      }>;
    };
    const chunk = async (args: Record<string, unknown>) => {
      const res = await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-20', ...args },
        { channel: 'desktop-mcp' },
      );
      expect(res.isError, res.text).toBe(false);
      return res.data as Chunk;
    };

    // 翻译：只有够长的同文段落被列出，短句「はい」不算
    expect((await chunk({})).repeated_passages).toEqual([
      {
        paragraph_id: 'pb000003',
        chapter_id: 'ch-19',
        title_original: '第19話 前篇',
        index: 0,
        translation: vowZh,
      },
    ]);

    // 润色校对：同文段落现在的译文与前文不一致时列出，便于统一
    expect((await chunk({ mode: 'all' })).repeated_passages).toEqual([
      {
        paragraph_id: 'pb000003',
        chapter_id: 'ch-19',
        title_original: '第19話 前篇',
        index: 0,
        translation: vowZh,
      },
      {
        paragraph_id: 'pb000004',
        chapter_id: 'ch-19',
        title_original: '第19話 前篇',
        index: 2,
        translation: '黎明前的天空依然昏暗。',
      },
    ]);

    // 没有可取的段落时也带上这个字段
    const done = (
      await kernel.callTool(
        'get_translation_chunk',
        { book_id: book.id, chapter_id: 'ch-19' },
        { channel: 'desktop-mcp' },
      )
    ).data as Chunk & { completed: boolean };
    expect(done.completed).toBe(true);
    expect(done.repeated_passages).toEqual([]);
  });

  it('get_chapter_paragraphs 与 update_chapter_title 正常工作', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });

    const parasRes = await kernel.callTool(
      'get_chapter_paragraphs',
      { book_id: book.id, chapter_id: 'ch-1', keyword: '月光石', include_history: true },
      { channel: 'desktop-mcp' },
    );
    expect(parasRes.isError).toBe(false);
    const parasData = parasRes.data as { paragraphs: Array<{ id: string }> };
    expect(parasData.paragraphs.map((p) => p.id)).toEqual(['p0000002']);

    const titleRes = await kernel.callTool(
      'update_chapter_title',
      {
        book_id: book.id,
        chapter_id: 'ch-1',
        title_translation: '第一章 月光之夜',
        model_label: 'pi-agent',
      },
      { channel: 'desktop-mcp' },
    );
    expect(titleRes.isError).toBe(false);
    const freshTitle = useBooksStore().getBookById(book.id)!.volumes![0]!.chapters![0]!.title;
    expect(typeof freshTitle === 'object' && freshTitle.translation.translation).toBe(
      '第一章 月光之夜',
    );
  });

  it('get_chapter_paragraphs 可跳过空段落、从章节末尾读取，并给出继续读取的位置', async () => {
    const base = createTestBook();
    const blank = (id: string) => ({ id, text: '', selectedTranslationId: '', translations: [] });
    const line = (id: string, text: string) => ({
      id,
      text,
      selectedTranslationId: '',
      translations: [],
    });
    const book = createTestBook({
      volumes: [
        {
          ...base.volumes![0]!,
          chapters: [
            {
              ...base.volumes![0]!.chapters![0]!,
              content: [
                line('pc000001', '一'),
                blank('pc000002'),
                line('pc000003', '二'),
                blank('pc000004'),
                line('pc000005', '三'),
                blank('pc000006'),
                line('pc000007', '四'),
              ],
            },
          ],
        },
      ],
    });
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    type Result = {
      total_paragraphs: number;
      paragraphs: Array<{ index: number; text: string }>;
      has_more: boolean;
      next_start_index: number | null;
    };
    const call = async (args: Record<string, unknown>) =>
      (
        await kernel.callTool(
          'get_chapter_paragraphs',
          { book_id: book.id, chapter_id: 'ch-1', ...args },
          { channel: 'desktop-mcp' },
        )
      ).data as Result;

    // 默认行为不变：空段落也算一条
    const plain = await call({ limit: 3 });
    expect(plain.paragraphs.map((p) => p.text)).toEqual(['一', '', '二']);
    expect(plain.has_more).toBe(true);
    expect(plain.next_start_index).toBe(3);

    // 跳过空段落：limit 只数有内容的段落
    const skipped = await call({ limit: 3, skip_empty: true });
    expect(skipped.paragraphs.map((p) => [p.index, p.text])).toEqual([
      [0, '一'],
      [2, '二'],
      [4, '三'],
    ]);
    expect(skipped.has_more).toBe(true);
    expect(skipped.next_start_index).toBe(5);
    const rest = await call({ limit: 3, skip_empty: true, start_index: skipped.next_start_index });
    expect(rest.paragraphs.map((p) => p.text)).toEqual(['四']);
    expect(rest.has_more).toBe(false);
    expect(rest.next_start_index).toBeNull();

    // 从末尾读取：返回最后几段，仍按原文顺序
    const tail = await call({ limit: 2, skip_empty: true, from_end: true });
    expect(tail.paragraphs.map((p) => [p.index, p.text])).toEqual([
      [4, '三'],
      [6, '四'],
    ]);
    expect(tail.has_more).toBe(true);
    expect(tail.total_paragraphs).toBe(7);
  });

  it('get_chapter_paragraphs 的关键词过滤可选模糊匹配', async () => {
    const book = createTestBook();
    await useBooksStore().addBook(book);
    const kernel = createAgentMcpKernel({ tools: agentMcpTranslationTools });
    const call = async (args: Record<string, unknown>) =>
      (
        await kernel.callTool(
          'get_chapter_paragraphs',
          { book_id: book.id, chapter_id: 'ch-1', ...args },
          { channel: 'desktop-mcp' },
        )
      ).data as { paragraphs: Array<{ id: string }> };

    // 原文是「机の上には月光石が輝いていた。」，查询里把「輝」写成了「光」
    expect((await call({ keyword: '月光石が光いていた' })).paragraphs).toEqual([]);
    expect(
      (await call({ keyword: '月光石が光いていた', fuzzy: true })).paragraphs.map((p) => p.id),
    ).toEqual(['p0000002']);
  });
});
