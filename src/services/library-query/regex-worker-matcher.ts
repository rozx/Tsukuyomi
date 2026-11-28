/**
 * 在可中断的 Web Worker 中执行正则表达式批量测试，防止任意未预料的慢正则冻结渲染进程 UI 线程。
 * 无 Worker 环境（如部分 Node / jsdom 测试）安全回退到同步执行（前置已通过静态复杂度校验）。
 */

const DEFAULT_REGEX_TIMEOUT_MS = 1_500;

const WORKER_SCRIPT = `
self.onmessage = function(ev) {
  var data = ev.data;
  try {
    var re = new RegExp(data.source, data.flags);
    var matched = [];
    for (var i = 0; i < data.texts.length; i++) {
      if (data.texts[i] && re.test(data.texts[i])) matched.push(i);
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
}

export class RegexMatchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`regular expression timed out after ${timeoutMs}ms`);
    this.name = 'RegexMatchTimeoutError';
  }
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
    if (text && pattern.test(text)) matched.push(i);
  }
  return matched;
}

/**
 * 对一组文本执行正则匹配，返回命中的下标数组。
 * 在支持 Web Worker 的环境中会放到独立线程执行，超时立即 `terminate()` 强制释放，避免卡死渲染进程。
 */
export async function matchTextsByRegexWithDeadline(
  texts: readonly string[],
  source: string,
  flags: string,
  options: RegexDeadlineOptions = {},
): Promise<number[]> {
  if (texts.length === 0) return [];
  const WorkerCtor = resolveWorkerCtor(options.WorkerCtor);
  if (!WorkerCtor) {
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
  } catch {
    if (blobUrl !== 'about:blank') URL.revokeObjectURL(blobUrl);
    return runSyncRegexMatch(texts, source, flags);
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
