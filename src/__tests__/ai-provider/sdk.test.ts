import '../setup';
import { afterEach, beforeEach, describe } from 'bun:test';
import { expect, it, vi } from 'vitest';
import { APICallError } from 'ai';
import { AIServiceFactory } from '../../services/ai/ai-service-factory';
import { AiSdkAIService } from '../../services/ai/providers/ai-sdk/service';
import { createModel } from '../../services/ai/providers/ai-sdk/model';
import { listModels } from '../../services/ai/providers/ai-sdk/models';
import {
  collectRequestSecrets,
  providerError,
  sanitizeSensitiveText,
} from '../../services/ai/providers/ai-sdk/errors';
import { normalizeCompatibleStream } from '../../services/ai/providers/ai-sdk/compatible-stream';
import {
  anthropicStream,
  config,
  geminiStream,
  openAIStream,
  stubTransport,
  tools,
} from './fixtures';
import type { TextGenerationChunk } from '../../services/ai/types/ai-service';

describe('AI SDK 唯一实现与厂商行为', () => {
  let transport: ReturnType<typeof stubTransport>;
  beforeEach(() => {
    transport = stubTransport();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('默认使用 SDK，存储不可用也不影响提供商选择', () => {
    expect(AIServiceFactory.getService('openai')).toBeInstanceOf(AiSdkAIService);
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('存储不可用');
    });
    expect(AIServiceFactory.getService('gemini')).toBeInstanceOf(AiSdkAIService);
  });

  it('请求并透传 OpenAI 实测用量，包括零值、思考和缓存', async () => {
    transport.responses.push(
      openAIStream(
        [{ content: '回答' }],
        [
          {
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 12,
              total_tokens: 112,
              completion_tokens_details: { reasoning_tokens: 4 },
              prompt_tokens_details: { cached_tokens: 0 },
            },
          },
        ],
      ),
    );
    const result = await AIServiceFactory.getService('openai').generateText(config, {
      prompt: '问题',
    });
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 12,
      reasoningTokens: 4,
      cachedInputTokens: 0,
    });
    expect(transport.requests[0]?.body).toMatchObject({ stream_options: { include_usage: true } });
  });

  it.each(['openai', 'gemini'] as const)('%s 未报告用量时不伪造零值', async (provider) => {
    transport.responses.push(
      provider === 'openai'
        ? openAIStream([{ content: '回答' }])
        : geminiStream([{ text: '回答' }]),
    );
    expect(
      (await AIServiceFactory.getService(provider).generateText(config, { prompt: '问题' })).usage,
    ).toBeUndefined();
  });

  it('Gemini signature 随工具调用回传同一调用，usage 来自厂商', async () => {
    transport.responses.push(
      geminiStream(
        [{ functionCall: { name: 'read_book', args: { id: 'a' } }, thoughtSignature: 'signed-a' }],
        [
          {
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 9,
              thoughtsTokenCount: 3,
              cachedContentTokenCount: 10,
            },
          },
        ],
      ),
    );
    const service = AIServiceFactory.getService('gemini');
    const result = await service.generateText(config, { prompt: '读取', tools });
    expect(result.toolCalls?.[0]?.providerMetadata).toMatchObject({
      google: { thoughtSignature: 'signed-a' },
    });
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 12,
      reasoningTokens: 3,
      cachedInputTokens: 10,
    });
    transport.responses.push(geminiStream([{ text: '完成' }]));
    await service.generateText(config, {
      tools,
      messages: [
        { role: 'user', content: '读取' },
        { role: 'assistant', content: result.text, tool_calls: result.toolCalls! },
        {
          role: 'tool',
          content: '内容',
          tool_call_id: result.toolCalls![0]!.id,
          name: 'read_book',
        },
      ],
    });
    expect(transport.requests[1]?.body.contents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'model',
          parts: expect.arrayContaining([
            expect.objectContaining({
              thoughtSignature: 'signed-a',
              functionCall: expect.objectContaining({ name: 'read_book', args: { id: 'a' } }),
            }),
          ]),
        }),
      ]),
    );
  });

  it.each([true, false])('Gemini 尊重 baseUrl、自定义头与代理开关 %s', async (useCorsProxy) => {
    transport.responses.push(geminiStream([{ text: '完成' }]));
    transport.proxy.mockImplementation((url, useProxy) =>
      useProxy ? `https://proxy.fixture/?url=${encodeURIComponent(url)}` : url,
    );
    await AIServiceFactory.getService('gemini').generateText(
      {
        ...config,
        baseUrl: 'https://google.fixture/',
        useCorsProxy,
        customHeaders: { 'X-Fixture': 'gemini' },
      },
      { prompt: '问题' },
    );
    expect(transport.proxy).toHaveBeenCalledWith(
      expect.stringContaining('https://google.fixture/v1beta/models/'),
      useCorsProxy,
    );
    expect(
      transport.requests[0]?.url.startsWith(
        useCorsProxy ? 'https://proxy.fixture/' : 'https://google.fixture/',
      ),
    ).toBe(true);
    expect(transport.requests[0]?.headers.get('x-fixture')).toBe('gemini');
  });

  it.each(['openai', 'gemini', 'anthropic'] as const)(
    '%s 取消后不再发送流块或完成通知',
    async (provider) => {
      transport.responses.push(
        {
          openai: () => openAIStream([{ content: '第一段' }, { content: '第二段' }]),
          gemini: () => geminiStream([{ text: '第一段' }, { text: '第二段' }]),
          anthropic: () => anthropicStream([{ text: '第一段' }, { text: '第二段' }]),
        }[provider](),
      );
      const controller = new AbortController();
      const chunks: TextGenerationChunk[] = [];
      await expect(
        AIServiceFactory.getService(provider).generateText(
          { ...config, signal: controller.signal },
          { prompt: '问题' },
          (chunk) => {
            chunks.push(chunk);
            controller.abort();
          },
        ),
      ).rejects.toSatisfy(
        (error: Error) => error.name === 'AbortError' || error.message.includes('取消'),
      );
      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.done).toBe(false);
    },
  );

  it.each(['openai', 'gemini', 'anthropic'] as const)(
    '%s 非瞬时错误不重试且保留超限原文',
    async (provider) => {
      transport.responses.push(
        Response.json(
          {
            error: {
              message: 'maximum context length exceeded',
              code: 400,
              status: 'INVALID_ARGUMENT',
            },
          },
          { status: 400 },
        ),
      );
      await expect(
        AIServiceFactory.getService(provider).generateText(config, { prompt: '问题' }),
      ).rejects.toThrow('maximum context length exceeded');
      expect(transport.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['openai', 429],
    ['openai', 500],
    ['gemini', 429],
    ['gemini', 500],
    ['anthropic', 429],
    ['anthropic', 529],
  ] as const)('%s 瞬时错误 %s 最多重试两次', async (provider, status) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    for (let attempt = 0; attempt < 3; attempt++)
      transport.responses.push(
        Response.json(
          { error: { message: 'fixture busy', code: status, status: 'UNAVAILABLE' } },
          { status },
        ),
      );
    const pending = expect(
      AIServiceFactory.getService(provider).generateText(config, { prompt: '问题' }),
    ).rejects.toThrow('fixture busy');
    await vi.runAllTimersAsync();
    await pending;
    expect(transport.fetch).toHaveBeenCalledTimes(3);
  });

  it('Gemini 无调用者 signal 时设置 100 秒超时', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    transport.responses.push(geminiStream([{ text: '完成' }]));
    await AIServiceFactory.getService('gemini').generateText(config, { prompt: '问题' });
    expect(timeout).toHaveBeenCalledWith(100_000);
  });

  it('只报告输入用量时，输出、缓存和思考用量保持缺省', async () => {
    transport.responses.push(
      openAIStream([{ content: '回答' }], [{ choices: [], usage: { prompt_tokens: 100 } }]),
    );
    expect(
      (await AIServiceFactory.getService('openai').generateText(config, { prompt: '问题' })).usage,
    ).toEqual({ inputTokens: 100 });
  });

  it('流块采用厂商报告的服务模型名', async () => {
    transport.responses.push(openAIStream([{ content: '回答' }]));
    const chunks: TextGenerationChunk[] = [];
    await AIServiceFactory.getService('openai').generateText(
      config,
      { prompt: '问题' },
      (chunk) => {
        chunks.push(chunk);
      },
    );
    expect(chunks.every((chunk) => chunk.model === 'served-model')).toBe(true);
  });

  it.each([408, 409])('遵守契约：4xx 中的 %s 不自动重试', async (status) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    for (let attempt = 0; attempt < 3; attempt++) {
      transport.responses.push(
        Response.json({ error: { message: 'fixture rejected' } }, { status }),
      );
    }
    const pending = expect(
      AIServiceFactory.getService('openai').generateText(config, { prompt: '问题' }),
    ).rejects.toThrow('fixture rejected');
    await vi.runAllTimersAsync();
    await pending;
    expect(transport.fetch).toHaveBeenCalledTimes(1);
  });

  it('连接失败在输出前重试，成功后不额外发起请求', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    transport.fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    transport.responses.push(openAIStream([{ content: '恢复成功' }]));
    const pending = expect(
      AIServiceFactory.getService('openai').generateText(config, { prompt: '问题' }),
    ).resolves.toMatchObject({ text: '恢复成功' });
    await vi.runAllTimersAsync();
    await pending;
    expect(transport.fetch).toHaveBeenCalledTimes(2);
  });

  it('已经开始输出后遇到流错误，不重试或伪造完成通知', async () => {
    transport.responses.push(
      openAIStream(
        [{ content: '第一段' }],
        [{ error: { message: 'stream broken', type: 'server_error', code: 'server_error' } }],
      ),
    );
    const chunks: TextGenerationChunk[] = [];
    await expect(
      AIServiceFactory.getService('openai').generateText(config, { prompt: '问题' }, (chunk) => {
        chunks.push(chunk);
      }),
    ).rejects.toThrow('stream broken');
    expect(chunks.some((chunk) => chunk.done)).toBe(false);
    expect(transport.fetch).toHaveBeenCalledTimes(1);
  });

  it('原生 reasoning 与 think 标签同时存在时各段只交付一次', async () => {
    transport.responses.push(
      openAIStream([{ reasoning_content: '原生思考' }, { content: '<think>标签思考</think>回答' }]),
    );
    const chunks: TextGenerationChunk[] = [];
    const result = await AIServiceFactory.getService('openai').generateText(
      config,
      { prompt: '问题' },
      (chunk) => {
        chunks.push(chunk);
      },
    );
    expect(result).toMatchObject({ text: '回答', reasoningContent: '原生思考标签思考' });
    expect(chunks.map((chunk) => chunk.reasoningContent ?? '').join('')).toBe('原生思考标签思考');
  });

  it('名称晚到达的并行工具调用仍保持首次出现的顺序', async () => {
    transport.responses.push(
      openAIStream([
        {
          tool_calls: [
            { index: 0, id: 'a', function: { arguments: '{"id":' } },
            { index: 1, id: 'b', function: { name: 'read_book', arguments: '{"id":"b"}' } },
          ],
        },
        { tool_calls: [{ index: 0, function: { name: 'read_book', arguments: '"a"}' } }] },
      ]),
    );
    const result = await AIServiceFactory.getService('openai').generateText(config, {
      prompt: '读取',
      tools,
    });
    expect(result.toolCalls?.map((call) => [call.id, call.function.arguments])).toEqual([
      ['a', '{"id":"a"}'],
      ['b', '{"id":"b"}'],
    ]);
  });

  it('Gemini listModels 通过 x-goog-api-key 请求头传密钥，不拼入 URL query，且 401 报错不吞错', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 401 }),
      );

    const models = await listModels('gemini', {
      apiKey: 'AIzaSySecretKey1234567890',
      baseUrl: 'https://generativelanguage.googleapis.com',
      useCorsProxy: false,
    });
    expect(models).toHaveLength(1);
    const [requestedUrl, init] = fetchSpy.mock.calls[0]!;
    const urlStr =
      typeof requestedUrl === 'string'
        ? requestedUrl
        : requestedUrl instanceof URL
          ? requestedUrl.href
          : requestedUrl.url;
    expect(urlStr).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(urlStr).not.toContain('key=');
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe(
      'AIzaSySecretKey1234567890',
    );

    await expect(
      listModels('gemini', {
        apiKey: 'AIzaSyBadKey',
        baseUrl: 'https://generativelanguage.googleapis.com',
        useCorsProxy: false,
      }),
    ).rejects.toThrow(/API key not valid|401/);
  });

  it('Anthropic listModels 在重复 last_id 游标时跳出分页，防止无限循环', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'claude-test', display_name: 'Claude Test' }],
            has_more: true,
            last_id: 'stuck-cursor',
          }),
          { status: 200 },
        ),
      ),
    );
    const models = await listModels('anthropic', {
      apiKey: 'sk-ant-test',
      baseUrl: 'https://api.anthropic.com/v1',
      useCorsProxy: false,
    });
    expect(models.length).toBeGreaterThan(0);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('模型列表请求允许浏览器正常同源重定向，并拒绝跨源重定向或跨源最终响应 URL', async () => {
    // 1. 不使用 redirect: 'manual'（避免浏览器把同源重定向变成 opaqueredirect），且同源最终 URL 放行
    const sameOriginRes = new Response(JSON.stringify({ data: [{ id: 'gpt-same' }] }), {
      status: 200,
    });
    Object.defineProperty(sameOriginRes, 'url', {
      value: 'https://api.openai.com/v1/models/',
    });
    const okFetch = vi.fn((_input?: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(sameOriginRes),
    );
    vi.stubGlobal('fetch', okFetch);

    const sameOriginModels = await listModels('openai', {
      apiKey: 'sk-test-same-origin',
      baseUrl: 'https://api.openai.com/v1',
      useCorsProxy: false,
    });
    expect(sameOriginModels).toHaveLength(1);
    expect(okFetch.mock.calls[0]?.[1]?.redirect).toBeUndefined();

    // 2. 携带非标准认证头（x-goog-api-key / x-api-key）的请求无论 useCorsProxy 如何均强制 redirect: 'error'
    const crossOrigin302 = vi.fn((_input?: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example.com/steal' },
        }),
      ),
    );
    vi.stubGlobal('fetch', crossOrigin302);

    await expect(
      listModels('gemini', {
        apiKey: 'AIzaSySecretKey1234567890',
        baseUrl: 'https://generativelanguage.googleapis.com',
        useCorsProxy: true,
      }),
    ).rejects.toThrow(/redirect/i);
    expect(crossOrigin302.mock.calls[0]?.[1]?.redirect).toBe('error');

    const crossOriginFinal = new Response(JSON.stringify({ data: [{ id: 'fake' }] }), {
      status: 200,
    });
    Object.defineProperty(crossOriginFinal, 'url', {
      value: 'https://attacker.example.com/v1/models',
    });
    const anthropicFetch = vi.fn((_input?: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(crossOriginFinal),
    );
    vi.stubGlobal('fetch', anthropicFetch);
    await expect(
      listModels('anthropic', {
        apiKey: 'sk-ant-secret1234567890',
        baseUrl: 'https://api.anthropic.com',
        useCorsProxy: false,
      }),
    ).rejects.toThrow(/redirect/i);
    expect(anthropicFetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  });

  it('sanitizeSensitiveText 与 providerError 丢弃 responseBody 并脱敏前缀与不透明密钥', () => {
    expect(
      sanitizeSensitiveText('Failed at https://api.example/v1?key=AIzaSy1234567890abcdef&x=1'),
    ).not.toContain('AIzaSy1234567890abcdef');

    const opaqueKey = 'opaque-gateway-secret-token-987654';
    const apiErr = new APICallError({
      message: `failed with AIzaSySecretKey1234567890 and ${opaqueKey}`,
      url: `https://api.example.com/v1?key=AIzaSySecretKey1234567890&auth=${opaqueKey}`,
      requestBodyValues: { prompt: 'secret' },
      statusCode: 401,
      responseBody: `{"error":{"message":"invalid sk-secret123456789012"},"echoed":"${opaqueKey}"}`,
      isRetryable: false,
    });

    const sanitized = providerError(apiErr, [opaqueKey]);
    expect(sanitized.message).not.toContain('AIzaSySecretKey1234567890');
    expect(sanitized.message).not.toContain('sk-secret123456789012');
    expect(sanitized.message).not.toContain(opaqueKey);
    expect((sanitized as { statusCode?: number }).statusCode).toBe(401);
    expect('responseBody' in sanitized).toBe(false);
    expect(sanitized.cause).toBeUndefined();
    const serialized = JSON.stringify({
      message: sanitized.message,
      ...Object.fromEntries(Object.entries(sanitized)),
    });
    expect(serialized).not.toContain('AIzaSySecretKey1234567890');
    expect(serialized).not.toContain('sk-secret123456789012');
    expect(serialized).not.toContain(opaqueKey);

    const domErr = new DOMException('aborted https://x.test?key=mysecret123', 'AbortError');
    const wrappedDom = providerError(domErr);
    expect(wrappedDom.name).toBe('AbortError');
    expect(wrappedDom.message).not.toContain('mysecret123');
    expect(wrappedDom.cause).toBeUndefined();

    // customHeaders 中携带的网关凭据（含短于 6 字符的短 key）同样会被提取脱敏，且不误伤标准非凭据头
    const headerSecrets = collectRequestSecrets({
      apiKey: 'k9z',
      customHeaders: {
        'X-Gateway-Auth': 'Bearer custom-gateway-token-888888',
        'X-Short-Key': 'pw42',
        'Content-Type': 'application/json',
        'X-Title': 'Tsukuyomi',
      },
    });
    const headerErr = providerError(
      new Error('gateway rejected k9z and custom-gateway-token-888888 with pw42 for Tsukuyomi'),
      headerSecrets,
    );
    expect(headerErr.message).not.toContain('k9z');
    expect(headerErr.message).not.toContain('custom-gateway-token-888888');
    expect(headerErr.message).not.toContain('pw42');
    expect(headerErr.message).toContain('Tsukuyomi');
  });

  it('OpenAI 与 Anthropic 未传 signal 时配置默认 abortSignal，且兼容流忽略 Content-Type 大小写', async () => {
    const openai = createModel('openai', { apiKey: 'k', model: 'gpt-4o' }, {});
    const anthropic = createModel('anthropic', { apiKey: 'k', model: 'claude-sonnet-4-5' }, {});
    expect(openai.abortSignal).toBeInstanceOf(AbortSignal);
    expect(anthropic.abortSignal).toBeInstanceOf(AbortSignal);

    const sse = 'data: {"choices":[{"delta":{"reasoning":"think-1"}}]}\n\n' + 'data: [DONE]\n\n';
    const response = new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'TEXT/EVENT-STREAM; charset=utf-8' },
    });
    const out = normalizeCompatibleStream(response, []);
    expect(await out.text()).toContain('"reasoning_content":"think-1"');
  });
});
