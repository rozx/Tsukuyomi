import './setup';
import { getPhaseChecklist } from 'src/services/ai/tasks/utils/todo-workflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from 'src/stores/settings';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useAgentMcpStore } from 'src/stores/agent-mcp';
import { createAgentMcpKernel } from 'src/services/agent-mcp/kernel';
import { ALL_AGENT_MCP_TOOLS } from 'src/services/agent-mcp';
import { agentMcpLibraryTools } from 'src/services/agent-mcp/tools/library';
import { agentMcpSearchTools } from 'src/services/agent-mcp/tools/search';
import { getAgentMcpPrompt, listAgentMcpPrompts } from 'src/services/agent-mcp/prompts';
import type { AgentMcpToolSpec } from 'src/services/agent-mcp/types';
import type { Novel } from 'src/models/novel';

function makeTool(overrides: Partial<AgentMcpToolSpec>): AgentMcpToolSpec {
  return {
    name: 'sample_read',
    description: 'sample tool',
    category: 'context',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: false,
    inputSchema: { type: 'object', properties: {} },
    execute: () => ({ ok: true }),
    ...overrides,
  };
}

describe('AgentMcpKernel', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    useContextStore().setCurrentBook(null);
    useAgentMcpStore().clearActivities();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('按三级权限模式过滤工具列表并拦截越权调用', async () => {
    const readTool = makeTool({ name: 'r_tool', permission: 'read_only', readOnlyHint: true });
    const editTool = makeTool({
      name: 'e_tool',
      permission: 'translate_and_edit',
      readOnlyHint: false,
    });
    const fullTool = makeTool({ name: 'd_tool', permission: 'full', readOnlyHint: false });
    const kernel = createAgentMcpKernel({ tools: [readTool, editTool, fullTool] });

    const settings = useSettingsStore();
    await settings.updateAgentMcpSettings({ permissionMode: 'read_only' });
    expect(kernel.listTools('desktop-mcp').map((t) => t.name)).toEqual(['r_tool']);

    const deniedEdit = await kernel.callTool('e_tool', {}, { channel: 'desktop-mcp' });
    expect(deniedEdit.isError).toBe(true);
    expect(deniedEdit.errorCode).toBe('PERMISSION_DENIED');

    await settings.updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });
    expect(kernel.listTools('desktop-mcp').map((t) => t.name)).toEqual(['r_tool', 'e_tool']);

    const deniedDelete = await kernel.callTool('d_tool', {}, { channel: 'desktop-mcp' });
    expect(deniedDelete.isError).toBe(true);
    expect(deniedDelete.errorCode).toBe('PERMISSION_DENIED');
    expect(deniedDelete.errorMessage).toContain('full');

    await settings.updateAgentMcpSettings({ permissionMode: 'full' });
    expect(kernel.listTools('desktop-mcp').map((t) => t.name)).toEqual([
      'r_tool',
      'e_tool',
      'd_tool',
    ]);
    const okDelete = await kernel.callTool('d_tool', {}, { channel: 'desktop-mcp' });
    expect(okDelete.isError).toBe(false);
  });

  it('支持显式 book_id 与当前打开书籍上下文回退，缺失时返回结构化错误', async () => {
    const seenBookIds: string[] = [];
    const bookTool = makeTool({
      name: 'book_tool',
      requiresBookStore: true,
      execute: (args, ctx) => {
        const resolved = ctx.resolveBookId(args.book_id as string | undefined);
        if (!resolved.ok) return resolved.error;
        seenBookIds.push(resolved.bookId);
        return { book_id: resolved.bookId };
      },
    });
    const kernel = createAgentMcpKernel({ tools: [bookTool] });

    // 无当前书且未传 book_id
    const missing = await kernel.callTool('book_tool', {}, { channel: 'desktop-mcp' });
    expect(missing.isError).toBe(true);
    expect(missing.errorCode).toBe('BOOK_ID_REQUIRED');

    // 有当前书时自动回退
    useContextStore().setCurrentBook('book-current');
    const fallback = await kernel.callTool('book_tool', {}, { channel: 'desktop-mcp' });
    expect(fallback.isError).toBe(false);
    expect(seenBookIds).toEqual(['book-current']);

    // 显式传 book_id 优先于当前书
    const explicit = await kernel.callTool(
      'book_tool',
      { book_id: 'book-other' },
      { channel: 'desktop-mcp' },
    );
    expect(explicit.isError).toBe(false);
    expect(seenBookIds).toEqual(['book-current', 'book-other']);
  });

  it('书库 Store 未加载完成时拒绝需要书库的工具并返回 NOT_READY', async () => {
    const booksStore = useBooksStore();
    booksStore.isLoaded = false;

    const handler = vi.fn(() => ({ ok: true }));
    const kernel = createAgentMcpKernel({
      tools: [makeTool({ name: 'needs_books', requiresBookStore: true, execute: handler })],
    });

    const result = await kernel.callTool('needs_books', {}, { channel: 'desktop-mcp' });
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('NOT_READY');
    expect(handler).not.toHaveBeenCalled();
  });

  it('记录活动日志并在启用 notifyOnWrite 时对成功写操作触发通知回调', async () => {
    const onWriteNotify = vi.fn();
    const readTool = makeTool({ name: 'r_tool', readOnlyHint: true });
    const writeTool = makeTool({
      name: 'w_tool',
      permission: 'translate_and_edit',
      readOnlyHint: false,
      execute: () => ({ saved: 3 }),
    });
    const kernel = createAgentMcpKernel({
      tools: [readTool, writeTool],
      onRecordActivity: (entry) => {
        useAgentMcpStore().recordActivity(entry);
      },
      onWriteNotify,
    });

    await kernel.callTool('r_tool', { q: 'hello' }, { channel: 'webmcp' });
    expect(onWriteNotify).not.toHaveBeenCalled();

    await kernel.callTool('w_tool', { chapter_id: 'ch-1' }, { channel: 'desktop-mcp' });
    expect(onWriteNotify).toHaveBeenCalledTimes(1);

    await useSettingsStore().updateAgentMcpSettings({ notifyOnWrite: false });
    await kernel.callTool('w_tool', { chapter_id: 'ch-2' }, { channel: 'desktop-mcp' });
    expect(onWriteNotify).toHaveBeenCalledTimes(1);

    const activities = useAgentMcpStore().activities;
    expect(activities).toHaveLength(3);
    expect(activities[0]?.toolName).toBe('w_tool');
    expect(activities[0]?.channel).toBe('desktop-mcp');
    expect(activities[0]?.status).toBe('success');
  });

  it('活动记录带有返回结果摘要；没有参数时参数摘要为空而不是一对花括号', async () => {
    const kernel = createAgentMcpKernel({
      tools: [
        makeTool({
          name: 'list_things',
          execute: () => ({
            books: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
            total: 3,
            note: '一段比较长的说明文字，用来确认字符串会被截断而不是整段塞进摘要里',
            nested: { deep: true },
            empty: null,
          }),
        }),
        makeTool({ name: 'returns_text', execute: () => 'plain text result' }),
        makeTool({ name: 'returns_nothing', execute: () => undefined }),
        makeTool({
          name: 'fails',
          execute: () => ({ __agentMcpError: true, code: 'BOOM', message: 'it broke' }) as never,
        }),
      ],
      onRecordActivity: (entry) => {
        useAgentMcpStore().recordActivity(entry);
      },
    });

    await kernel.callTool('list_things', {}, { channel: 'desktop-mcp' });
    const listed = useAgentMcpStore().activities[0]!;
    // 没有参数：摘要为空，由界面显示「无参数」
    expect(listed.argsSummary).toBe('');
    // 结果摘要说明返回了什么：数组给出条数，字符串截断，嵌套对象不展开
    expect(listed.resultSummary).toContain('books=[3]');
    expect(listed.resultSummary).toContain('total=3');
    expect(listed.resultSummary).toContain('nested={…}');
    expect(listed.resultSummary).toContain('…');
    expect(listed.resultSummary!.length).toBeLessThan(200);

    await kernel.callTool('returns_text', { q: 'x' }, { channel: 'desktop-mcp' });
    expect(useAgentMcpStore().activities[0]!.argsSummary).toBe('q=x');
    expect(useAgentMcpStore().activities[0]!.resultSummary).toBe('plain text result');

    await kernel.callTool('returns_nothing', {}, { channel: 'desktop-mcp' });
    expect(useAgentMcpStore().activities[0]!.resultSummary).toBeUndefined();

    // 失败的调用只有错误信息，没有结果摘要
    await kernel.callTool('fails', {}, { channel: 'desktop-mcp' });
    const failed = useAgentMcpStore().activities[0]!;
    expect(failed.status).toBe('error');
    expect(failed.errorMessage).toBe('it broke');
    expect(failed.resultSummary).toBeUndefined();
  });

  describe('章节写入按书排队', () => {
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const execute = (args: Record<string, unknown>) => {
      const label = String(args.label);
      started.push(label);
      return new Promise((resolve, reject) => {
        releases.set(label, () => (args.fail ? reject(new Error('boom')) : resolve({ label })));
      });
    };
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const createQueueKernel = (writeQueueMaxWaitMs?: number) =>
      createAgentMcpKernel({
        ...(writeQueueMaxWaitMs !== undefined ? { writeQueueMaxWaitMs } : {}),
        tools: [
          makeTool({
            name: 'queued_write',
            permission: 'translate_and_edit',
            readOnlyHint: false,
            serializeWritesPerBook: true,
            execute,
          }),
          makeTool({
            name: 'plain_write',
            permission: 'translate_and_edit',
            readOnlyHint: false,
            execute,
          }),
          makeTool({ name: 'r_tool', execute }),
        ],
      });

    beforeEach(async () => {
      started.length = 0;
      releases.clear();
      await useSettingsStore().updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });
    });

    it('标记了的写入工具对同一本书按调用顺序一个接一个执行；不同书、其他工具不排队', async () => {
      const kernel = createQueueKernel();
      const call = (tool: string, args: Record<string, unknown>) =>
        kernel.callTool(tool, args, { channel: 'desktop-mcp' });

      const first = call('queued_write', { book_id: 'A', label: 'a1', fail: true });
      const second = call('queued_write', { book_id: 'A', label: 'a2' });
      const otherBook = call('queued_write', { book_id: 'B', label: 'b1' });
      const plain = call('plain_write', { book_id: 'A', label: 'p1' });
      const read = call('r_tool', { book_id: 'A', label: 'r1' });
      await flush();
      expect([...started].sort()).toEqual(['a1', 'b1', 'p1', 'r1']);

      // 前一个失败也不会卡住后面的写入
      releases.get('a1')!();
      expect((await first).isError).toBe(true);
      await flush();
      expect(started).toContain('a2');

      for (const label of ['a2', 'b1', 'p1', 'r1']) releases.get(label)!();
      const results = await Promise.all([second, otherBook, plain, read]);
      expect(results.map((r) => r.isError)).toEqual([false, false, false, false]);
    });

    it('前一个调用迟迟不结束时，后面的调用超时返回可重试 BOOK_WRITE_BUSY 且绝不并发覆盖', async () => {
      const kernel = createQueueKernel(20);
      const call = (label: string) =>
        kernel.callTool('queued_write', { book_id: 'A', label }, { channel: 'desktop-mcp' });

      const first = call('stuck');
      const next = call('next');
      await flush();
      expect(started).toEqual(['stuck']);

      const nextResult = await next;
      expect(nextResult.isError).toBe(true);
      expect(nextResult.errorCode).toBe('BOOK_WRITE_BUSY');
      expect(started).toEqual(['stuck']);

      releases.get('stuck')!();
      expect((await first).isError).toBe(false);

      const after = call('after');
      await flush();
      expect(started).toEqual(['stuck', 'after']);
      releases.get('after')!();
      expect((await after).isError).toBe(false);
    });

    it('会写回整书结构的 MCP 工具全部启用 serializeWritesPerBook', () => {
      const requiredSerialized = [
        'add_chapters',
        'update_book',
        'move_chapters',
        'replace_in_translations',
        'apply_book_updates',
        'upsert_terms',
        'upsert_characters',
        'delete_terms',
        'delete_characters',
        'update_special_instructions',
      ];
      for (const name of requiredSerialized) {
        const spec = ALL_AGENT_MCP_TOOLS.find((tool) => tool.name === name);
        expect(spec, `tool ${name} should exist`).toBeDefined();
        expect(spec?.serializeWritesPerBook, `tool ${name} must serializeWritesPerBook`).toBe(true);
      }
    });

    it('省略 book_id 排队等待期间切换当前书籍，update_book 与 replace_in_translations 仍写入入队时的书籍', async () => {
      const makeQueuedBook = (id: string, title: string, translation: string): Novel => ({
        id,
        title,
        author: '原著者',
        createdAt: new Date('2026-01-01'),
        lastEdited: new Date('2026-01-01'),
        volumes: [
          {
            id: `vol-${id}`,
            title: '第一卷',
            chapters: [
              {
                id: `ch-${id}`,
                title: '第一章',
                lastEdited: new Date('2026-01-01'),
                createdAt: new Date('2026-01-01'),
                content: [
                  {
                    id: `p-${id}`,
                    text: '原文段落',
                    selectedTranslationId: `t-${id}`,
                    translations: [{ id: `t-${id}`, translation, aiModelId: 'model-1' }],
                  },
                ],
              },
            ],
          },
        ],
      });

      const booksStore = useBooksStore();
      const contextStore = useContextStore();
      booksStore.books = [
        makeQueuedBook('book-a', '书 A', '旧词出现'),
        makeQueuedBook('book-b', '书 B', '旧词出现'),
      ];
      booksStore.isLoaded = true;
      contextStore.setCurrentBook('book-a');

      let releaseFirstUpdate!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        let calls = 0;
        vi.spyOn(booksStore, 'updateBook').mockImplementation(async (id, updates) => {
          calls += 1;
          if (calls === 1) {
            resolve();
            await new Promise<void>((r) => {
              releaseFirstUpdate = r;
            });
          }
          const target = booksStore.books.find((b) => b.id === id);
          if (target) Object.assign(target, updates);
        });
      });

      const kernel = createAgentMcpKernel({
        tools: [...agentMcpLibraryTools, ...agentMcpSearchTools],
      });
      const first = kernel.callTool(
        'update_book',
        { author: '作者 A1' },
        { channel: 'desktop-mcp' },
      );
      await firstStarted;

      const second = kernel.callTool(
        'update_book',
        { description: '简介 A' },
        { channel: 'desktop-mcp' },
      );
      const replaceCall = kernel.callTool(
        'replace_in_translations',
        { find: '旧词', replace_with: '新词', dry_run: true },
        { channel: 'desktop-mcp' },
      );

      // 排队期间用户切换到另一本书
      contextStore.setCurrentBook('book-b');
      releaseFirstUpdate();

      const [res1, res2, replaceRes] = await Promise.all([first, second, replaceCall]);
      expect(res1.isError).toBe(false);
      expect(res2.isError).toBe(false);
      expect(booksStore.getBookById('book-a')?.description).toBe('简介 A');
      expect(booksStore.getBookById('book-b')?.description).toBeUndefined();
      expect(replaceRes.isError).toBe(false);
      expect((replaceRes.data as { book_id: string }).book_id).toBe('book-a');
    });
  });

  it('工作流模板带上与站内相同的规则，并且不再让 Agent 把剧情记进记忆', () => {
    const kernel = createAgentMcpKernel({ tools: [] });
    const text = (name: string) =>
      kernel.getPrompt(name, { chapter_id: 'ch-1' })!.messages[0]!.content.text;

    const translate = text('translate-chapter');
    expect(translate).toContain('原文的「」『』在译文中原样保留');
    expect(translate).toContain('严禁自动将带敬语姓名添加为角色别名');
    expect(translate).toContain('严禁保存故事设定、背景、世界观、剧情及情节发展');
    expect(translate).not.toContain('关键剧情节点');

    const polish = text('polish-chapter');
    expect(polish).toContain('摆脱翻译腔');
    expect(polish).toContain('【校对检查项】');
    expect(polish).toContain('原文中黑点・及重复中黑点必须原样保留');
  });

  it('工作流模板与工具的实际约定一致：润色取润色指令，原文前缀长度与校验一致', () => {
    const kernel = createAgentMcpKernel({ tools: [] });
    const text = (name: string) =>
      kernel.getPrompt(name, { chapter_id: 'ch-1' })!.messages[0]!.content.text;
    // get_translation_chunk 默认按翻译任务取特殊指令，润色必须写明 task_type
    expect(text('polish-chapter')).toContain('task_type 设为 "polish"');
    // submit_translations 接受 3~20 个字符的原文前缀
    expect(text('translate-chapter')).toContain('3~20 个字符');
    expect(text('translate-chapter')).not.toContain('3~12');
  });

  it('工作流模板的步骤与站内一致：翻译有准备与复核清单，润色校对只有准备清单', () => {
    const kernel = createAgentMcpKernel({ tools: [] });
    const text = (name: string) =>
      kernel.getPrompt(name, { chapter_id: 'ch-1' })!.messages[0]!.content.text;
    const planning = getPhaseChecklist('planning', 'zh-CN', 'external');
    const review = getPhaseChecklist('review', 'zh-CN', 'external');

    const translate = text('translate-chapter');
    for (const item of [...planning, ...review]) expect(translate).toContain(item);
    expect(translate.indexOf(planning[0]!)).toBeLessThan(
      translate.indexOf('调用 submit_translations'),
    );
    expect(translate).not.toContain('add_translation_batch');

    // 站内的润色、校对没有复核阶段
    const polish = text('polish-chapter');
    for (const item of planning) expect(polish).toContain(item);
    expect(polish).not.toContain(review[0]!);
  });

  it('提供 3 个内置翻译工作流模板并支持按参数渲染', () => {
    const list = listAgentMcpPrompts();
    expect(list.map((p) => p.name)).toEqual([
      'translate-chapter',
      'polish-chapter',
      'import-and-translate',
    ]);

    const prompt = getAgentMcpPrompt('translate-chapter', {
      book_id: 'book-42',
      chapter_id: 'ch-7',
    });
    expect(prompt).not.toBeNull();
    expect(prompt?.messages[0]?.content.text).toContain('book-42');
    expect(prompt?.messages[0]?.content.text).toContain('ch-7');
    expect(prompt?.messages[0]?.content.text).toContain('get_translation_chunk');
    expect(prompt?.messages[0]?.content.text).toContain('submit_translations');
  });
});
