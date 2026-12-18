import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, nextTick, ref, type App } from 'vue';
import { useCatalogScrollMemory } from 'src/composables/book-details/useCatalogScrollMemory';

function createScrollContainer(initialScrollTop = 0): HTMLElement {
  const el = document.createElement('div');
  let scrollTop = initialScrollTop;
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  return el;
}

async function flushMicrotasksAndTimers() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

describe('useCatalogScrollMemory', () => {
  let activeApp: App | undefined;
  let savedPositions: Map<string, number>;
  let getSavedScrollTop: ReturnType<typeof vi.fn<(bookId: string) => number>>;
  let saveScrollTop: ReturnType<typeof vi.fn<(bookId: string, top: number) => void>>;

  beforeEach(() => {
    vi.useFakeTimers();
    savedPositions = new Map();
    getSavedScrollTop = vi.fn((id: string) => savedPositions.get(id) ?? 0);
    saveScrollTop = vi.fn((id: string, top: number) => {
      if (top > 0) savedPositions.set(id, Math.round(top));
      else savedPositions.delete(id);
    });
  });

  afterEach(() => {
    activeApp?.unmount();
    activeApp = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountHarness(options: {
    initialBookId?: string;
    initialReady?: boolean;
    initialMobileActive?: boolean;
  }) {
    const bookId = ref(options.initialBookId ?? 'book-a');
    const isReady = ref(options.initialReady ?? true);
    const isMobileOverviewCatalogActive = ref(options.initialMobileActive ?? false);
    let memory!: ReturnType<typeof useCatalogScrollMemory>;

    const app = createApp(
      defineComponent({
        setup() {
          memory = useCatalogScrollMemory({
            bookId,
            isReady,
            isMobileOverviewCatalogActive,
            getSavedScrollTop,
            saveScrollTop,
            debounceMs: 150,
          });
          return () => null;
        },
      }),
    );
    const root = document.createElement('div');
    document.body.appendChild(root);
    app.mount(root);
    activeApp = app;

    return { bookId, isReady, isMobileOverviewCatalogActive, memory };
  }

  it('在骨架屏/未就绪期间忽略滚动并等待就绪后恢复已保存位置', async () => {
    savedPositions.set('book-a', 640);
    const { isReady, memory } = mountHarness({ initialBookId: 'book-a', initialReady: false });
    const container = createScrollContainer(0);
    memory.setCatalogScrollElement(container);

    // 加载期间发生的 scroll（模拟骨架屏高度变小导致被钳位为 0）不得覆盖保存值
    container.scrollTop = 0;
    container.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(200);
    expect(saveScrollTop).not.toHaveBeenCalled();

    // 就绪后自动恢复到 640
    isReady.value = true;
    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);
    expect(container.scrollTop).toBe(640);
    expect(savedPositions.get('book-a')).toBe(640);
  });

  it('恢复赋值后同步/下一帧触发的 scroll 事件不得覆盖已保存位置', async () => {
    savedPositions.set('book-a', 520);
    const { memory } = mountHarness({ initialBookId: 'book-a', initialReady: true });
    const container = createScrollContainer(0);
    memory.setCatalogScrollElement(container);

    await flushMicrotasksAndTimers();
    container.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(200);
    expect(saveScrollTop).not.toHaveBeenCalled();
    expect(savedPositions.get('book-a')).toBe(520);
  });

  it('防抖保存滚动位置，并在切书前立即 flush 上一本书的位置', async () => {
    savedPositions.set('book-b', 900);
    const { bookId, memory } = mountHarness({ initialBookId: 'book-a', initialReady: true });
    const container = createScrollContainer(0);
    memory.setCatalogScrollElement(container);

    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);

    // 用户滚动到 310，防抖尚未完成
    container.scrollTop = 310;
    container.dispatchEvent(new Event('scroll'));
    expect(saveScrollTop).not.toHaveBeenCalled();

    // 立即切换到 book-b
    bookId.value = 'book-b';
    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);

    expect(saveScrollTop).toHaveBeenCalledWith('book-a', 310);
    expect(savedPositions.get('book-a')).toBe(310);
    expect(container.scrollTop).toBe(900);
  });

  it('防抖期间卸载组件或替换容器时立即 flush 缓存的滚动位置', async () => {
    const { memory } = mountHarness({ initialBookId: 'book-a', initialReady: true });
    const oldEl = createScrollContainer(0);
    memory.setCatalogScrollElement(oldEl);
    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);

    oldEl.scrollTop = 480;
    oldEl.dispatchEvent(new Event('scroll'));
    // 模拟浏览器在拆卸元素时把 scrollTop 清零
    oldEl.scrollTop = 0;

    // 模拟桌面/平板断点切换：旧容器卸载，新容器挂载
    const newEl = createScrollContainer(0);
    memory.setCatalogScrollElement(newEl);
    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);

    expect(saveScrollTop).toHaveBeenCalledWith('book-a', 480);
    expect(newEl.scrollTop).toBe(480);

    // 再次滚动后直接卸载
    newEl.scrollTop = 760;
    newEl.dispatchEvent(new Event('scroll'));
    newEl.scrollTop = 0;
    activeApp?.unmount();
    activeApp = undefined;

    expect(saveScrollTop).toHaveBeenCalledWith('book-a', 760);
  });

  it('resetScrollPosition 取消待保存定时器，持久化 0 并立刻滚回顶部', async () => {
    savedPositions.set('book-a', 800);
    const { memory } = mountHarness({ initialBookId: 'book-a', initialReady: true });
    const container = createScrollContainer(0);
    memory.setCatalogScrollElement(container);
    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);

    container.scrollTop = 800;
    container.dispatchEvent(new Event('scroll'));
    memory.resetScrollPosition();
    await vi.advanceTimersByTimeAsync(250);

    expect(container.scrollTop).toBe(0);
    expect(savedPositions.get('book-a')).toBeUndefined();
    expect(saveScrollTop).toHaveBeenLastCalledWith('book-a', 0);
  });

  it('手机端概览章节页签使用 window 滚动并在离开时忽略阅读器/其他页签滚动', async () => {
    savedPositions.set('book-a', 430);
    let currentY = 0;
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => currentY,
    });
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation((arg1?: unknown) => {
      if (typeof arg1 === 'object' && arg1 !== null && 'top' in arg1) {
        currentY = Number((arg1 as ScrollToOptions).top ?? 0);
      }
    });

    const { isMobileOverviewCatalogActive, memory } = mountHarness({
      initialBookId: 'book-a',
      initialReady: true,
      initialMobileActive: true,
    });

    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 430, behavior: 'instant' });
    expect(currentY).toBe(430);

    // 用户在概览章节页签滚动到 610
    currentY = 610;
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(160);
    expect(saveScrollTop).toHaveBeenCalledWith('book-a', 610);

    // 切到术语页签或进入阅读器后滚动不应污染目录记忆
    isMobileOverviewCatalogActive.value = false;
    await flushMicrotasksAndTimers();
    currentY = 120;
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(200);
    expect(savedPositions.get('book-a')).toBe(610);

    // 切回章节页签时恢复 610
    isMobileOverviewCatalogActive.value = true;
    await flushMicrotasksAndTimers();
    await vi.advanceTimersByTimeAsync(20);
    expect(currentY).toBe(610);

    // 排序重置时把 window 滚回顶部
    memory.resetScrollPosition();
    expect(currentY).toBe(0);
    expect(savedPositions.get('book-a')).toBeUndefined();
  });

  it('真实容器高度尚未撑开时延迟重试恢复，避免被浏览器钳位为 0', async () => {
    savedPositions.set('book-a', 900);
    const el = document.createElement('div');
    let scrollTop = 0;
    let scrollHeight = 484;
    const clientHeight = 484;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        const max = Math.max(0, scrollHeight - clientHeight);
        scrollTop = Math.min(value, max);
      },
    });

    const { isReady, memory } = mountHarness({ initialBookId: 'book-a', initialReady: false });
    memory.setCatalogScrollElement(el);

    isReady.value = true;
    await flushMicrotasksAndTimers();
    // 模拟真实浏览器中骨架屏替换或卷展开晚一拍完成
    scrollHeight = 2400;
    await vi.advanceTimersByTimeAsync(50);

    expect(scrollTop).toBe(900);
    expect(savedPositions.get('book-a')).toBe(900);
  });
});
