import '../setup';
import { afterEach, beforeEach, describe } from 'bun:test';
import { expect, it, vi } from 'vitest';
import { AiSdkAIService } from '../../services/ai/providers/ai-sdk/service';
import type { AIProvider } from '../../services/ai/types/ai-model';
import { AIEmptyResponseError } from '../../services/ai/core/errors';
import { TOOL_CALL_PLACEHOLDER } from '../../services/ai/tasks/utils/stream-handler';
import type { TextGenerationChunk } from '../../services/ai/types/ai-service';
import {
  anthropicStream,
  config,
  geminiStream,
  openAIStream,
  stubTransport,
  tools,
} from './fixtures';

interface Call {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface ProviderFixture {
  provider: AIProvider;
  service: AiSdkAIService;
  text: (parts: string[]) => Response;
  reasoned: (thought: string, text: string) => Response;
  calls: (calls: Call[]) => Response;
  modelList: () => Response;
  owner: string;
  instructions: (body: Record<string, unknown>) => string[];
}

/** 各厂商把同一语义（正文、思考、工具调用、模型列表、指令）翻译成自己的线上格式。 */
const providers: ProviderFixture[] = [
  {
    provider: 'openai',
    service: new AiSdkAIService('openai'),
    text: (parts: string[]) => openAIStream(parts.map((content) => ({ content }))),
    reasoned: (thought: string, text: string) =>
      openAIStream([{ reasoning_content: thought }, { content: text }]),
    calls: (calls: Call[]) =>
      openAIStream([
        {
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
      ]),
    modelList: () =>
      Response.json({
        object: 'list',
        data: [{ id: 'test-model', owned_by: 'Fixture' }],
        has_more: false,
      }),
    owner: 'Fixture',
    instructions: (body: Record<string, unknown>) =>
      (body.messages as { role: string; content: string }[])
        .filter((message) => message.role === 'system')
        .map((message) => message.content),
  },
  {
    provider: 'gemini',
    service: new AiSdkAIService('gemini'),
    text: (parts: string[]) => geminiStream(parts.map((text) => ({ text }))),
    reasoned: (thought: string, text: string) =>
      geminiStream([{ text: thought, thought: true }, { text }]),
    calls: (calls: Call[]) =>
      geminiStream(calls.map((call) => ({ functionCall: { name: call.name, args: call.args } }))),
    modelList: () =>
      Response.json({
        models: [
          {
            name: 'models/test-model',
            displayName: 'Test Model',
            supportedGenerationMethods: ['generateContent'],
          },
          { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
        ],
      }),
    owner: 'Google',
    instructions: (body: Record<string, unknown>) =>
      (body.systemInstruction as { parts: { text: string }[] }).parts.map((part) => part.text),
  },
  {
    provider: 'anthropic',
    service: new AiSdkAIService('anthropic'),
    text: (parts: string[]) => anthropicStream(parts.map((text) => ({ text }))),
    reasoned: (thought: string, text: string) => anthropicStream([{ thinking: thought }, { text }]),
    calls: (calls: Call[]) =>
      anthropicStream(
        calls.map((call) => ({ toolUse: { id: call.id, name: call.name, input: call.args } })),
      ),
    modelList: () =>
      Response.json({
        data: [
          {
            type: 'model',
            id: 'test-model',
            display_name: 'Test Model',
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
        has_more: false,
        first_id: 'test-model',
        last_id: 'test-model',
      }),
    owner: 'Anthropic',
    instructions: (body: Record<string, unknown>) =>
      (body.system as { text: string }[]).map((block) => block.text),
  },
];

describe.each(providers)('$provider 契约', (fixture) => {
  const { provider, service } = fixture;
  let transport: ReturnType<typeof stubTransport>;
  beforeEach(() => {
    transport = stubTransport();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('通过真实 SDK 消费 SSE，并恰好发出一次完成通知', async () => {
    transport.responses.push(fixture.text(['你', '好']));
    const chunks: TextGenerationChunk[] = [];
    const result = await service.generateText(config, { prompt: '问候' }, (chunk) => {
      chunks.push(chunk);
    });
    expect(result.text).toBe('你好');
    expect(chunks.filter((chunk) => !chunk.done).map((chunk) => chunk.text)).toEqual(['你', '好']);
    expect(chunks.filter((chunk) => chunk.done)).toHaveLength(1);
    expect(transport.requests).toHaveLength(1);
  });

  it('思考与正文分离，最终正文去除首尾空白', async () => {
    transport.responses.push(fixture.reasoned('先思考', '  回答  '));
    const chunks: TextGenerationChunk[] = [];
    const result = await service.generateText(config, { prompt: '问题' }, (chunk) => {
      chunks.push(chunk);
    });
    expect(result).toMatchObject({ text: '回答', reasoningContent: '先思考' });
    expect(chunks.filter((chunk) => !chunk.done && chunk.reasoningContent)).toEqual([
      expect.objectContaining({ text: '', reasoningContent: '先思考' }),
    ]);
  });

  it('助手和翻译任务的非空 system 消息通过独立指令入口传给厂商', async () => {
    transport.responses.push(fixture.text(['你好']));
    const result = await service.generateText(config, {
      messages: [
        { role: 'system', content: '用简体中文回答。不要修改任何数据。' },
        { role: 'user', content: '问候' },
      ],
    });
    expect(result.text).toBe('你好');
    expect(fixture.instructions(transport.requests[0]!.body)).toEqual([
      '用简体中文回答。不要修改任何数据。',
    ]);
  });

  it('提取指令时保留全部 system 消息的顺序', async () => {
    transport.responses.push(fixture.text(['你好']));
    await service.generateText(config, {
      messages: [
        { role: 'system', content: '第一条规则' },
        { role: 'system', content: '第二条规则' },
        { role: 'user', content: '问候' },
      ],
    });
    expect(fixture.instructions(transport.requests[0]!.body)).toEqual(['第一条规则', '第二条规则']);
  });

  it('只有工具调用也成功，多个调用保持顺序并具有不同 ID', async () => {
    transport.responses.push(
      fixture.calls([
        { id: 'call-a', name: 'read_book', args: { id: 'a' } },
        { id: 'call-b', name: 'read_book', args: { id: 'b' } },
      ]),
    );
    const result = await service.generateText(config, { prompt: '读取两本书', tools });
    expect(result.text).toBe('');
    expect(result.toolCalls?.map((call) => call.function.arguments)).toEqual([
      '{"id":"a"}',
      '{"id":"b"}',
    ]);
    expect(new Set(result.toolCalls?.map((call) => call.id)).size).toBe(2);
    expect(result.toolCalls?.every((call) => call.id.length > 0)).toBe(true);
  });

  it('空响应抛出专用错误', async () => {
    transport.responses.push(fixture.text([]));
    await expect(service.generateText(config, { prompt: '问题' })).rejects.toBeInstanceOf(
      AIEmptyResponseError,
    );
  });

  it('模型列表保留名称与 owner，排除 Gemini 非生成模型', async () => {
    transport.responses.push(fixture.modelList());
    const result = await service.getAvailableModels({
      ...config,
      customHeaders: { 'X-Fixture': 'models' },
    });
    expect(result).toMatchObject({
      success: true,
      models: [{ id: 'test-model', name: 'test-model', ownedBy: fixture.owner }],
    });
    expect(result.models).toHaveLength(1);
    expect(transport.requests[0]?.headers.get('x-fixture')).toBe('models');
  });

  it('模型列表请求把取消信号传给 fetch，取消后不返回结果', async () => {
    const controller = new AbortController();
    transport.fetch.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const pending = service.getAvailableModels({ ...config, signal: controller.signal });
    await vi.waitFor(() => expect(transport.fetch).toHaveBeenCalled());
    expect(transport.fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    const result = await pending;
    expect(result.models ?? []).toEqual([]);
  });

  it('模型列表失败时所有提供商均返回失败与错误说明', async () => {
    transport.responses.push(
      Response.json({ error: { message: 'listing denied' } }, { status: 401 }),
    );
    const result = await service.getAvailableModels(config);
    expect(result.success).toBe(false);
    expect(result.message).toContain('listing denied');
  });

  it.each([
    { apiKey: '', model: config.model },
    { apiKey: config.apiKey, model: '' },
  ])('缺少凭据时在网络请求前拒绝：%j', async (invalid) => {
    await expect(service.generateText(invalid, { prompt: '问题' })).rejects.toThrow();
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it('空输入在网络请求前拒绝', async () => {
    await expect(service.generateText(config, {})).rejects.toThrow('提示词或消息列表不能为空');
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  if (provider === 'gemini') {
    it('模型前缀规范化且 Gemini 2 开启 thinking', async () => {
      transport.responses.push(geminiStream([{ text: '好' }]));
      await service.generateText(
        { ...config, model: 'models/gemini-2.5-flash' },
        { prompt: '问题' },
      );
      expect(transport.requests[0]?.url).toContain(
        '/models/gemini-2.5-flash:streamGenerateContent',
      );
      expect(transport.requests[0]?.body).toMatchObject({
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      });
    });
  }

  if (provider === 'openai') {
    it('原样拼接截断参数，为缺失 ID 补 ID，丢弃空工具名', async () => {
      transport.responses.push(
        openAIStream([
          { tool_calls: [{ index: 0, function: { name: 'read_book', arguments: '{"id":' } }] },
          {
            tool_calls: [
              { index: 0, function: { arguments: '"半截' } },
              { index: 1, function: { name: '', arguments: '{}' } },
            ],
          },
        ]),
      );
      const result = await service.generateText(config, { prompt: '读取', tools });
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls?.[0]).toMatchObject({
        id: expect.any(String),
        function: { name: 'read_book', arguments: '{"id":"半截' },
      });
      expect(result.toolCalls?.[0]?.id).not.toBe('');
    });

    it.each([
      { reasoning_content: '思考' },
      { reasoning: '思考' },
      { reasoning_details: [{ text: '思考' }] },
    ])('支持兼容服务的 reasoning 字段 %j', async (reasoning) => {
      transport.responses.push(openAIStream([reasoning, { content: '回答' }]));
      expect(await service.generateText(config, { prompt: '问题' })).toMatchObject({
        text: '回答',
        reasoningContent: '思考',
      });
    });

    it('think 内容跨 delta 时分离正文', async () => {
      transport.responses.push(
        openAIStream([{ content: '<think>思' }, { content: '考</think>回答' }]),
      );
      expect(await service.generateText(config, { prompt: '问题' })).toMatchObject({
        text: '回答',
        reasoningContent: '思考',
      });
    });

    it('think 标签本身跨 delta 时分离正文', async () => {
      transport.responses.push(
        openAIStream([{ content: '<thi' }, { content: 'nk>思考</th' }, { content: 'ink>回答' }]),
      );
      expect(await service.generateText(config, { prompt: '问题' })).toMatchObject({
        text: '回答',
        reasoningContent: '思考',
      });
    });

    it.each([null, '之前的思考'])(
      '工具历史补占位并回传 reasoning_content=%s',
      async (reasoning) => {
        transport.responses.push(openAIStream([{ content: '回答' }]));
        await service.generateText(
          { ...config, customHeaders: { 'X-Fixture': 'generation' } },
          {
            tools,
            messages: [
              { role: 'system', content: '' },
              { role: 'user', content: '问题' },
              { role: 'assistant', content: ' ' },
              {
                role: 'assistant',
                content: '',
                ...(reasoning ? { reasoning_content: reasoning } : {}),
                tool_calls: [
                  {
                    id: 'call-a',
                    type: 'function',
                    function: { name: 'read_book', arguments: '{"id":"a"}' },
                  },
                ],
              },
              { role: 'tool', content: '', tool_call_id: 'call-a', name: 'read_book' },
            ],
          },
        );
        expect(transport.requests[0]?.headers.get('x-fixture')).toBe('generation');
        expect(transport.requests[0]?.body).toMatchObject({
          tool_choice: 'auto',
          messages: [
            { role: 'user', content: '问题' },
            { role: 'assistant', content: TOOL_CALL_PLACEHOLDER, reasoning_content: reasoning },
            {
              role: 'tool',
              content: '（工具返回为空）',
              name: 'read_book',
              tool_call_id: 'call-a',
            },
          ],
        });
      },
    );

    it.each([
      [undefined, undefined],
      [0, undefined],
      [0.5, 1],
      [100000, 65536],
      [1234, 1234],
    ])('max_tokens %s → %s', async (limit, expected) => {
      transport.responses.push(openAIStream([{ content: '回答' }]));
      await service.generateText({ ...config, maxOutputTokens: limit }, { prompt: '问题' });
      expect(transport.requests[0]?.body.max_tokens).toBe(expected);
    });

    it.each([
      [undefined, 'https://api.openai.com/v1/chat/completions'],
      ['https://fixture.test/', 'https://fixture.test/v1/chat/completions'],
      ['https://fixture.test/custom///', 'https://fixture.test/custom/chat/completions'],
      ['/api/ai/fixture', 'http://localhost/api/ai/fixture/chat/completions'],
    ])('baseUrl %s → %s', async (baseUrl, expected) => {
      vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
      try {
        transport.responses.push(openAIStream([{ content: '回答' }]));
        const result = await service.generateText({ ...config, baseUrl }, { prompt: '问题' });
        expect(transport.requests[0]?.url).toBe(expected);
        expect(transport.requests[0]?.body.messages).toEqual([{ role: 'user', content: '问题' }]);
        expect(transport.proxy).toHaveBeenCalledWith(expected, false);
        expect(result.model).toBe('served-model');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  }
});
