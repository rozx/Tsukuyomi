import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, h, nextTick } from 'vue';
import type { App, Slots } from 'vue';
import { createPinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import messages from '../i18n';
import BatchEmbeddingsTestQueryDialog from '../components/dialogs/BatchEmbeddingsTestQueryDialog.vue';
import { MemoryService } from '../services/memory-service';
import type { Memory } from '../models/memory';

const { toastAdd } = vi.hoisted(() => ({ toastAdd: vi.fn() }));

vi.mock('src/components/layout/AdaptiveDialog.vue', () => ({
  default: {
    props: ['visible', 'header'],
    setup:
      (props: { visible: boolean }, { slots }: { slots: Slots }) =>
      () =>
        props.visible ? h('section', [slots.default?.()]) : null,
  },
}));
// 记忆详情弹窗换成两个按钮：按给定的内容保存、删除当前这条记忆
vi.mock('src/components/novel/MemoryDetailDialog.vue', () => ({
  default: {
    props: ['visible', 'memory', 'bookId'],
    emits: ['save', 'delete'],
    setup:
      (
        props: { visible: boolean; memory: Memory | null },
        { emit }: { emit: (event: string, ...args: unknown[]) => void },
      ) =>
      () =>
        props.visible && props.memory
          ? h('div', { 'data-test': 'memory-detail' }, [
              h('span', { 'data-test': 'detail-summary' }, props.memory.summary),
              h(
                'button',
                {
                  'data-test': 'save',
                  onClick: () =>
                    emit('save', props.memory!.id, pendingEdit.summary, pendingEdit.content),
                },
                'save',
              ),
              h(
                'button',
                { 'data-test': 'delete', onClick: () => emit('delete', props.memory) },
                'x',
              ),
            ])
          : null,
  },
}));
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: toastAdd }),
}));

const pendingEdit = { summary: '', content: '' };
const memory: Memory = {
  id: 'mem-1',
  bookId: 'book',
  summary: '旧摘要',
  content: '旧内容',
  createdAt: 1,
  lastAccessedAt: 1,
};

let app: App | undefined;
beforeEach(() => {
  toastAdd.mockClear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  app?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const click = (selector: string) => document.querySelector<HTMLElement>(selector)!.click();
const flush = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
    await nextTick();
  }
};

/** 打开弹窗、查询记忆并点开唯一的一条结果 */
async function openMemoryResult() {
  vi.spyOn(MemoryService, 'searchMemoriesWithScores').mockResolvedValue([
    { memory, breakdown: { total: 0.9 } } as never,
  ]);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { render: () => null } }],
  });
  await router.push('/');
  app = createApp({
    setup: () => () => h(BatchEmbeddingsTestQueryDialog, { visible: true, bookId: 'book' }),
  });
  app
    .use(createPinia())
    .use(createI18n({ legacy: false, locale: 'en-US', messages }))
    .use(PrimeVue)
    .use(ConfirmationService)
    .use(ToastService)
    .use(router)
    .mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  const input = document.querySelector<HTMLInputElement>('input')!;
  input.value = '查询';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await nextTick();
  [...document.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === 'Query memories')!
    .click();
  await vi.waitFor(() => expect(document.querySelector('.result-row')).not.toBeNull());
  click('.result-row');
  await vi.waitFor(() =>
    expect(document.querySelector('[data-test="memory-detail"]')).not.toBeNull(),
  );
}

describe('向量查询弹窗里改记忆：经由基底，与记忆面板、Agent 工具同一套规则', () => {
  it('保存时去掉首尾空白再写入，结果列表与详情跟着更新', async () => {
    vi.spyOn(MemoryService, 'getMemory').mockResolvedValue(memory);
    const update = vi
      .spyOn(MemoryService, 'updateMemory')
      .mockImplementation((_bookId, id, content, summary) =>
        Promise.resolve({ ...memory, id, content, summary }),
      );
    await openMemoryResult();
    pendingEdit.summary = '  新摘要  ';
    pendingEdit.content = '\n新内容 ';
    click('[data-test="save"]');
    await flush();
    expect(update).toHaveBeenCalledWith('book', 'mem-1', '新内容', '新摘要');
    expect(document.querySelector('.result-title')?.textContent?.trim()).toBe('新摘要');
    expect(document.querySelector('[data-test="detail-summary"]')?.textContent).toBe('新摘要');
    expect(toastAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({ severity: 'success', summary: 'Saved' }),
    );
  });

  it('内容只有空白时不写入，并说明原因', async () => {
    vi.spyOn(MemoryService, 'getMemory').mockResolvedValue(memory);
    const update = vi.spyOn(MemoryService, 'updateMemory');
    await openMemoryResult();
    pendingEdit.summary = '新摘要';
    pendingEdit.content = '   ';
    click('[data-test="save"]');
    await flush();
    expect(update).not.toHaveBeenCalled();
    expect(toastAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({
        severity: 'error',
        summary: 'Could not save',
        detail: 'Memory content is required',
      }),
    );
    expect(document.querySelector('.result-title')?.textContent?.trim()).toBe('旧摘要');
  });

  it('要删的记忆已经不在时不再调用删除，并说明它已不存在', async () => {
    const get = vi.spyOn(MemoryService, 'getMemory').mockResolvedValue(memory);
    const remove = vi.spyOn(MemoryService, 'deleteMemory').mockResolvedValue();
    await openMemoryResult();
    get.mockResolvedValue(null);
    click('[data-test="delete"]');
    await flush();
    expect(remove).not.toHaveBeenCalled();
    expect(toastAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({
        severity: 'error',
        summary: 'Could not delete',
        detail: 'This memory no longer exists. It may have been deleted.',
      }),
    );
  });

  it('删除成功后从结果列表里拿掉并关闭详情', async () => {
    vi.spyOn(MemoryService, 'getMemory').mockResolvedValue(memory);
    const remove = vi.spyOn(MemoryService, 'deleteMemory').mockResolvedValue();
    await openMemoryResult();
    click('[data-test="delete"]');
    await flush();
    expect(remove).toHaveBeenCalledWith('book', 'mem-1');
    expect(document.querySelector('.result-row')).toBeNull();
    expect(document.querySelector('[data-test="memory-detail"]')).toBeNull();
    expect(toastAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({ severity: 'success', summary: 'Deleted' }),
    );
  });
});
