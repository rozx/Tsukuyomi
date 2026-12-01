import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RelayLinkStatus } from 'src/services/agent-mcp/relay-link';
import { createRelayLinkMonitor } from 'src/services/agent-mcp/relay-monitor';

const NOT_FOUND: RelayLinkStatus = { state: 'not-found', port: null };
const NOT_LINKED: RelayLinkStatus = { state: 'not-linked', port: 9333 };
const CONNECTED: RelayLinkStatus = { state: 'connected', port: 9333 };

describe('中继连接监视：发现中继出现时叫醒页面上的中继组件', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(initial: RelayLinkStatus = NOT_FOUND) {
    const probe = { status: initial };
    const wake = vi.fn();
    const changes: Array<RelayLinkStatus | null> = [];
    const check = vi.fn(() => Promise.resolve({ ...probe.status }));
    const monitor = createRelayLinkMonitor({
      origin: 'https://app.example',
      storage: { getItem: () => null },
      wake,
      onChange: (status) => changes.push(status),
      check,
    });
    return { probe, wake, changes, check, monitor };
  }

  it('开始后先等中继组件自己连接，再做第一次检查，之后定时复查', async () => {
    const { check, changes, monitor } = setup();
    monitor.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ origin: 'https://app.example' }));
    expect(changes).toEqual([NOT_FOUND]);

    await vi.advanceTimersByTimeAsync(15000);
    expect(check).toHaveBeenCalledTimes(2);
    // 重复开始不会多挂一组定时器
    monitor.start();
    await vi.advanceTimersByTimeAsync(15000);
    expect(check).toHaveBeenCalledTimes(3);
    monitor.stop();
  });

  it('页面开着、中继后来才启动：持续叫醒未接上的组件，并在首次发现后短延迟复查一次', async () => {
    const { probe, wake, changes, check, monitor } = setup();
    monitor.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(wake).not.toHaveBeenCalled();

    // Agent 客户端启动了中继，本页还没有接上（例如前一次唤醒刚好撞上组件扫端口被忽略）
    probe.status = NOT_LINKED;
    await vi.advanceTimersByTimeAsync(15000);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(changes.at(-1)).toEqual(NOT_LINKED);

    // 首次发现 not-linked 后 4 秒补一次快速复查并再次叫醒，避免干等 15 秒
    await vi.advanceTimersByTimeAsync(4000);
    expect(check).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenCalledTimes(2);

    // 持续 not-linked（如 --widget-origin 不一致）时不再高频 4 秒复查，回到 15 秒周期继续叫醒
    await vi.advanceTimersByTimeAsync(4000);
    expect(check).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(7000);
    expect(check).toHaveBeenCalledTimes(4);
    expect(wake).toHaveBeenCalledTimes(3);

    // 接上之后周期检查仍安全发 wake（组件已连着时为空操作；中继快速重启且残留旧记录时可救活）
    probe.status = CONNECTED;
    await vi.advanceTimersByTimeAsync(15000);
    expect(changes.at(-1)).toEqual(CONNECTED);
    expect(wake).toHaveBeenCalledTimes(4);
    monitor.stop();
  });

  it('中继在两次轮询间隙内快速重启（sessionStorage 残留使状态一直是 connected）时仍持续叫醒', async () => {
    const { wake, monitor } = setup(CONNECTED);
    monitor.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(wake).toHaveBeenCalledTimes(1);

    // 即使从未在轮询点观测到 not-found，下次轮询仍发送幂等 wake 以救活已断开的中继组件
    await vi.advanceTimersByTimeAsync(15000);
    expect(wake).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15000);
    expect(wake).toHaveBeenCalledTimes(3);
    monitor.stop();
  });

  it('首次进入 not-linked 安排的短延迟复查在 stop() 后被取消，不再触发', async () => {
    const { probe, wake, check, monitor } = setup(NOT_LINKED);
    monitor.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(check).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);

    monitor.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);
    probe.status = CONNECTED;
  });

  it('页面切回前台（visibilitychange → visible）时立即检查并唤醒，stop() 时解绑监听', async () => {
    let visibilityState: 'visible' | 'hidden' = 'hidden';
    const listeners = new Set<() => void>();
    const visibilitySource = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === 'visibilitychange') listeners.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === 'visibilitychange') listeners.delete(listener);
      }),
    };
    const emitVisibility = () => {
      for (const listener of listeners) listener();
    };

    const probe = { status: NOT_LINKED };
    const wake = vi.fn();
    const check = vi.fn(() => Promise.resolve({ ...probe.status }));
    const monitor = createRelayLinkMonitor({
      origin: 'https://app.example',
      storage: { getItem: () => null },
      wake,
      check,
      visibilitySource,
    });

    monitor.start();
    expect(visibilitySource.addEventListener).toHaveBeenCalledTimes(1);

    // 仍处于后台时不触发
    emitVisibility();
    await Promise.resolve();
    expect(check).not.toHaveBeenCalled();

    // 切回前台时立即检查并叫醒，无需等待定时器
    visibilityState = 'visible';
    emitVisibility();
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);

    // 停止后解绑监听，再切回前台不触发
    monitor.stop();
    expect(visibilitySource.removeEventListener).toHaveBeenCalledTimes(1);
    emitVisibility();
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('停止后不再检查，状态清空；停止时还没返回的检查结果作废', async () => {
    const wake = vi.fn();
    const changes: Array<RelayLinkStatus | null> = [];
    let finish: (status: RelayLinkStatus) => void = () => undefined;
    const check = vi.fn(
      () =>
        new Promise<RelayLinkStatus>((resolve) => {
          finish = resolve;
        }),
    );
    const monitor = createRelayLinkMonitor({
      origin: 'https://app.example',
      storage: { getItem: () => null },
      wake,
      onChange: (status) => changes.push(status),
      check,
    });
    monitor.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(check).toHaveBeenCalledTimes(1);

    monitor.stop();
    expect(changes).toEqual([null]);
    finish(NOT_LINKED);
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).not.toHaveBeenCalled();
    expect(changes).toEqual([null]);

    await vi.advanceTimersByTimeAsync(60000);
    expect(check).toHaveBeenCalledTimes(1);
    // 没有开始时停止不重复上报
    monitor.stop();
    expect(changes).toEqual([null]);
  });

  it('上一次检查还没结束时不再发起新的检查（探测被浏览器限流时一次可能要十来秒）', async () => {
    const wake = vi.fn();
    let finish: (status: RelayLinkStatus) => void = () => undefined;
    const check = vi.fn(
      () =>
        new Promise<RelayLinkStatus>((resolve) => {
          finish = resolve;
        }),
    );
    const changes: Array<RelayLinkStatus | null> = [];
    const monitor = createRelayLinkMonitor({
      origin: 'https://app.example',
      storage: { getItem: () => null },
      wake,
      onChange: (status) => changes.push(status),
      check,
    });
    monitor.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(check).toHaveBeenCalledTimes(1);
    // 到了下一次检查的时间，上一次还在等：不叠加
    await vi.advanceTimersByTimeAsync(15000);
    expect(check).toHaveBeenCalledTimes(1);
    // 手动「重新检查」等的是同一次检查的结果
    const manual = monitor.checkNow();
    expect(check).toHaveBeenCalledTimes(1);
    finish(NOT_LINKED);
    expect(await manual).toEqual(NOT_LINKED);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([NOT_LINKED]);

    // 结束之后照常进行下一次
    await vi.advanceTimersByTimeAsync(15000);
    expect(check).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it('可以立即检查一次；没有在检查时不探测', async () => {
    const { probe, wake, check, monitor } = setup();
    expect(await monitor.checkNow()).toBeNull();
    expect(check).not.toHaveBeenCalled();

    monitor.start();
    probe.status = NOT_LINKED;
    expect(await monitor.checkNow()).toEqual(NOT_LINKED);
    expect(wake).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it('某一次探测出错不影响之后的检查', async () => {
    const { check, changes, monitor } = setup();
    check.mockRejectedValueOnce(new Error('probe failed'));
    monitor.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(changes).toEqual([]);
    await vi.advanceTimersByTimeAsync(15000);
    expect(changes).toEqual([NOT_FOUND]);
    monitor.stop();
  });

  it('stop() 分别调用 clearTimeout 与 clearInterval 清理初始延迟与周期轮询', () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const { monitor } = setup();
    monitor.start();
    monitor.stop();
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });
});
