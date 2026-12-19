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
    const onNotFound = vi.fn();
    const changes: Array<RelayLinkStatus | null> = [];
    const check = vi.fn(
      (_deps: { origin: string; storage: Pick<Storage, 'getItem'>; signal?: AbortSignal }) =>
        Promise.resolve({ ...probe.status }),
    );
    const monitor = createRelayLinkMonitor({
      origin: 'https://app.example',
      storage: { getItem: () => null },
      wake,
      onNotFound,
      onChange: (status) => changes.push(status),
      check,
    });
    return { probe, wake, onNotFound, changes, check, monitor };
  }

  it('开始后在下一轮事件循环立即做第一次探测，之后按周期复查；未找到时回调 onNotFound', async () => {
    const { check, wake, onNotFound, changes, monitor } = setup();
    monitor.start();
    // 同步阶段尚未发起，便于刚启动就取消或立即 checkNow
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ origin: 'https://app.example' }));
    expect(wake).not.toHaveBeenCalled();
    expect(onNotFound).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([NOT_FOUND]);

    await vi.advanceTimersByTimeAsync(15000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(onNotFound).toHaveBeenCalledTimes(2);
    // 重复开始不会多挂一组定时器
    monitor.start();
    await vi.advanceTimersByTimeAsync(15000);
    expect(check).toHaveBeenCalledTimes(3);
    monitor.stop();
  });

  it('页面开着、中继后来才启动：探测到中继后透传状态给 wake，首次进入 not-linked 后 2 秒补查一次；中继停止后回调 onNotFound', async () => {
    const { probe, wake, onNotFound, changes, check, monitor } = setup();
    monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).not.toHaveBeenCalled();
    expect(onNotFound).toHaveBeenCalledTimes(1);

    // Agent 客户端启动了中继，本页还没有接上
    probe.status = NOT_LINKED;
    await vi.advanceTimersByTimeAsync(15000);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenLastCalledWith(NOT_LINKED);
    expect(changes.at(-1)).toEqual(NOT_LINKED);

    // 首次发现 not-linked 后 2 秒补一次快速复查并再次通知，及时确认已注入的脚本是否连上
    await vi.advanceTimersByTimeAsync(2000);
    expect(check).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenCalledTimes(2);

    // 持续 not-linked（如 --widget-origin 不一致）时不再高频 2 秒复查，回到 15 秒周期继续叫醒
    await vi.advanceTimersByTimeAsync(2000);
    expect(check).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(11000);
    expect(check).toHaveBeenCalledTimes(4);
    expect(wake).toHaveBeenCalledTimes(3);

    // 接上之后周期检查仍安全发 wake（已挂载且连着时为空操作；中继快速重启且残留旧记录时可救活）
    probe.status = CONNECTED;
    await vi.advanceTimersByTimeAsync(15000);
    expect(changes.at(-1)).toEqual(CONNECTED);
    expect(wake).toHaveBeenCalledTimes(4);
    expect(wake).toHaveBeenLastCalledWith(CONNECTED);

    // 中继停止后回调 onNotFound，由宿主卸载中继脚本与隐藏 iframe
    probe.status = NOT_FOUND;
    await vi.advanceTimersByTimeAsync(15000);
    expect(changes.at(-1)).toEqual(NOT_FOUND);
    expect(onNotFound).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it('中继在两次轮询间隙内快速重启（sessionStorage 残留使状态一直是 connected）时仍持续叫醒', async () => {
    const { wake, monitor } = setup(CONNECTED);
    monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenLastCalledWith(CONNECTED);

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
    await vi.advanceTimersByTimeAsync(0);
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

    // 切回前台时立即检查并叫醒，同时消费掉尚未触发的首次定时器，不重复探测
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

  it('停止后不再检查、状态清空，并立即中止在途探测的 AbortSignal', async () => {
    const wake = vi.fn();
    const onNotFound = vi.fn();
    const changes: Array<RelayLinkStatus | null> = [];
    let finish: (status: RelayLinkStatus) => void = () => undefined;
    let receivedSignal: AbortSignal | undefined;
    const check = vi.fn((deps: { signal?: AbortSignal }) => {
      receivedSignal = deps.signal;
      return new Promise<RelayLinkStatus>((resolve) => {
        finish = resolve;
      });
    });
    const monitor = createRelayLinkMonitor({
      origin: 'https://app.example',
      storage: { getItem: () => null },
      wake,
      onNotFound,
      onChange: (status) => changes.push(status),
      check,
    });
    monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    expect(receivedSignal?.aborted).toBe(false);

    monitor.stop();
    expect(receivedSignal?.aborted).toBe(true);
    expect(changes).toEqual([null]);
    finish(NOT_LINKED);
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).not.toHaveBeenCalled();
    expect(onNotFound).not.toHaveBeenCalled();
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
    await vi.advanceTimersByTimeAsync(0);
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

    // 结束之后照常进行下一次（首次 not-linked 的 2 秒补查）
    await vi.advanceTimersByTimeAsync(2000);
    expect(check).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it('可以立即检查一次（并取消冗余的初始定时器）；没有在检查时不探测', async () => {
    const { probe, wake, check, monitor } = setup();
    expect(await monitor.checkNow()).toBeNull();
    expect(check).not.toHaveBeenCalled();

    monitor.start();
    probe.status = NOT_LINKED;
    expect(await monitor.checkNow()).toEqual(NOT_LINKED);
    expect(wake).toHaveBeenCalledTimes(1);
    // 初始 0ms 定时器已被 checkNow 清理，推进 0ms 不重复探测
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it('某一次探测出错不影响之后的检查', async () => {
    const { check, changes, monitor } = setup();
    check.mockRejectedValueOnce(new Error('probe failed'));
    monitor.start();
    await vi.advanceTimersByTimeAsync(0);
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
