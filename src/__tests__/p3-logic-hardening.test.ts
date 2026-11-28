import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { TodoListService } from 'src/services/todo-list-service';
import { todoListTools } from 'src/services/ai/tools/todo-list-tools';
import { ToolDispatcher } from 'src/services/ai/tasks/utils/tool-dispatcher';
import type { ToolHandlerContext } from 'src/services/ai/tasks/utils/tool-dispatcher/types';
import { createModel } from 'src/services/ai/providers/ai-sdk/model';
import { normalizeCompatibleStream } from 'src/services/ai/providers/ai-sdk/compatible-stream';
import { webSearchTools } from 'src/services/ai/tools/web-search-tools';
import { GlobalConfig } from 'src/services/global-config-cache';
import {
  FirecrawlClient,
  __resetFirecrawlClientForTesting,
} from 'src/services/firecrawl/firecrawl-client';
import { CoverService } from 'src/services/cover-service';
import { EmbeddingWorkerClient } from 'src/services/embedding-worker-client';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import { EmbeddingService } from 'src/services/embedding-service';
import * as memoryEmbeddingLookup from 'src/utils/memory-embedding-lookup';
import * as settingsLookup from 'src/utils/settings-lookup';
import { executeToolCallLoop } from 'src/services/ai/tasks/utils/task-runner';
import type { AIToolCall, ChatMessage } from 'src/services/ai/types/ai-service';
import { ToolRegistry } from 'src/services/ai/tools';
import type { Novel } from 'src/models/novel';

function findTodoTool(name: string) {
  const tool = todoListTools.find((t) => t.definition.function.name === name);
  if (!tool) throw new Error(`Missing todo tool: ${name}`);
  return tool;
}

describe('Step 7 逻辑 Bug 与稳定性回归测试', () => {
  beforeEach(() => {
    TodoListService.clearAllTodos();
    __resetFirecrawlClientForTesting();
    EmbeddingQueue.__resetForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    TodoListService.clearAllTodos();
    __resetFirecrawlClientForTesting();
    EmbeddingQueue.__resetForTesting();
  });

  describe('todo-list-tools 任务/会话归属隔离', () => {
    it('拒绝跨 taskId / sessionId 更新、打卡或删除其他任务的待办事项', () => {
      const todoB = TodoListService.createTodo('任务 B 待办', 'task-B', 'session-B');
      const ctxA = {
        taskId: 'task-A',
        sessionId: 'session-A',
        languages: { uiLocale: 'zh-CN' as const, targetLanguage: 'zh-CN' as const },
      };

      expect(() =>
        findTodoTool('update_todos').handler({ id: todoB.id, text: '篡改' }, ctxA),
      ).toThrow();
      expect(() => findTodoTool('mark_todo_done').handler({ id: todoB.id }, ctxA)).toThrow();
      expect(() => findTodoTool('mark_todo_working').handler({ id: todoB.id }, ctxA)).toThrow();
      expect(() => findTodoTool('delete_todo').handler({ id: todoB.id }, ctxA)).toThrow();

      // 任务 B 的待办保持原样未被修改或删除
      const stillB = TodoListService.getTodoById(todoB.id);
      expect(stillB?.text).toBe('任务 B 待办');
      expect(stillB?.status).toBe('pending');
    });
  });

  describe('TaskRunner 简短规划模式工具消息顺序 & ToolDispatcher 取消信号', () => {
    it('briefPlanning 重复调用关键工具时，不打乱 history 中 role: tool 消息与 tool_calls 的顺序', async () => {
      const history: ChatMessage[] = [];
      let turn = 0;

      vi.spyOn(ToolRegistry, 'handleToolCall').mockImplementation((call) =>
        Promise.resolve({
          tool_call_id: call.id,
          role: 'tool',
          name: call.function.name,
          content: JSON.stringify({ ok: true, name: call.function.name }),
        }),
      );

      await executeToolCallLoop({
        history,
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_term',
              description: 'get term',
              parameters: { type: 'object', properties: {} },
            },
          },
          {
            type: 'function',
            function: {
              name: 'list_terms',
              description: 'list terms',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
        aiServiceConfig: { apiKey: 'k', model: 'm' },
        generateText: () => {
          turn += 1;
          if (turn === 1) {
            return Promise.resolve({
              text: '',
              toolCalls: [
                { id: 'call-1', type: 'function', function: { name: 'get_term', arguments: '{}' } },
                {
                  id: 'call-2',
                  type: 'function',
                  function: { name: 'list_terms', arguments: '{}' },
                },
              ],
            });
          }
          return Promise.resolve({ text: 'done' });
        },
        taskType: 'translation',
        logLabel: 'test',
        bookId: 'book-1',
        chunkText: 'hello',
        paragraphIds: undefined,
        handleAction: vi.fn(),
        onToast: undefined,
        taskId: undefined,
        aiProcessingStore: undefined,
        isBriefPlanning: true,
        languages: { uiLocale: 'zh-CN', targetLanguage: 'zh-CN' },
        maxTurns: 2,
      }).catch(() => undefined);

      const toolMessages = history.filter((m) => m.role === 'tool');
      expect(toolMessages.map((m) => m.tool_call_id)).toEqual(['call-1', 'call-2']);
      // 第二个工具消息仍附加了简短规划提醒
      const secondToolContent = toolMessages[1]!.content ?? '';
      expect(secondToolContent).toContain('list_terms');
      expect(secondToolContent.length).toBeGreaterThan(30);
    });

    it('ToolDispatcher 在 signal 已取消时中止后续工具执行', async () => {
      const ac = new AbortController();
      const executed: string[] = [];
      const dispatcher = new ToolDispatcher({
        context: {
          config: { aiServiceConfig: { apiKey: 'k', model: 'm', signal: ac.signal } },
          getCurrentStatus: () => 'planning',
          executeToolCall: (call: AIToolCall, name: string) => {
            executed.push(name);
            ac.abort();
            return Promise.resolve({
              tool_call_id: call.id,
              role: 'tool',
              name,
              content: '{}',
            });
          },
          captureToolCallResult: vi.fn(),
          applyPendingStatusUpdate: () => undefined,
          handleBatchExtraction: () => Promise.resolve(),
          collectPlanningInfo: () => undefined,
          incrementWorkingRejectedWriteCount: vi.fn(),
          logLabel: 'test',
          taskType: 'translation',
        } as unknown as ToolHandlerContext,
        allowedToolNames: new Set(['tool_a', 'tool_b']),
        toolCallCounts: new Map(),
        productiveTools: new Set(),
      });

      await dispatcher.dispatchToolCalls(
        [
          { id: '1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
          { id: '2', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
        ],
        '',
      );
      expect(executed).toEqual(['tool_a']);
    });
  });

  describe('AI SDK Provider 默认超时、大小写 Content-Type 与重试 toolCallOrder 重置', () => {
    it('OpenAI 与 Anthropic 未传 signal 时也配置默认 abortSignal', () => {
      const openai = createModel('openai', { apiKey: 'k', model: 'gpt-4o' }, {});
      const anthropic = createModel('anthropic', { apiKey: 'k', model: 'claude-sonnet-4-5' }, {});
      expect(openai.abortSignal).toBeInstanceOf(AbortSignal);
      expect(anthropic.abortSignal).toBeInstanceOf(AbortSignal);
    });

    it('normalizeCompatibleStream 忽略 Content-Type 大小写', async () => {
      const sse = 'data: {"choices":[{"delta":{"reasoning":"think-1"}}]}\n\n' + 'data: [DONE]\n\n';
      const response = new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'TEXT/EVENT-STREAM; charset=utf-8' },
      });
      const out = normalizeCompatibleStream(response, []);
      const text = await out.text();
      expect(text).toContain('"reasoning_content":"think-1"');
    });
  });

  describe('Web 搜索工具透传 signal 与 Firecrawl Retry-After HTTP-date 解析', () => {
    it('search_web 与 fetch_webpage 向底层请求透传 context.signal', async () => {
      vi.spyOn(GlobalConfig, 'ensureInitialized').mockResolvedValue(undefined);
      vi.spyOn(GlobalConfig, 'getTavilyApiKey').mockReturnValue('tvly-test-key');
      vi.spyOn(GlobalConfig, 'getFirecrawlFallbackEnabled').mockReturnValue(false);

      const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({
        data: {
          results: [
            { title: 'T', content: 'C', url: 'https://example.com', rawContent: '<h1>T</h1>body' },
          ],
        },
      });
      const ac = new AbortController();

      const searchTool = webSearchTools.find((t) => t.definition.function.name === 'search_web')!;
      const fetchTool = webSearchTools.find((t) => t.definition.function.name === 'fetch_webpage')!;

      await searchTool.handler({ query: 'hello' }, { signal: ac.signal });
      await fetchTool.handler({ url: 'https://example.com/page' }, { signal: ac.signal });

      expect(postSpy).toHaveBeenCalledTimes(2);
      expect((postSpy.mock.calls[0]?.[2] as { signal?: AbortSignal })?.signal).toBe(ac.signal);
      expect((postSpy.mock.calls[1]?.[2] as { signal?: AbortSignal })?.signal).toBe(ac.signal);
    });

    it('FirecrawlClient 解析 RFC 7231 HTTP-date 格式的 Retry-After 头', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
      const futureDate = new Date(Date.now() + 45_000).toUTCString();
      vi.spyOn(GlobalConfig, 'ensureInitialized').mockResolvedValue(undefined);
      vi.spyOn(GlobalConfig, 'getFirecrawlApiKey').mockReturnValue('fc-key');
      const postSpy = vi
        .spyOn(axios, 'post')
        .mockResolvedValueOnce({
          status: 429,
          headers: { 'retry-after': futureDate },
          data: { error: 'rate limited' },
        })
        .mockResolvedValueOnce({
          status: 200,
          headers: {},
          data: { data: { markdown: '# ok', metadata: { statusCode: 200, title: 'ok' } } },
        });

      const scrapePromise = FirecrawlClient.scrape('https://example.com', { format: 'markdown' });
      // 等待首次 429 响应并设置限速暂停
      await vi.waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));
      const pausedMs = FirecrawlClient.pauseRemainingMs();
      // 应解析出约 45 秒而非回落到默认 20 秒
      expect(pausedMs).toBeGreaterThan(35_000);
      expect(pausedMs).toBeLessThanOrEqual(46_000);

      await vi.advanceTimersByTimeAsync(46_000);
      const res = await scrapePromise;
      expect(res.content).toBe('# ok');
    });
  });

  describe('CoverService XML 实体分行保护与 URL 协议校验', () => {
    it('generateDefaultCover 先分行再转义，不会把 &amp; 实体截断到两行破坏 SVG', () => {
      // 11 个汉字 + '&' 正好落在 maxLineLength=12 边界，若先转义再切行会截断 &amp;
      const title = '一二三四五六七八九十甲&乙丙丁';
      const dataUrl = CoverService.generateDefaultCover(title, 'A & B <C>');
      const b64 = dataUrl.replace(/^data:image\/svg\+xml;base64,/, '');
      const svg = decodeURIComponent(escape(atob(b64)));

      // 不应存在被截断的裸 &（即不跟着 amp;/lt;/gt;/quot;/#039; 的 &）
      expect(svg).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#039;)/);
      expect(svg).toContain('&amp;');
    });

    it('getCoverUrl 拒绝 javascript: / file: / data:text/html 等非法封面 URL 并回退默认封面', () => {
      const baseBook: Novel = {
        id: 'b1',
        title: '安全封面测试',
        createdAt: new Date(),
        lastEdited: new Date(),
      };
      for (const badUrl of [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'data:text/html,<script>alert(1)</script>',
        'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      ]) {
        const resolved = CoverService.getCoverUrl({ ...baseBook, cover: { url: badUrl } });
        expect(resolved).toMatch(/^data:image\/svg\+xml;base64,/);
        expect(resolved).not.toBe(badUrl);
      }
    });
  });

  describe('EmbeddingWorkerClient 排队心跳续期与 EmbeddingQueue 失败重试', () => {
    it('EmbeddingWorkerClient 在前序 embed 返回时为后续排队 embed 续期，避免排队饥饿误杀', async () => {
      vi.useFakeTimers();
      const workers: MockWorker[] = [];
      class MockWorker {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: ((e: ErrorEvent) => void) | null = null;
        onmessageerror: (() => void) | null = null;
        requests: Array<{ id: number; generation: number; action: string }> = [];
        terminated = false;
        constructor() {
          workers.push(this);
        }
        postMessage(req: { id: number; generation: number; action: string }) {
          this.requests.push(req);
        }
        terminate() {
          this.terminated = true;
        }
      }
      vi.stubGlobal('Worker', MockWorker);

      const onFatal = vi.fn();
      const client = new EmbeddingWorkerClient({ onEvent: vi.fn(), onFatal });
      const p1 = client.embed(['doc1'], 'document', 'document');
      const p2 = client.embed(['doc2'], 'document', 'document');

      // 经过 40 秒，第一个 embed 返回：应刷新仍在排队的 p2 的超时计时
      await vi.advanceTimersByTimeAsync(40_000);
      expect(onFatal).not.toHaveBeenCalled();
      const lastWorker = workers.at(-1)!;
      const req1 = lastWorker.requests[0]!;
      const req2 = lastWorker.requests[1]!;
      lastWorker.onmessage?.(
        new MessageEvent('message', {
          data: {
            kind: 'response',
            id: req1.id,
            generation: req1.generation,
            success: true,
            data: [new Float32Array([1, 0])],
          },
        }),
      );
      await expect(p1).resolves.toHaveLength(1);

      // 再经过 40 秒（总 80 秒 > 60 秒单次上限），因为 p1 完成时已续期，p2 仍未超时
      await vi.advanceTimersByTimeAsync(40_000);
      expect(onFatal).not.toHaveBeenCalled();
      lastWorker.onmessage?.(
        new MessageEvent('message', {
          data: {
            kind: 'response',
            id: req2.id,
            generation: req2.generation,
            success: true,
            data: [new Float32Array([0, 1])],
          },
        }),
      );
      await expect(p2).resolves.toHaveLength(1);
      client.dispose();
    });

    it('EmbeddingQueue 单条 memory 持久化偶发失败时会重新入队重试', async () => {
      vi.spyOn(settingsLookup, 'readEnableLocalEmbeddingFromDB').mockResolvedValue(true);
      vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
      vi.spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue({
        id: 'mem-retry-1',
        bookId: 'book-1',
        summary: '摘要',
        content: '正文',
        createdAt: 1,
        lastAccessedAt: 1,
      });
      vi.spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([
        new Float32Array([1, 0]),
        new Float32Array([0, 1]),
      ]);
      const updateSpy = vi
        .spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB')
        .mockRejectedValueOnce(new Error('transient IDB error'))
        .mockResolvedValueOnce(true);

      EmbeddingQueue.enqueueMemory('mem-retry-1', 'book-1');
      await vi.waitFor(
        () => {
          expect(updateSpy).toHaveBeenCalledTimes(2);
          expect(EmbeddingQueue.isRunning()).toBe(false);
        },
        { timeout: 2000 },
      );
    });
  });
});
