import { checkRelayLink, type RelayLinkStatus } from './relay-link';

/**
 * 浏览器端开启 WebMCP 期间，持续轻量探测本机中继是否在运行，并据此按需挂载/唤醒或卸载中继组件。
 *
 * 中继由 Agent 客户端启动，常常比页面晚，也可能随时退出。如果提前把中继组件留在页面里，
 * 组件在连不上中继时会并发扫描 127.0.0.1 与 [::1] 的 9333–9348 共 32 个端口并在切回标签页时反复重扫。
 * 这里先通过单端口发现协议确认本机确有中继运行再挂载/唤醒组件，探测不到时及时卸载组件，
 * 既能让任意页面在二十秒内自动接上中继，又避免未运行中继时的多端口报错风暴。
 */

/** 开启后立即（下一轮事件循环）做第一次探测，以及之后的常规复查间隔 */
const RELAY_LINK_FIRST_CHECK_MS = 0;
const RELAY_LINK_POLL_MS = 15000;
/** 首次发现中继运行但本页尚未接入时的短延迟复查（等待刚注入的组件完成加载与握手） */
const RELAY_LINK_FOLLOW_UP_MS = 2000;

interface RelayVisibilitySource {
  readonly visibilityState: string;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export interface RelayLinkMonitor {
  /** 开始定时检查；已经在检查时不重复开始 */
  start: () => void;
  /** 停止检查、中止在途探测并把状态清空 */
  stop: () => void;
  /** 立即检查一次；没有在检查（开关没开）时返回 null */
  checkNow: () => Promise<RelayLinkStatus | null>;
}

export interface CreateRelayLinkMonitorOptions {
  /** 页面来源，中继按它记录接入状态 */
  origin: string;
  storage: Pick<Storage, 'getItem'>;
  /** 探测到本机中继运行时回调：按需挂载中继组件或唤醒其重连 */
  wake: (status: RelayLinkStatus) => void;
  /** 探测不到本机中继时回调：卸载已挂载的中继脚本与隐藏 iframe，阻止后台多端口扫描 */
  onNotFound?: () => void;
  /** 状态变化（含停止后的 null）；每次检查后都会调用 */
  onChange?: (status: RelayLinkStatus | null) => void;
  /** 探测中继的实现，测试时替换 */
  check?: typeof checkRelayLink;
  /** 页面可见性事件源；切回前台时立即检查并唤醒组件 */
  visibilitySource?: RelayVisibilitySource | null;
}

export function createRelayLinkMonitor(options: CreateRelayLinkMonitorOptions): RelayLinkMonitor {
  const check: typeof checkRelayLink = options.check ?? ((deps) => checkRelayLink(deps));
  let firstTimer: ReturnType<typeof setTimeout> | null = null;
  let followUpTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let activeAbort: AbortController | null = null;
  let running = false;
  /** 每次停止加一：检查途中发现它变了，说明结果已经过时 */
  let generation = 0;
  /** 上一次检查的状态；只在首次进入 not-linked 时安排一次短延迟复查 */
  let lastState: RelayLinkStatus['state'] | null = null;

  const clearFirstTimer = (): void => {
    if (firstTimer !== null) {
      clearTimeout(firstTimer);
      firstTimer = null;
    }
  };

  const clearFollowUp = (): void => {
    if (followUpTimer !== null) {
      clearTimeout(followUpTimer);
      followUpTimer = null;
    }
  };

  const performCheck = async (): Promise<RelayLinkStatus | null> => {
    const startedAt = generation;
    const controller = new AbortController();
    activeAbort = controller;
    let status: RelayLinkStatus;
    try {
      status = await check({
        origin: options.origin,
        storage: options.storage,
        signal: controller.signal,
      });
    } finally {
      if (activeAbort === controller) activeAbort = null;
    }
    if (!running || startedAt !== generation) return null;
    const prevState = lastState;
    lastState = status.state;
    if (status.state !== 'not-found') {
      // 中继已运行：未挂载时注入中继脚本，已挂载时唤醒重连（已连着时为空操作）
      options.wake(status);
    } else {
      // 未探测到本机中继：若此前已挂载，及时卸载脚本与隐藏 iframe，防止后台扫 32 个端口
      options.onNotFound?.();
    }
    if (status.state === 'not-linked' && prevState !== 'not-linked') {
      clearFollowUp();
      followUpTimer = setTimeout(() => {
        followUpTimer = null;
        runScheduledCheck();
      }, RELAY_LINK_FOLLOW_UP_MS);
    } else if (status.state !== 'not-linked') {
      clearFollowUp();
    }
    options.onChange?.(status);
    return status;
  };

  /** 进行中的检查。探测被浏览器限流时一次可能要十来秒，期间再要检查就等这一次的结果 */
  let inFlight: Promise<RelayLinkStatus | null> | null = null;
  const runCheck = (): Promise<RelayLinkStatus | null> => {
    if (!running) return Promise.resolve(null);
    // 已主动发起或定时触发过检查，取消尚未执行的首次定时器以免紧接着再探一次
    clearFirstTimer();
    if (inFlight) return inFlight;
    const run = performCheck().finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  };

  const runScheduledCheck = (): void => {
    // 探测失败只是这一次没有结果，下一次照常检查
    void runCheck().catch(() => undefined);
  };

  const onVisibilityChange = (): void => {
    if (options.visibilitySource?.visibilityState === 'visible') {
      runScheduledCheck();
    }
  };

  return {
    start: () => {
      if (running) return;
      running = true;
      firstTimer = setTimeout(runScheduledCheck, RELAY_LINK_FIRST_CHECK_MS);
      pollTimer = setInterval(runScheduledCheck, RELAY_LINK_POLL_MS);
      options.visibilitySource?.addEventListener('visibilitychange', onVisibilityChange);
    },
    stop: () => {
      if (!running) return;
      running = false;
      generation += 1;
      lastState = null;
      // 立即中止在途探测连接与超时器；还没返回的检查已作废，重新开始后不等它
      activeAbort?.abort();
      activeAbort = null;
      inFlight = null;
      clearFirstTimer();
      clearFollowUp();
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      options.visibilitySource?.removeEventListener('visibilitychange', onVisibilityChange);
      options.onChange?.(null);
    },
    checkNow: runCheck,
  };
}
