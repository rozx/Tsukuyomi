/**
 * 在可中断的 Web Worker 中执行正则表达式批量测试，防止任意未预料的慢正则冻结渲染进程 UI 线程。
 * 浏览器 / Electron 生产环境强制要求 Worker 隔离（不可用或启动失败直接报错，绝不静默回退主线程）；
 * 仅在 Vitest 单元测试无 Worker 运行时允许回退同步匹配。
 */

const DEFAULT_REGEX_TIMEOUT_MS = 1_500;

const WORKER_SCRIPT = `
self.onmessage = function(ev) {
  var data = ev.data;
  try {
    var re = new RegExp(data.source, data.flags);
    var matched = [];
    for (var i = 0; i < data.texts.length; i++) {
      if (typeof data.texts[i] === 'string' && re.test(data.texts[i])) matched.push(i);
    }
    self.postMessage({ matched: matched });
  } catch (err) {
    self.postMessage({ error: err && err.message ? err.message : String(err) });
  }
};
`;

export interface RegexWorkerLike {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: { message?: string }) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

export type RegexWorkerConstructor = new (url: string | URL) => RegexWorkerLike;

export interface RegexDeadlineOptions {
  timeoutMs?: number;
  WorkerCtor?: RegexWorkerConstructor;
  /** 强制要求在隔离 Worker 内执行（浏览器/Electron 生产环境默认强制开启） */
  requireWorker?: boolean;
}

export class RegexMatchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`regular expression timed out after ${timeoutMs}ms`);
    this.name = 'RegexMatchTimeoutError';
  }
}

export class RegexWorkerUnavailableError extends Error {
  constructor(detail: string) {
    super(`regular expression isolation worker unavailable: ${detail}`);
    this.name = 'RegexWorkerUnavailableError';
  }
}

function isVitestRuntime(): boolean {
  return Boolean(
    (typeof import.meta !== 'undefined' &&
      (import.meta as { env?: { VITEST?: unknown } }).env?.VITEST) ||
    (typeof process !== 'undefined' && process.env?.VITEST),
  );
}

function resolveWorkerCtor(explicit?: RegexWorkerConstructor): RegexWorkerConstructor | null {
  if (explicit) return explicit;
  if (
    typeof Worker === 'function' &&
    typeof Blob === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    return Worker as unknown as RegexWorkerConstructor;
  }
  return null;
}

function runSyncRegexMatch(texts: readonly string[], source: string, flags: string): number[] {
  const pattern = new RegExp(source, flags);
  const matched: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    if (typeof text === 'string' && pattern.test(text)) matched.push(i);
  }
  return matched;
}

/**
 * 对一组文本执行正则匹配，返回命中的下标数组。
 * 在浏览器 / Electron 渲染进程中必须通过独立 Web Worker + 硬超时执行：
 * - 超时立即 `worker.terminate()` 释放线程，避免冻结 UI；
 * - 若 Worker 启动失败或浏览器环境不可用，绝不回退到无超时的 UI 主线程同步匹配，而是直接报错。
 */
export async function matchTextsByRegexWithDeadline(
  texts: readonly string[],
  source: string,
  flags: string,
  options: RegexDeadlineOptions = {},
): Promise<number[]> {
  if (texts.length === 0) return [];
  const WorkerCtor = resolveWorkerCtor(options.WorkerCtor);
  const mustIsolate = options.requireWorker ?? !isVitestRuntime();
  if (!WorkerCtor) {
    if (mustIsolate) {
      throw new RegexWorkerUnavailableError('Web Worker API is not available');
    }
    return runSyncRegexMatch(texts, source, flags);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_REGEX_TIMEOUT_MS;
  const blobUrl =
    !options.WorkerCtor && typeof Blob === 'function' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(new Blob([WORKER_SCRIPT], { type: 'application/javascript' }))
      : 'about:blank';

  let worker: RegexWorkerLike;
  try {
    worker = new WorkerCtor(blobUrl);
  } catch (error) {
    if (blobUrl !== 'about:blank') URL.revokeObjectURL(blobUrl);
    throw new RegexWorkerUnavailableError(error instanceof Error ? error.message : String(error));
  }

  return new Promise<number[]>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        /* 忽略重复 terminate */
      }
      if (blobUrl !== 'about:blank') URL.revokeObjectURL(blobUrl);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new RegexMatchTimeoutError(timeoutMs));
    }, timeoutMs);

    worker.onmessage = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      const data = ev.data as { matched?: number[]; error?: string } | null;
      if (data?.error) {
        reject(new Error(data.error));
        return;
      }
      resolve(Array.isArray(data?.matched) ? data.matched : []);
    };

    worker.onerror = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(ev.message || 'Regex worker execution failed'));
    };

    worker.postMessage({ source, flags, texts: [...texts] });
  });
}
