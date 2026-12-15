import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WEBGPU_POWER_PREFERENCE_STORAGE_KEY,
  getWebGpuPowerPreference,
  setWebGpuPowerPreference,
  subscribeWebGpuPowerPreference,
} from '../utils/webgpu-power-preference';

describe('WebGPU 设备级功耗偏好持久化', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('未设置或存储值非法时默认回落为 low-power', () => {
    expect(getWebGpuPowerPreference()).toBe('low-power');

    localStorage.setItem(WEBGPU_POWER_PREFERENCE_STORAGE_KEY, 'turbo-mode');
    expect(getWebGpuPowerPreference()).toBe('low-power');
  });

  it('支持在 low-power 与 high-performance 间切换并持久化到本地存储', () => {
    expect(setWebGpuPowerPreference('high-performance')).toBe(true);
    expect(localStorage.getItem(WEBGPU_POWER_PREFERENCE_STORAGE_KEY)).toBe('high-performance');
    expect(getWebGpuPowerPreference()).toBe('high-performance');

    expect(setWebGpuPowerPreference('low-power')).toBe(true);
    expect(localStorage.getItem(WEBGPU_POWER_PREFERENCE_STORAGE_KEY)).toBe('low-power');
    expect(getWebGpuPowerPreference()).toBe('low-power');
  });

  it('同标签页切换与跨标签页 storage 事件均通知订阅者，重复写入同值不重复通知', () => {
    const events: string[] = [];
    const unsubscribe = subscribeWebGpuPowerPreference((pref) => events.push(pref));

    setWebGpuPowerPreference('low-power'); // 与当前默认值相同，不重复通知
    expect(events).toEqual([]);

    setWebGpuPowerPreference('high-performance');
    expect(events).toEqual(['high-performance']);

    setWebGpuPowerPreference('high-performance');
    expect(events).toEqual(['high-performance']);

    setWebGpuPowerPreference('low-power');
    expect(events).toEqual(['high-performance', 'low-power']);

    unsubscribe();
    setWebGpuPowerPreference('high-performance');
    expect(events).toEqual(['high-performance', 'low-power']);
  });

  it('localStorage 读写异常时安全回退且不抛出', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    expect(getWebGpuPowerPreference()).toBe('low-power');

    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    expect(setWebGpuPowerPreference('high-performance')).toBe(false);
  });
});
