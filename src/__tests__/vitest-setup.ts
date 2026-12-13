/**
 * Vitest 全局 setup：
 * - 沿用 bun 测试体系的 IndexedDB / localStorage / FileReader polyfill
 * - 自动初始化 Pinia（每个 test 前重置），清空网络请求队列的排队 / 暂停 / 熔断状态
 * - 全局 mock PrimeVue useToast，避免 "No PrimeVue Toast provided" 错误
 * - 在 jsdom 下补齐 globalThis.dispatchEvent 与 navigator.userAgent 可写语义
 */

import { beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { installLocalStoragePolyfill } from './local-storage-polyfill';
import { clearRemoteChapterCache } from 'src/services/book-sync/remote-chapter-cache';
import { networkQueue } from 'src/services/network/request-queue';
import { clearAllDirtyChapters } from 'src/utils/chapter-embedding-debouncer';
import { bookMemoryCache, memoryCache } from 'src/services/memory-cache';

// localStorage polyfill 必须在 setup（IndexedDB 初始化）之前装好，否则
// stores / services 在模块加载阶段读 localStorage 就已经炸了
installLocalStoragePolyfill();

await import('./setup');

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setActivePinia(createPinia());
  clearRemoteChapterCache();
  networkQueue.reset();
  clearAllDirtyChapters();
  memoryCache.clear();
  bookMemoryCache.clear();
});

vi.mock('primevue/usetoast', () => ({
  useToast: () => ({
    add: vi.fn(),
    remove: vi.fn(),
    removeGroup: vi.fn(),
    removeAllGroups: vi.fn(),
  }),
}));

if (typeof globalThis.dispatchEvent !== 'function') {
  (globalThis as unknown as { dispatchEvent: typeof window.dispatchEvent }).dispatchEvent =
    typeof window !== 'undefined' ? window.dispatchEvent.bind(window) : () => true;
}
