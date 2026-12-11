import './setup';
import { afterEach, beforeEach, describe, expect, it, spyOn, mock } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { useChatSessionsStore } from 'src/stores/chat-sessions';

describe('chatSessions store - 持久化安全性', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    mock.restore();
  });

  it('保存会话时不应原地重排响应式 sessions 数组', () => {
    const store = useChatSessionsStore();
    const idA = store.createSession({ bookId: 'a', chapterId: null, paragraphId: null });
    const idB = store.createSession({ bookId: 'b', chapterId: null, paragraphId: null });

    // 让 A 的 updatedAt 明确早于 B 的下一次更新
    const sessionA = store.sessions.find((s) => s.id === idA);
    if (sessionA) sessionA.updatedAt = 1;

    // 更新 B 触发保存；保存时的排序只应作用于副本，不应原地重排 store.sessions
    store.updateSessionMessages(idB, [
      { id: 'm1', role: 'user', content: '你好', timestamp: Date.now() },
    ]);
    expect(store.sessions.map((s) => s.id)).toEqual([idA, idB]);
  });

  it('localStorage 配额超限时保留原存储，不删除会话或截断历史后重试', () => {
    const store = useChatSessionsStore();
    const idA = store.createSession({ bookId: 'a', chapterId: null, paragraphId: null });
    const previous = localStorage.getItem('tsukuyomi-chat-sessions');

    const storage = globalThis.localStorage;
    const originalSetItem = storage.setItem.bind(storage);
    let failedOnce = false;
    const setItemSpy = spyOn(storage, 'setItem').mockImplementation(
      (key: string, value: string) => {
        if (key === 'tsukuyomi-chat-sessions' && !failedOnce) {
          failedOnce = true;
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
        originalSetItem(key, value);
      },
    );

    store.updateSessionMessages(idA, [
      { id: 'm1', role: 'user', content: '触发保存', timestamp: Date.now() },
    ]);

    setItemSpy.mockRestore();

    const stored = localStorage.getItem('tsukuyomi-chat-sessions');
    expect(stored).not.toBeNull();
    expect(stored).toBe(previous);
  });
  it('updateCurrentSessionContext 不应改写当前会话所属的书籍', () => {
    const store = useChatSessionsStore();
    const idA = store.createSession({ bookId: 'a', chapterId: 'ch-a', paragraphId: null });

    store.updateCurrentSessionContext({ bookId: 'b', chapterId: 'ch-b', paragraphId: null });

    const sessionA = store.sessions.find((s) => s.id === idA);
    expect(sessionA?.context).toEqual({ bookId: 'a', chapterId: 'ch-a', paragraphId: null });
  });

  it('updateCurrentSessionContext 在书籍一致时刷新章节与段落', () => {
    const store = useChatSessionsStore();
    const idA = store.createSession({ bookId: 'a', chapterId: null, paragraphId: null });

    store.updateCurrentSessionContext({ bookId: 'a', chapterId: 'ch-1', paragraphId: 'p-1' });

    const sessionA = store.sessions.find((s) => s.id === idA);
    expect(sessionA?.context).toEqual({ bookId: 'a', chapterId: 'ch-1', paragraphId: 'p-1' });
  });

  it('超过 50 个会话时，浏览产生的空会话不应挤掉有聊天记录的历史会话', () => {
    const store = useChatSessionsStore();
    const realId = store.createSession({ bookId: 'book-real', chapterId: null, paragraphId: null });
    store.updateSessionMessages(realId, [
      { id: 'm1', role: 'user', content: '很早以前的真实对话', timestamp: 100 },
    ]);
    const realSession = store.sessions.find((s) => s.id === realId)!;
    realSession.updatedAt = 100;

    // 模拟浏览 55 本书产生 55 个较新的空会话
    for (let i = 0; i < 55; i++) {
      const emptyId = store.createSession({
        bookId: `book-empty-${i}`,
        chapterId: null,
        paragraphId: null,
      });
      const emptySession = store.sessions.find((s) => s.id === emptyId)!;
      emptySession.updatedAt = 1000 + i;
    }

    const stored = JSON.parse(localStorage.getItem('tsukuyomi-chat-sessions')!) as Array<{
      id: string;
    }>;
    expect(stored.some((s) => s.id === realId)).toBe(true);
  });

  it('updateSessionMessages 应保存消息副本，后续修改外部数组不应污染已保存会话', () => {
    const store = useChatSessionsStore();
    const idA = store.createSession({ bookId: 'a', chapterId: null, paragraphId: null });

    const externalMessages = [
      { id: 'm1', role: 'user' as const, content: 'A 的消息', timestamp: 1 },
    ];
    store.updateSessionMessages(idA, externalMessages);

    externalMessages.push({ id: 'm2', role: 'user', content: '后续篡改', timestamp: 2 });
    externalMessages[0]!.content = '被改坏的标题';

    const sessionA = store.sessions.find((s) => s.id === idA);
    expect(sessionA?.messages).toEqual([
      { id: 'm1', role: 'user', content: 'A 的消息', timestamp: 1 },
    ]);
  });

  it('updateCurrentSessionContext 不应推高空会话的 updatedAt，且上下文未变化时不重复落盘', () => {
    const store = useChatSessionsStore();
    const idA = store.createSession({ bookId: 'a', chapterId: null, paragraphId: null });
    const sessionA = store.sessions.find((s) => s.id === idA)!;
    sessionA.updatedAt = 500;

    store.updateCurrentSessionContext({ bookId: 'a', chapterId: 'ch-1', paragraphId: null });
    expect(sessionA.updatedAt).toBe(500);

    const setItemSpy = spyOn(globalThis.localStorage, 'setItem');
    store.updateCurrentSessionContext({ bookId: 'a', chapterId: 'ch-1', paragraphId: null });
    expect(setItemSpy).not.toHaveBeenCalled();
  });
});
