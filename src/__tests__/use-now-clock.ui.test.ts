import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, nextTick, ref, type App } from 'vue';
import { useNowClock } from '../composables/translation-progress/useNowClock';

let app: App | undefined;

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('P2 useNowClock 按需启停 1Hz 定时器', () => {
  it('默认保持挂载即计时，卸载自动清理（向后兼容）', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    let clock!: ReturnType<typeof useNowClock>;
    app = createApp({
      setup() {
        clock = useNowClock();
        return () => null;
      },
    });
    app.mount(document.createElement('div'));
    const start = clock.now.value;
    vi.advanceTimersByTime(3000);
    expect(clock.now.value).toBe(start + 3000);
    expect(vi.getTimerCount()).toBe(1);

    app.unmount();
    app = undefined;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('传入 active 信号时仅在为 true 期间启动定时器，关闭时立刻释放且不空转', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const active = ref(false);
    let clock!: ReturnType<typeof useNowClock>;
    app = createApp({
      setup() {
        clock = useNowClock(active);
        return () => null;
      },
    });
    app.mount(document.createElement('div'));
    const initial = clock.now.value;

    // 初始非活跃：不创建任何定时器
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(clock.now.value).toBe(initial);

    // 变为活跃：立即同步当前时间并启动 1Hz 计时
    active.value = true;
    await nextTick();
    expect(clock.now.value).toBe(initial + 5000);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(2000);
    expect(clock.now.value).toBe(initial + 7000);

    // 再次停用：立刻停止定时器
    active.value = false;
    await nextTick();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(4000);
    expect(clock.now.value).toBe(initial + 7000);
  });

  it('标签页恢复可见时立即刷新当前时间而不等待下一次 1Hz 滴答', () => {
    vi.useFakeTimers();
    const startMs = new Date('2026-01-01T00:00:00Z').getTime();
    vi.setSystemTime(startMs);
    let clock!: ReturnType<typeof useNowClock>;
    app = createApp({
      setup() {
        clock = useNowClock();
        return () => null;
      },
    });
    app.mount(document.createElement('div'));
    expect(clock.now.value).toBe(startMs);

    // 模拟设备休眠 40 分钟后切回标签页：墙钟跳跃但 1s 定时器尚未触发
    const wokeAt = startMs + 40 * 60_000;
    vi.setSystemTime(wokeAt);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));

    expect(clock.now.value).toBe(wokeAt);
  });
});
