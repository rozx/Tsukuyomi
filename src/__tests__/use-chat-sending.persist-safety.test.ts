import './setup';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { useChatSessionsStore, type ChatSessionMessage } from 'src/stores/chat-sessions';
import { useChatSending } from 'src/composables/chat/useChatSending';
import {
  AssistantService,
  type AssistantResult,
  type AssistantServiceOptions,
} from 'src/services/ai/tasks';
import { createContextAnchor } from '../services/ai/context/measure';
import type { AIModel } from 'src/services/ai/types/ai-model';

const assistantChatMock = mock(
  (_model?: AIModel, _message?: string, _options?: AssistantServiceOptions) =>
    Promise.resolve({ text: 'ok', messageHistory: [] } as AssistantResult),
);

const makeAssistantModel = (): AIModel => ({
  id: 'assistant-model',
  name: 'Assistant Model',
  provider: 'openai',
  model: 'test-model',
  temperature: 0.7,
  maxInputTokens: 100000,
  maxOutputTokens: 200,
  apiKey: 'test-key',
  baseUrl: 'https://example.test',
  isDefault: {
    translation: { enabled: false, temperature: 0.7 },
    proofreading: { enabled: false, temperature: 0.7 },
    termsTranslation: { enabled: false, temperature: 0.7 },
    assistant: { enabled: true, temperature: 0.7 },
  },
  enabled: true,
  lastEdited: new Date('2026-01-01T00:00:00Z'),
});

const makeMessage = (
  id: string,
  role: ChatSessionMessage['role'],
  content: string,
): ChatSessionMessage => ({ id, role, content, timestamp: 1 });

const makeThinkingDisplay = () => ({
  setThinkingActive: mock(() => {}),
  setDisplayedThinkingImmediatelyIfEmpty: mock(() => {}),
  updateDisplayedThinkingProcess: mock(() => {}),
  markThinkingActive: mock(() => {}),
  thinkingExpanded: ref(new Map<string, boolean>()),
  requestScrollThinkingToBottom: mock(() => {}),
});

const makeSummarizer = (count = 0) => ({
  performUISummarization: mock(() => Promise.resolve({ success: true })),
  getMessagesSinceSummaryCount: mock(() => count),
});

const buildSending = (params: {
  messages: ChatSessionMessage[];
  input: string;
  summarizer?: ReturnType<typeof makeSummarizer>;
}) => {
  const messages = ref<ChatSessionMessage[]>([...params.messages]);
  const inputMessage = ref(params.input);
  const assistantModel = ref<AIModel | undefined>(makeAssistantModel());
  const summarizer = params.summarizer ?? makeSummarizer();
  const toast = { add: mock(() => {}) };
  const sending = useChatSending(
    messages,
    inputMessage,
    assistantModel,
    mock(() => {}),
    mock(() => {}),
    summarizer,
    makeThinkingDisplay(),
    { push: mock(() => {}) } as never,
    toast,
    ref([]),
    mock(() => {}),
    ref(null),
  );
  return { ...sending, messages, inputMessage, summarizer, toast };
};

describe('useChatSending - 持久化与会话安全', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    assistantChatMock.mockReset();
    assistantChatMock.mockResolvedValue({
      text: 'ok',
      messageHistory: [],
    } satisfies AssistantResult);
    spyOn(AssistantService, 'chat').mockImplementation(assistantChatMock as never);
  });

  afterEach(() => {
    mock.restore();
  });

  it('助手发送、完成、失败与停止时切换表情，旧会话结束不能改写新会话', async () => {
    useChatSessionsStore().createSession({ bookId: null, chapterId: null, paragraphId: null });
    const chat = buildSending({ messages: [], input: '你好' });
    expect(chat.assistantPose.value).toBe('awake');
    const request = chat.sendMessage();
    expect(chat.assistantPose.value).toBe('running');
    await request;
    expect(chat.assistantPose.value).toBe('success');

    spyOn(console, 'error').mockImplementation(() => {});
    for (const [message, pose] of [
      ['网络失败', 'failure'],
      ['Task aborted', 'stopped'],
    ] as const) {
      chat.inputMessage.value = '继续';
      assistantChatMock.mockRejectedValueOnce(new Error(message));
      await chat.sendMessage();
      expect(chat.assistantPose.value).toBe(pose);
    }

    chat.inputMessage.value = '旧会话';
    const old = chat.sendMessage();
    chat.resetActiveSendState();
    await old;
    expect(chat.assistantPose.value).toBe('awake');
  });

  it('摘要后仍应持久化 kept API 消息历史，避免丢失最近一轮对话', async () => {
    const store = useChatSessionsStore();
    store.createSession({ bookId: 'book-1', chapterId: null, paragraphId: null });

    assistantChatMock.mockResolvedValueOnce({
      text: '重试后的回答',
      summary: '重置摘要',
      messageHistory: [
        { role: 'system', content: 'system\n\n## 之前的对话总结\n\n重置摘要' },
        { role: 'user', content: '当前问题' },
        { role: 'assistant', content: '重试后的回答' },
      ],
    } satisfies AssistantResult);

    const { sendMessage } = buildSending({
      messages: [makeMessage('1', 'user', '旧问题'), makeMessage('2', 'assistant', '旧回答')],
      input: '当前问题',
    });

    await sendMessage();

    const session = store.currentSession;
    expect(session?.summary).toBe('重置摘要');
    expect(session?.apiMessageHistory).toEqual([
      { role: 'user', content: '当前问题' },
      { role: 'assistant', content: '重试后的回答' },
    ]);
  });

  it('响应期间切换会话时，结果应写回发起时的会话而不是当前会话', async () => {
    const store = useChatSessionsStore();
    const sessionAId = store.createSession({
      bookId: 'book-a',
      chapterId: null,
      paragraphId: null,
    });
    const sessionBId = store.createSession({
      bookId: 'book-b',
      chapterId: null,
      paragraphId: null,
    });
    store.switchToSession(sessionAId);

    assistantChatMock.mockImplementationOnce(() => {
      // 模拟响应期间用户切到会话 B
      store.switchToSession(sessionBId);
      return Promise.resolve({
        text: 'A 的回答',
        summary: 'A 的摘要',
        contextAnchor: createContextAnchor(
          { systemPrompt: '系统', tools: [], history: [], modelKey: 'a' },
          123,
        ),
        messageHistory: [
          { role: 'user', content: 'A 的问题' },
          { role: 'assistant', content: 'A 的回答' },
        ],
      } satisfies AssistantResult);
    });

    const { sendMessage } = buildSending({
      messages: [
        makeMessage('1', 'user', '之前的问题'),
        makeMessage('2', 'assistant', '之前的回答'),
      ],
      input: 'A 的问题',
    });

    await sendMessage();

    const sessionA = store.sessions.find((s) => s.id === sessionAId);
    const sessionB = store.sessions.find((s) => s.id === sessionBId);
    expect(sessionB?.summary).toBeUndefined();
    expect(sessionB?.apiMessageHistory).toBeUndefined();
    expect(sessionB?.contextAnchor).toBeUndefined();
    expect(sessionA?.summary).toBe('A 的摘要');
    expect(sessionA?.contextAnchor?.inputTokens).toBe(123);
    expect(sessionA?.apiMessageHistory).toEqual([
      { role: 'user', content: 'A 的问题' },
      { role: 'assistant', content: 'A 的回答' },
    ]);
    // 切换后不应把 A 的消息数组覆盖进 B
    expect(sessionB?.messages.length).toBe(0);
  });

  it('工具调用导致的膨胀计数不应触发"会话消息数已达上限"的硬中止', async () => {
    const store = useChatSessionsStore();
    store.createSession({ bookId: 'book-1', chapterId: null, paragraphId: null });

    // 上下文计数（含工具调用/结果）远超 200，但可见消息只有 4 条
    const summarizer = makeSummarizer(250);
    const { sendMessage } = buildSending({
      messages: [
        makeMessage('1', 'user', '问题一'),
        makeMessage('2', 'assistant', '回答一'),
        makeMessage('3', 'user', '问题二'),
        makeMessage('4', 'assistant', '回答二'),
      ],
      input: '继续',
      summarizer,
    });

    await sendMessage();

    // 摘要可以触发，但不应硬中止发送
    expect(assistantChatMock).toHaveBeenCalled();
  });

  it('同一 tick 内重复调用 sendMessage 不应重复发送', async () => {
    const store = useChatSessionsStore();
    store.createSession({ bookId: 'book-1', chapterId: null, paragraphId: null });

    const { sendMessage, messages } = buildSending({
      messages: [makeMessage('1', 'user', '旧问题')],
      input: '新问题',
    });

    const p1 = sendMessage();
    const p2 = sendMessage();
    await Promise.all([p1, p2]);

    expect(assistantChatMock).toHaveBeenCalledTimes(1);
    expect(messages.value.filter((m) => m.content === '新问题').length).toBe(1);
  });

  it('流式 chunk 丢失时应把最终回复文本兜底写入助手消息', async () => {
    const store = useChatSessionsStore();
    store.createSession({ bookId: 'book-1', chapterId: null, paragraphId: null });

    // chat 直接返回文本，但从不调用 onChunk（模拟摘要失败后 chunk 被抑制的场景）
    assistantChatMock.mockResolvedValueOnce({
      text: '最终回复文本',
      messageHistory: [],
    } satisfies AssistantResult);

    const { sendMessage, messages } = buildSending({ messages: [], input: '你好' });

    await sendMessage();

    const lastAssistant = [...messages.value].reverse().find((m) => m.role === 'assistant');
    expect(lastAssistant?.content).toBe('最终回复文本');
  });

  it('同一毫秒内创建的消息 ID 不应冲突', async () => {
    const store = useChatSessionsStore();
    store.createSession({ bookId: 'book-1', chapterId: null, paragraphId: null });

    const dateNowSpy = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    const { sendMessage, messages, inputMessage } = buildSending({ messages: [], input: '第一条' });
    await sendMessage();
    inputMessage.value = '第二条';
    await sendMessage();

    dateNowSpy.mockRestore();

    const ids = messages.value.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('大于 512000 字符的 API 历史仍保存，失败时通知并保留原上下文', async () => {
    const store = useChatSessionsStore();
    store.createSession({ bookId: null, chapterId: null, paragraphId: null });
    assistantChatMock.mockResolvedValueOnce({
      text: '完成',
      summary: '新摘要',
      messageHistory: [{ role: 'user', content: 'x'.repeat(520000) }],
    });
    const send = buildSending({ messages: [], input: '继续' });
    await send.sendMessage();
    expect(store.currentSession?.apiMessageHistory?.[0]?.content?.length).toBe(520000);
    const previous = JSON.stringify(store.currentSession?.apiMessageHistory);
    spyOn(store, 'saveChatResult').mockImplementation(() => {
      throw new Error('保存会话上下文失败');
    });
    send.inputMessage.value = '再继续';
    assistantChatMock.mockResolvedValueOnce({
      text: '回复',
      summary: '不可写入',
      messageHistory: [{ role: 'user', content: '新历史' }],
    });
    await send.sendMessage();
    expect(JSON.stringify(store.currentSession?.apiMessageHistory)).toBe(previous);
    expect(store.currentSession?.summary).toBe('新摘要');
    expect(send.toast.add).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'error', detail: '保存会话上下文失败' }),
    );
  });

  it('响应期间切换会话后，旧请求的 action、摘要与流式 chunk 都不应污染新会话或反向覆盖旧会话', async () => {
    const store = useChatSessionsStore();
    const sessionAId = store.createSession({
      bookId: 'book-a',
      chapterId: null,
      paragraphId: null,
    });
    store.updateSessionMessages(sessionAId, [makeMessage('a0', 'user', 'A 原问题')]);

    const sessionBId = store.createSession({
      bookId: 'book-b',
      chapterId: null,
      paragraphId: null,
    });
    store.updateSessionMessages(sessionBId, [makeMessage('b0', 'user', 'B 原问题')]);
    store.switchToSession(sessionAId);

    const messages = ref<ChatSessionMessage[]>([makeMessage('a0', 'user', 'A 原问题')]);
    const inputMessage = ref('A 的新问题');
    const assistantModel = ref<AIModel | undefined>(makeAssistantModel());
    const currentMessageActions = ref<Array<Record<string, unknown>>>([]);
    const currentTaskId = ref<string | null>(null);
    const routerPush = mock(() => Promise.resolve());

    assistantChatMock.mockImplementationOnce((_model, _msg, options) => {
      // 模拟切到会话 B，并把视图 messages.value 替换成 B 的消息
      store.switchToSession(sessionBId);
      messages.value = [makeMessage('b0', 'user', 'B 原问题')];

      // 随后旧请求仍陆续回调：onTaskCreated / onAction / onSummarizingStart / onSummarizingEnd / onChunk
      options?.onTaskCreated?.('stale-task-a');
      options?.onAction?.({
        type: 'read',
        entity: 'book',
        name: '读取书籍 A',
        data: { name: '读取书籍 A' },
      } as never);
      options?.onSummarizingStart?.();
      options?.onSummarizingEnd?.();
      options?.onChunk?.({ text: 'A 的串话内容', done: false });
      options?.onThinkingChunk?.('A 的串话思考');

      return Promise.resolve({
        text: 'A 的最终回答',
        messageHistory: [
          { role: 'user', content: 'A 的新问题' },
          { role: 'assistant', content: 'A 的最终回答' },
        ],
      } satisfies AssistantResult);
    });

    const { sendMessage } = useChatSending(
      messages,
      inputMessage,
      assistantModel,
      mock(() => {}),
      mock(() => {}),
      makeSummarizer(),
      makeThinkingDisplay(),
      { push: routerPush } as never,
      { add: mock(() => {}) },
      currentMessageActions as never,
      mock(() => {}),
      currentTaskId,
    );

    await sendMessage();

    // B 的 UI 消息与 store 消息都完全不受污染
    expect(messages.value.map((m) => m.content)).toEqual(['B 原问题']);
    const sessionB = store.sessions.find((s) => s.id === sessionBId);
    expect(sessionB?.messages.map((m) => m.content)).toEqual(['B 原问题']);
    expect(currentMessageActions.value.length).toBe(0);
    expect(currentTaskId.value).toBeNull();

    // A 的消息也不能被 B 的 messages.value 反向覆盖
    const sessionA = store.sessions.find((s) => s.id === sessionAId);
    expect(sessionA?.messages.map((m) => m.content)).not.toContain('B 原问题');
  });

  it('sendMessage 发起前应先触发 ensureSessionReady 对齐会话，再写入消息并调用助手服务', async () => {
    const store = useChatSessionsStore();
    const sessionAId = store.createSession({
      bookId: 'book-a',
      chapterId: null,
      paragraphId: null,
    });
    const sessionBId = store.createSession({
      bookId: 'book-b',
      chapterId: null,
      paragraphId: null,
    });
    store.switchToSession(sessionAId);

    const messages = ref<ChatSessionMessage[]>([makeMessage('a1', 'user', 'A 消息')]);
    const inputMessage = ref('发给 B 的问题');
    const assistantModel = ref<AIModel | undefined>(makeAssistantModel());

    const ensureSessionReady = mock(() => {
      store.switchToSession(sessionBId);
      messages.value = [];
    });

    const { sendMessage } = useChatSending(
      messages,
      inputMessage,
      assistantModel,
      mock(() => {}),
      mock(() => {}),
      makeSummarizer(),
      makeThinkingDisplay(),
      { push: mock(() => {}) } as never,
      { add: mock(() => {}) },
      ref([]),
      mock(() => {}),
      ref(null),
      ensureSessionReady,
    );

    await sendMessage();

    expect(ensureSessionReady).toHaveBeenCalledTimes(1);
    expect(assistantChatMock).toHaveBeenCalledWith(
      assistantModel.value,
      '发给 B 的问题',
      expect.objectContaining({ sessionId: sessionBId }),
    );
    expect(store.sessions.find((s) => s.id === sessionAId)?.messages.length).toBe(0);
    expect(store.sessions.find((s) => s.id === sessionBId)?.messages.map((m) => m.content)).toEqual(
      ['发给 B 的问题', 'ok'],
    );
  });
});
