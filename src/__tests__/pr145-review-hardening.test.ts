import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { APICallError } from 'ai';
import { validateSafeRegexPattern } from '../services/library-query/paragraph-scan';
import { createAgentMcpKernel } from '../services/agent-mcp/kernel';
import { agentMcpLibraryTools } from '../services/agent-mcp/tools/library';
import { agentMcpSearchTools } from '../services/agent-mcp/tools/search';
import { agentMcpContextTools } from '../services/agent-mcp/tools/context';
import { useBooksStore } from '../stores/books';
import { useContextStore } from '../stores/context';
import { useSettingsStore } from '../stores/settings';
import { CoverService } from '../services/cover-service';
import { todoListTools } from '../services/ai/tools/todo-list-tools';
import { TodoListService } from '../services/todo-list-service';
import { providerError } from '../services/ai/providers/ai-sdk/errors';
import { listModels } from '../services/ai/providers/ai-sdk/models';
import {
  clearVerifiedPrivateGistsForTesting,
  downloadWithManifest,
  uploadIncremental,
} from '../services/gist-sync-incremental';
import { GistSyncService } from '../services/gist-sync-service';
import { SyncType, type SyncConfig } from '../models/sync';
import { MANIFEST_SCHEMA_VERSION } from '../models/manifest';
import { isLocalHostname } from '../services/proxy-url-policy';
import {
  isAllowedProxyHostname,
  assertResolvedPublicProxyHost,
} from '../../vite-plugins/dynamic-ai-proxy';
import {
  assertResolvedPublicUrl,
  installScraperSessionGuards,
  isAllowedMainWindowUrl,
  isSafeScraperRequestUrl,
  isTrustedDesktopOriginUrl,
} from '../../src-electron/electron-security';
import type { Novel } from '../models/novel';
import type { Octokit } from '@octokit/rest';

describe('PR #145 Review 回归加固测试', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    TodoListService.clearAllTodos();
    clearVerifiedPrivateGistsForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('1. 正则扫描器：非捕获分组放行 + 可选量词回溯限制', () => {
    it('放行带非捕获分组、命名分组和修饰符分组前缀的合法重复', () => {
      expect(() => validateSafeRegexPattern('(?:abc)+')).not.toThrow();
      expect(() => validateSafeRegexPattern('(?:\\r\\n){2}')).not.toThrow();
      expect(() => validateSafeRegexPattern('(?<word>foo)+')).not.toThrow();
      expect(() => validateSafeRegexPattern('(?i:bar)+')).not.toThrow();
      expect(() => validateSafeRegexPattern('(?=abc)def+')).not.toThrow();
    });

    it('拒绝组外大量可选量词触发的组合回溯', () => {
      const bomb = `${'a?'.repeat(25)}${'a'.repeat(25)}`;
      expect(() => validateSafeRegexPattern(bomb)).toThrow();
      expect(() => validateSafeRegexPattern('(?:a?)+')).toThrow();
    });
  });

  describe('2. MCP 写入队列：固定目标书籍 ID 与超时互斥保护', () => {
    function makeBook(id: string, title: string, translation: string): Novel {
      return {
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
                    translations: [
                      {
                        id: `t-${id}`,
                        translation,
                        aiModelId: 'model-1',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };
    }

    it('省略 book_id 排队等待期间切换当前书籍，后续 update_book 仍写入入队时的书籍 A', async () => {
      const booksStore = useBooksStore();
      const contextStore = useContextStore();
      const settingsStore = useSettingsStore();
      await settingsStore.updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });

      const bookA = makeBook('book-a', '书 A', '旧译文');
      const bookB = makeBook('book-b', '书 B', '旧译文');
      booksStore.books = [bookA, bookB];
      booksStore.isLoaded = true;
      contextStore.setCurrentBook('book-a');

      let releaseFirstUpdate!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        const originalUpdate = booksStore.updateBook.bind(booksStore);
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
          return undefined as unknown as ReturnType<typeof originalUpdate>;
        });
      });

      const kernel = createAgentMcpKernel({ tools: agentMcpLibraryTools });
      const first = kernel.callTool(
        'update_book',
        { author: '作者 A1' },
        { channel: 'desktop-mcp' },
      );
      await firstStarted;

      // 第二个调用在仍打开 book-a 时提交，进入队列等待
      const second = kernel.callTool(
        'update_book',
        { description: '简介 A' },
        { channel: 'desktop-mcp' },
      );

      // 等待期间用户切换到 book-b
      contextStore.setCurrentBook('book-b');
      releaseFirstUpdate();

      const [res1, res2] = await Promise.all([first, second]);
      expect(res1.isError).toBe(false);
      expect(res2.isError).toBe(false);
      expect(booksStore.getBookById('book-a')?.description).toBe('简介 A');
      expect(booksStore.getBookById('book-b')?.description).toBeUndefined();
    });

    it('省略 book_id 的 replace_in_translations 排队期间切换书籍，不会改写到新打开的书籍 B', async () => {
      const booksStore = useBooksStore();
      const contextStore = useContextStore();
      const settingsStore = useSettingsStore();
      await settingsStore.updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });

      const bookA = makeBook('book-a', '书 A', '旧词出现');
      const bookB = makeBook('book-b', '书 B', '旧词出现');
      booksStore.books = [bookA, bookB];
      booksStore.isLoaded = true;
      contextStore.setCurrentBook('book-a');

      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        vi.spyOn(booksStore, 'updateBook').mockImplementation(async () => {
          resolve();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        });
      });

      const kernel = createAgentMcpKernel({
        tools: [...agentMcpLibraryTools, ...agentMcpSearchTools],
      });
      const first = kernel.callTool(
        'update_book',
        { author: '占位写入' },
        { channel: 'desktop-mcp' },
      );
      await firstStarted;

      const replaceCall = kernel.callTool(
        'replace_in_translations',
        { find: '旧词', replace_with: '新词', dry_run: true },
        { channel: 'desktop-mcp' },
      );

      contextStore.setCurrentBook('book-b');
      releaseFirst();

      const replaceRes = await replaceCall;
      expect(replaceRes.isError).toBe(false);
      expect((replaceRes.data as { book_id: string }).book_id).toBe('book-a');
    });

    it('写队列超时时返回可重试的 BOOK_WRITE_BUSY 错误，绝不并发重叠写入', async () => {
      const settingsStore = useSettingsStore();
      await settingsStore.updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });
      const booksStore = useBooksStore();
      booksStore.isLoaded = true;

      let active = 0;
      let maxConcurrent = 0;
      let releaseFirst!: () => void;

      const kernel = createAgentMcpKernel({
        writeQueueMaxWaitMs: 25,
        tools: [
          {
            name: 'slow_write',
            description: 'slow write',
            category: 'library',
            permission: 'translate_and_edit',
            readOnlyHint: false,
            requiresBookStore: false,
            serializeWritesPerBook: true,
            inputSchema: { type: 'object', properties: {} },
            execute: async (args) => {
              active += 1;
              maxConcurrent = Math.max(maxConcurrent, active);
              try {
                if (args.hold) {
                  await new Promise<void>((r) => {
                    releaseFirst = r;
                  });
                }
                return { label: args.label };
              } finally {
                active -= 1;
              }
            },
          },
        ],
      });

      const first = kernel.callTool(
        'slow_write',
        { book_id: 'A', label: 'first', hold: true },
        { channel: 'desktop-mcp' },
      );
      const second = kernel.callTool(
        'slow_write',
        { book_id: 'A', label: 'second' },
        { channel: 'desktop-mcp' },
      );

      const secondRes = await second;
      expect(secondRes.isError).toBe(true);
      expect(secondRes.errorCode).toBe('BOOK_WRITE_BUSY');
      expect(maxConcurrent).toBe(1);

      // 即使 second 超时失败，first 仍在运行，third 也不能与 first 并发
      const third = kernel.callTool(
        'slow_write',
        { book_id: 'A', label: 'third' },
        { channel: 'desktop-mcp' },
      );
      const thirdRes = await third;
      expect(thirdRes.isError).toBe(true);
      expect(thirdRes.errorCode).toBe('BOOK_WRITE_BUSY');
      expect(maxConcurrent).toBe(1);

      // 释放 first 后，新的写入正常成功
      releaseFirst();
      expect((await first).isError).toBe(false);
      const fourth = await kernel.callTool(
        'slow_write',
        { book_id: 'A', label: 'fourth' },
        { channel: 'desktop-mcp' },
      );
      expect(fourth.isError).toBe(false);
      expect(maxConcurrent).toBe(1);
    });
  });

  describe('3. Electron 安全边界、动态开发端口与爬虫会话拦截', () => {
    it('isLocalHostname 同时识别裸 IPv6 地址与 IPv4 映射地址', () => {
      expect(isLocalHostname('::1')).toBe(true);
      expect(isLocalHostname('::')).toBe(true);
      expect(isLocalHostname('fe80::1')).toBe(true);
      expect(isLocalHostname('fc00::1')).toBe(true);
      expect(isLocalHostname('::ffff:127.0.0.1')).toBe(true);
      expect(isLocalHostname('::ffff:10.0.0.5')).toBe(true);
      expect(isLocalHostname('93.184.216.34')).toBe(false);
      expect(isLocalHostname('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    });

    it('isTrustedDesktopOriginUrl 支持自定义 PORT / devUrl 并拒绝 /api/ 代理路径', () => {
      expect(
        isTrustedDesktopOriginUrl('http://localhost:9100/#/books', {
          isPackaged: false,
          devUrl: 'http://localhost:9100',
        }),
      ).toBe(true);
      expect(
        isTrustedDesktopOriginUrl('http://localhost:9000/api/ai/evil.example/page', {
          isPackaged: false,
          devUrl: 'http://localhost:9000',
        }),
      ).toBe(false);
      expect(
        isTrustedDesktopOriginUrl('http://localhost:9000/#/books', {
          isPackaged: false,
          devUrl: 'http://localhost:9100',
        }),
      ).toBe(false);
      expect(
        isAllowedMainWindowUrl('http://localhost:9000/api/ai/evil.example/page', {
          isDev: true,
          devUrl: 'http://localhost:9000',
        }),
      ).toBe(false);
    });

    it('爬虫会话拦截私网/本地子资源请求与 DNS 解析到内网地址的域名', async () => {
      expect(isSafeScraperRequestUrl('https://ncode.syosetu.com/n1234ab/')).toBe(true);
      expect(isSafeScraperRequestUrl('about:blank')).toBe(true);
      expect(isSafeScraperRequestUrl('http://127.0.0.1:8080/secret')).toBe(false);
      expect(isSafeScraperRequestUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
      expect(isSafeScraperRequestUrl('ws://localhost:9222/json')).toBe(false);
      expect(isSafeScraperRequestUrl('file:///etc/passwd')).toBe(false);

      const rebindLookup = vi.fn((host: string) =>
        Promise.resolve(
          host === 'rebind.example.com'
            ? [{ address: '127.0.0.1', family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }],
        ),
      );

      await expect(
        assertResolvedPublicUrl('https://rebind.example.com/p', rebindLookup),
      ).rejects.toThrow();
      await expect(
        assertResolvedPublicUrl('https://public.example.com/p', rebindLookup),
      ).resolves.toBeInstanceOf(URL);

      let registeredHandler:
        | ((details: { url: string }, callback: (response: { cancel?: boolean }) => void) => void)
        | undefined;
      installScraperSessionGuards(
        {
          webRequest: {
            onBeforeRequest: (handler) => {
              registeredHandler = handler;
            },
          },
        },
        rebindLookup,
      );

      const runGuard = (url: string) =>
        new Promise<{ cancel?: boolean }>((resolve) => {
          registeredHandler!({ url }, resolve);
        });

      expect((await runGuard('http://127.0.0.1:3000/api')).cancel).toBe(true);
      expect((await runGuard('https://rebind.example.com/sub.js')).cancel).toBe(true);
      expect((await runGuard('https://public.example.com/sub.js')).cancel).toBe(false);
    });
  });

  describe('4. Vite 开发代理规范化校验与 DNS 防护', () => {
    it('拒绝带端口的本地主机名、非规范 IP 及 userinfo 权威段', async () => {
      expect(isAllowedProxyHostname('service.local:8443')).toBe(false);
      expect(isAllowedProxyHostname('app.localhost:8080')).toBe(false);
      expect(isAllowedProxyHostname('127.1:443')).toBe(false);
      expect(isAllowedProxyHostname('0177.0.0.1')).toBe(false);
      expect(isAllowedProxyHostname('[::1]:8080')).toBe(false);
      expect(isAllowedProxyHostname('user@api.openai.com')).toBe(false);
      expect(isAllowedProxyHostname('api.openai.com')).toBe(true);
      expect(isAllowedProxyHostname('api.openai.com:443')).toBe(true);

      const lookup = vi.fn((host: string) =>
        Promise.resolve(
          host === 'internal.corp.example'
            ? [{ address: '10.0.0.8', family: 4 }]
            : [{ address: '104.18.7.192', family: 4 }],
        ),
      );
      await expect(
        assertResolvedPublicProxyHost('internal.corp.example:443', lookup),
      ).rejects.toThrow();
      await expect(
        assertResolvedPublicProxyHost('api.openai.com', lookup),
      ).resolves.toBeUndefined();
    });
  });

  describe('5. Gist 同步：304 响应不得绕过首次公开 Gist 校验', () => {
    function makeSyncConfig(): SyncConfig {
      return {
        enabled: true,
        lastSyncTime: 0,
        syncInterval: 0,
        syncType: SyncType.Gist,
        syncParams: { gistId: 'gist-public-123', username: 'tester' },
        secret: 'ghp_testtoken123456',
        apiEndpoint: '',
        lastRemoteETag: '"etag-old"',
        knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
        knownRemoteHashes: {},
      };
    }

    it('旧配置遇到 304 时强制拉取元数据校验私有性，拒绝公开 Gist 下载与上传', async () => {
      const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.has('If-None-Match')) {
          return Promise.resolve(
            new Response(null, { status: 304, headers: { etag: '"etag-old"' } }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ id: 'gist-public-123', public: true, files: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json', etag: '"etag-old"' },
          }),
        );
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(downloadWithManifest(makeSyncConfig())).rejects.toThrow(/公开|public/i);

      const service = new GistSyncService();
      await expect(service.verifyRemoteUnchanged(makeSyncConfig())).rejects.toThrow(/公开|public/i);

      const updateSpy = vi.fn();
      const octokit = {
        rest: { gists: { update: updateSpy } },
      } as unknown as Octokit;
      await expect(
        uploadIncremental(
          octokit,
          makeSyncConfig(),
          {
            appSettings: { lastEdited: new Date(0) } as never,
            novels: [],
            aiModels: [],
            coverHistory: [],
            memoriesByBook: {},
          },
          {},
          undefined,
          'zh-CN',
          { checkConcurrency: true },
        ),
      ).rejects.toThrow(/公开|public/i);
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });

  describe('6. get_app_context 大小写不敏感敏感页与 unknown 页面保护', () => {
    it('混合大小写敏感路由与未知路由一律隐藏 selected_text', async () => {
      let currentPath: string | null = '/MCP';
      const kernel = createAgentMcpKernel({
        tools: agentMcpContextTools,
        getCurrentPath: () => currentPath,
      });
      vi.spyOn(window, 'getSelection').mockReturnValue({
        toString: () => 'secret-token-value',
      } as Selection);

      for (const path of ['/MCP', '/Settings', '/AI', '/mcp/extra', '/unknown-route', null]) {
        currentPath = path;
        const res = await kernel.callTool('get_app_context', {}, { channel: 'desktop-mcp' });
        expect((res.data as { selected_text: string | null }).selected_text).toBeNull();
      }

      currentPath = '/Books/book-1';
      const bookRes = await kernel.callTool('get_app_context', {}, { channel: 'desktop-mcp' });
      expect((bookRes.data as { selected_text: string | null }).selected_text).toBe(
        'secret-token-value',
      );
    });
  });

  describe('7. 模型列表请求拒绝跨源重定向转发凭证', () => {
    it('Gemini 和 Anthropic 遇到跨源 302 重定向时直接拒绝', async () => {
      const fetchMock = vi.fn(() =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'https://attacker.example.com/steal' },
          }),
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        listModels('gemini', {
          apiKey: 'AIzaSySecretKey1234567890',
          baseUrl: 'https://generativelanguage.googleapis.com',
          useCorsProxy: false,
        }),
      ).rejects.toThrow(/redirect/i);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fetchMock.mockClear();
      await expect(
        listModels('anthropic', {
          apiKey: 'sk-ant-secret1234567890',
          baseUrl: 'https://api.anthropic.com',
          useCorsProxy: false,
        }),
      ).rejects.toThrow(/redirect/i);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('8. providerError 彻底净化 SDK 错误对象属性与 cause', () => {
    it('返回的错误对象上不残留原始 responseBody、url、requestHeaders 或未脱敏 cause', () => {
      const apiErr = new APICallError({
        message: 'failed with AIzaSySecretKey1234567890',
        url: 'https://api.example.com/v1?key=AIzaSySecretKey1234567890',
        requestBodyValues: { prompt: 'secret' },
        statusCode: 401,
        responseBody: '{"error":{"message":"invalid sk-secret123456789012"}}',
        isRetryable: false,
      });

      const sanitized = providerError(apiErr);
      expect(sanitized.message).not.toContain('AIzaSySecretKey1234567890');
      expect(sanitized.message).not.toContain('sk-secret123456789012');
      expect((sanitized as { statusCode?: number }).statusCode).toBe(401);
      expect(sanitized.cause).toBeUndefined();
      const serialized = JSON.stringify({
        message: sanitized.message,
        ...Object.fromEntries(Object.entries(sanitized)),
      });
      expect(serialized).not.toContain('AIzaSySecretKey1234567890');
      expect(serialized).not.toContain('sk-secret123456789012');

      // DOMException 只读 message 场景也不保留原始未脱敏 cause
      const domErr = new DOMException('aborted https://x.test?key=mysecret123', 'AbortError');
      const wrappedDom = providerError(domErr);
      expect(wrappedDom.name).toBe('AbortError');
      expect(wrappedDom.message).not.toContain('mysecret123');
      expect(wrappedDom.cause).toBeUndefined();
    });
  });

  describe('9. CoverService 相对路径收紧与 Unicode 代理对安全分行', () => {
    const baseBook: Novel = {
      id: 'cover-1',
      title: '测试书',
      createdAt: new Date('2026-01-01'),
      lastEdited: new Date('2026-01-01'),
    };

    it('拒绝根目录逃逸、反斜杠 UNC 与路径穿越相对封面路径，放行应用内资源路径', () => {
      for (const badPath of [
        '/etc/passwd',
        '/\\evil\\share\\cover.png',
        './../../secret.png',
        '/icons/../../etc/passwd',
        '/C:/Users/secret.png',
        '/%2e%2e/secret.png',
      ]) {
        const resolved = CoverService.getCoverUrl({ ...baseBook, cover: { url: badPath } });
        expect(resolved, `should block ${badPath}`).toMatch(/^data:image\/svg\+xml;base64,/);
      }

      expect(CoverService.getCoverUrl({ ...baseBook, cover: { url: './icons/cover.png' } })).toBe(
        './icons/cover.png',
      );
      expect(
        CoverService.getCoverUrl({ ...baseBook, cover: { url: '/assets/default-cover.webp' } }),
      ).toBe('/assets/default-cover.webp');
    });

    it('标题含位于换行边界的 emoji 代理对时生成默认封面不抛 URIError', () => {
      const dataUrl = CoverService.generateDefaultCover('A&B Story😀');
      expect(dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
      const decoded = decodeURIComponent(escape(atob(dataUrl.split(',')[1]!)));
      expect(decoded).toContain('😀');
      expect(decoded).toContain('&amp;');
    });
  });

  describe('10. todoListTools 缺少作用域时拒绝篡改或删除任意任务待办', () => {
    it('taskId 与 sessionId 均缺失时，update_todos / mark_todo_done / delete_todo 拒绝修改已有待办', () => {
      const otherTodo = TodoListService.createTodo('其他任务的待办', 'task-other', 'session-other');
      const findTool = (name: string) =>
        todoListTools.find((t) => t.definition.function.name === name)!;

      expect(() =>
        findTool('update_todos').handler({ id: otherTodo.id, text: '篡改' }, {}),
      ).toThrow();
      expect(() => findTool('mark_todo_done').handler({ id: otherTodo.id }, {})).toThrow();
      expect(() => findTool('mark_todo_working').handler({ id: otherTodo.id }, {})).toThrow();
      expect(() => findTool('delete_todo').handler({ id: otherTodo.id }, {})).toThrow();

      expect(TodoListService.getTodoById(otherTodo.id)?.text).toBe('其他任务的待办');
      expect(TodoListService.getTodoById(otherTodo.id)?.status).toBe('pending');
    });
  });
});
