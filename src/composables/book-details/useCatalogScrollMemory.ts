import { nextTick, onUnmounted, watch, type Ref } from 'vue';

export interface UseCatalogScrollMemoryOptions {
  bookId: Ref<string>;
  isReady: Ref<boolean>;
  isMobileOverviewCatalogActive: Ref<boolean>;
  getSavedScrollTop: (bookId: string) => number;
  saveScrollTop: (bookId: string, scrollTop: number) => void;
  debounceMs?: number;
}

const DEFAULT_DEBOUNCE_MS = 150;

/**
 * 管理书籍详情页目录滚动位置的防抖保存与安全恢复。
 * - 桌面 / 平板：跟踪 VolumesList / VolumesListTablet 暴露的独立滚动容器
 * - 手机概览章节页签：跟踪 window 滚动，并在进入阅读器或其他页签时暂停记录
 * - 在加载骨架屏期间或程序化赋值后的一帧内忽略 scroll 事件，防止误覆盖已保存位置
 * - 切书、容器切换、离开目录视图、页面卸载或关闭前立即 flush 缓存值，避免丢失或读取卸载中 DOM 的 0
 */
export function useCatalogScrollMemory(options: UseCatalogScrollMemoryOptions) {
  const {
    bookId,
    isReady,
    isMobileOverviewCatalogActive,
    getSavedScrollTop,
    saveScrollTop,
    debounceMs = DEFAULT_DEBOUNCE_MS,
  } = options;

  let currentElement: HTMLElement | null = null;
  let windowListening = false;
  let disposed = false;

  let pendingBookId: string | null = null;
  let pendingScrollTop: number | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  let pendingElementRestore = false;
  let isProgrammaticElementScroll = false;
  let elementRestoreToken = 0;
  let elementClearTimer: ReturnType<typeof setTimeout> | null = null;

  let pendingWindowRestore = false;
  let isProgrammaticWindowScroll = false;
  let windowRestoreToken = 0;
  let windowClearTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDebounceTimer = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const clearElementTimer = () => {
    if (elementClearTimer !== null) {
      clearTimeout(elementClearTimer);
      elementClearTimer = null;
    }
  };

  const clearWindowTimer = () => {
    if (windowClearTimer !== null) {
      clearTimeout(windowClearTimer);
      windowClearTimer = null;
    }
  };

  const flushPendingScroll = () => {
    clearDebounceTimer();
    if (pendingBookId !== null && pendingScrollTop !== null) {
      saveScrollTop(pendingBookId, pendingScrollTop);
    }
    pendingBookId = null;
    pendingScrollTop = null;
  };

  const scheduleSave = (targetBookId: string, scrollTop: number) => {
    if (!targetBookId) return;
    if (pendingBookId !== null && pendingBookId !== targetBookId) {
      flushPendingScroll();
    }
    pendingBookId = targetBookId;
    pendingScrollTop = scrollTop;
    clearDebounceTimer();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      flushPendingScroll();
    }, debounceMs);
  };

  const onElementScroll = () => {
    if (!currentElement || pendingElementRestore || isProgrammaticElementScroll || !isReady.value) {
      return;
    }
    scheduleSave(bookId.value, currentElement.scrollTop);
  };

  const onWindowScroll = () => {
    if (
      typeof window === 'undefined' ||
      !isMobileOverviewCatalogActive.value ||
      pendingWindowRestore ||
      isProgrammaticWindowScroll ||
      !isReady.value
    ) {
      return;
    }
    scheduleSave(bookId.value, window.scrollY);
  };

  const scheduleClearElementFlag = (token: number) => {
    clearElementTimer();
    elementClearTimer = setTimeout(() => {
      elementClearTimer = null;
      if (token === elementRestoreToken) {
        isProgrammaticElementScroll = false;
        pendingElementRestore = false;
      }
    }, 0);
  };

  const scheduleClearWindowFlag = (token: number) => {
    clearWindowTimer();
    windowClearTimer = setTimeout(() => {
      windowClearTimer = null;
      if (token === windowRestoreToken) {
        isProgrammaticWindowScroll = false;
        pendingWindowRestore = false;
      }
    }, 0);
  };

  const MAX_RESTORE_RETRIES = 20;
  const RESTORE_RETRY_DELAY_MS = 16;

  const tryRestoreElement = async (attempt = 0) => {
    if (!pendingElementRestore || !currentElement || !isReady.value || !bookId.value) return;
    const token = attempt === 0 ? ++elementRestoreToken : elementRestoreToken;
    const targetBookId = bookId.value;
    const targetEl = currentElement;
    if (attempt === 0) {
      await nextTick();
    }
    if (
      disposed ||
      token !== elementRestoreToken ||
      currentElement !== targetEl ||
      bookId.value !== targetBookId ||
      !isReady.value
    ) {
      return;
    }
    const targetTop = getSavedScrollTop(targetBookId);
    isProgrammaticElementScroll = true;
    targetEl.scrollTop = targetTop;

    // 真实浏览器中骨架屏替换或卷展开可能晚于 nextTick；scrollHeight > 0 且不足以容纳目标偏移时短暂重试
    const maxScroll = Math.max(0, targetEl.scrollHeight - targetEl.clientHeight);
    if (targetTop > 0 && targetEl.scrollHeight > 0 && maxScroll < targetTop) {
      if (attempt < MAX_RESTORE_RETRIES) {
        clearElementTimer();
        elementClearTimer = setTimeout(() => {
          elementClearTimer = null;
          if (token === elementRestoreToken) {
            void tryRestoreElement(attempt + 1);
          }
        }, RESTORE_RETRY_DELAY_MS);
        return;
      }
    }
    scheduleClearElementFlag(token);
  };

  const tryRestoreWindow = async () => {
    if (
      typeof window === 'undefined' ||
      !pendingWindowRestore ||
      !isMobileOverviewCatalogActive.value ||
      !isReady.value ||
      !bookId.value
    ) {
      return;
    }
    const token = ++windowRestoreToken;
    const targetBookId = bookId.value;
    await nextTick();
    // 延后一拍再执行，避免 Vue Router scrollBehavior({ top: 0 }) 覆盖刚恢复的位置
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (
      disposed ||
      token !== windowRestoreToken ||
      !isMobileOverviewCatalogActive.value ||
      bookId.value !== targetBookId ||
      !isReady.value
    ) {
      return;
    }
    isProgrammaticWindowScroll = true;
    const top = getSavedScrollTop(targetBookId);
    if ((top > 0 || window.scrollY !== 0) && typeof window.scrollTo === 'function') {
      window.scrollTo({ top, behavior: 'instant' });
    }
    scheduleClearWindowFlag(token);
  };

  const detachElementListener = () => {
    if (currentElement) {
      currentElement.removeEventListener('scroll', onElementScroll);
    }
  };

  const detachWindowListener = () => {
    if (windowListening && typeof window !== 'undefined') {
      window.removeEventListener('scroll', onWindowScroll);
      windowListening = false;
    }
  };

  const setCatalogScrollElement = (el: HTMLElement | null) => {
    if (el === currentElement) return;
    flushPendingScroll();
    clearElementTimer();
    elementRestoreToken++;
    isProgrammaticElementScroll = false;
    detachElementListener();
    currentElement = el;
    if (currentElement) {
      currentElement.addEventListener('scroll', onElementScroll, { passive: true });
      pendingElementRestore = true;
      void tryRestoreElement();
    } else {
      pendingElementRestore = false;
    }
  };

  const resetScrollPosition = (targetBookId?: string) => {
    const id = targetBookId ?? bookId.value;
    clearDebounceTimer();
    pendingBookId = null;
    pendingScrollTop = null;

    elementRestoreToken++;
    windowRestoreToken++;
    clearElementTimer();
    clearWindowTimer();
    pendingElementRestore = false;
    pendingWindowRestore = false;

    if (id) {
      saveScrollTop(id, 0);
    }
    if (currentElement) {
      isProgrammaticElementScroll = true;
      currentElement.scrollTop = 0;
      scheduleClearElementFlag(elementRestoreToken);
    }
    if (
      typeof window !== 'undefined' &&
      isMobileOverviewCatalogActive.value &&
      typeof window.scrollTo === 'function'
    ) {
      isProgrammaticWindowScroll = true;
      window.scrollTo({ top: 0, behavior: 'instant' });
      scheduleClearWindowFlag(windowRestoreToken);
    }
  };

  watch(
    bookId,
    (nextId, prevId) => {
      if (nextId === prevId) return;
      flushPendingScroll();
      elementRestoreToken++;
      windowRestoreToken++;
      clearElementTimer();
      clearWindowTimer();
      isProgrammaticElementScroll = false;
      isProgrammaticWindowScroll = false;
      if (currentElement) {
        pendingElementRestore = true;
        void tryRestoreElement();
      }
      if (isMobileOverviewCatalogActive.value) {
        pendingWindowRestore = true;
        void tryRestoreWindow();
      }
    },
    { flush: 'sync' },
  );

  watch(
    isReady,
    (ready) => {
      if (!ready) return;
      if (currentElement && pendingElementRestore) {
        void tryRestoreElement();
      }
      if (isMobileOverviewCatalogActive.value && pendingWindowRestore) {
        void tryRestoreWindow();
      }
    },
    { flush: 'post' },
  );

  watch(
    isMobileOverviewCatalogActive,
    (active, prevActive) => {
      if (prevActive && !active) {
        flushPendingScroll();
        detachWindowListener();
        windowRestoreToken++;
        clearWindowTimer();
        pendingWindowRestore = false;
        isProgrammaticWindowScroll = false;
        return;
      }
      if (active && typeof window !== 'undefined') {
        if (!windowListening) {
          window.addEventListener('scroll', onWindowScroll, { passive: true });
          windowListening = true;
        }
        pendingWindowRestore = true;
        void tryRestoreWindow();
      }
    },
    { flush: 'sync', immediate: true },
  );

  const handlePageUnload = () => {
    flushPendingScroll();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', handlePageUnload);
    window.addEventListener('pagehide', handlePageUnload);
  }

  onUnmounted(() => {
    disposed = true;
    flushPendingScroll();
    clearElementTimer();
    clearWindowTimer();
    detachElementListener();
    detachWindowListener();
    currentElement = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', handlePageUnload);
      window.removeEventListener('pagehide', handlePageUnload);
    }
  });

  return {
    setCatalogScrollElement,
    flushPendingScroll,
    resetScrollPosition,
  };
}
