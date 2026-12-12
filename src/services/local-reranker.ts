import { getActivePinia } from 'pinia';
import { isMobileDevice } from 'src/utils/platform';
import type { RankReply, RankRequest, RankState } from 'src/models/local-reranker';
import type { AppSettings } from 'src/models/settings';

// 独立设备偏好，避免 Gist 同步在其他设备上触发大文件下载。
const KEY = 'tsukuyomi:local-reranker';
type Complete = (scores: number[] | null) => void;
class RerankerClient {
  private worker: Worker | undefined;
  private pending: Complete | undefined;
  private timer?: ReturnType<typeof setTimeout>;
  private suspensions = 0;
  private listeners = new Set<() => void>();
  state: RankState = { status: 'idle' };

  get enabled() {
    try {
      return !isMobileDevice() && localStorage.getItem(KEY) === '1';
    } catch {
      return false;
    }
  }
  // 设备偏好独立持久化，实际预热和推理还需检查嵌入总开关。
  private get canRun() {
    if (this.suspensions || !this.enabled) return false;
    // 只读 Pinia 当前快照。初始化设置仓库会反向引入嵌入队列和章节检索。
    const state = getActivePinia()?.state.value.settings as { settings?: AppSettings } | undefined;
    return state?.settings?.enableLocalEmbedding === true;
  }
  /** 设置保存是异步的，防止写入完成前迟到的查询重新拉起 Worker。 */
  suspend() {
    this.suspensions++;
    this.stop();
    return () => {
      this.suspensions--;
    };
  }
  setEnabled(value: boolean) {
    if (value && isMobileDevice()) return;
    try {
      if (value) localStorage.setItem(KEY, '1');
      else localStorage.removeItem(KEY);
    } catch {
      this.stop('failed');
      return;
    }
    if (value) this.warmup();
    else this.stop();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private notify(state: RankState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  private finish(logits: number[] | null) {
    clearTimeout(this.timer);
    this.pending?.(logits);
    this.pending = undefined;
  }
  stop(status: 'idle' | 'failed' = 'idle') {
    this.worker?.terminate();
    this.worker = undefined;
    this.finish(null);
    this.notify({ status });
  }
  private armTimeout(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop('failed'), ms);
  }
  private start() {
    const worker = new Worker(new URL('../workers/local-reranker.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker = worker;
    worker.onmessage = ({ data }: MessageEvent<RankReply>) => {
      if (this.worker !== worker) return;
      if (data.status === 'failed') {
        this.stop('failed');
        return;
      }
      if (data.status === 'loading') {
        this.armTimeout(120000);
        this.notify(data);
        return;
      }
      this.finish(data.logits ?? null);
      this.notify({ status: 'ready', backend: data.backend });
    };
    worker.onerror = worker.onmessageerror = () => {
      if (this.worker === worker) this.stop('failed');
    };
    this.notify({ status: 'loading' });
    return worker;
  }
  warmup() {
    if (!this.canRun || this.worker) return;
    try {
      this.start().postMessage(null);
      this.armTimeout(120000);
    } catch {
      this.stop('failed');
    }
  }
  get busy() {
    return !!this.pending;
  }
  async predict(query: string, passages: string[]): Promise<number[] | null> {
    if (!this.canRun || this.pending || this.state.status === 'failed') return null;
    // 冷启动在后台加载，首个查询和并发查询均可立即使用原检索结果。
    if (!this.worker) this.warmup();
    if (!this.worker || this.state.status !== 'ready') return null;
    return new Promise((resolve) => {
      this.pending = resolve;
      this.armTimeout(30000);
      try {
        this.worker?.postMessage({ query, passages } satisfies RankRequest);
      } catch {
        this.stop('failed');
      }
    });
  }
}

export const LocalReranker = new RerankerClient();

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if ((event.key === KEY || event.key === null) && !LocalReranker.enabled) LocalReranker.stop();
  });
}

export interface RankDiagnostics {
  rerankerExecuted: boolean;
  rerankerApplied: boolean;
  fallbackReason:
    | 'empty'
    | 'disabled'
    | 'disabled_by_request'
    | 'exact_title'
    | 'identifier'
    | 'insufficient_candidates'
    | 'busy'
    | 'not_ready'
    | 'inference_failed'
    | 'invalid_scores'
    | 'low_relevance'
    | 'weak_evidence'
    | null;
}

/** 排序证据只用于调整候选相对次序，不把 logit 当作检索置信度或统一的准入门槛。 */
export async function rankPassageEvidence(
  query: string,
  items: readonly { score: number; text: string }[],
  options?: { diagnostics: RankDiagnostics; excerptOnly: boolean; rejectLowRelevance?: boolean },
) {
  const diagnostics = options?.diagnostics;
  const fallback = (reason: RankDiagnostics['fallbackReason']) => {
    if (diagnostics) diagnostics.fallbackReason = reason;
    return null;
  };
  if (items.length < 2 || !query.trim()) return fallback('insufficient_candidates');
  const busy = LocalReranker.busy;
  try {
    const scores = await LocalReranker.predict(
      query,
      items.map((x) => x.text),
    );
    if (!scores) {
      if (busy) return fallback('busy');
      return fallback(LocalReranker.state.status === 'failed' ? 'inference_failed' : 'not_ready');
    }
    if (diagnostics) diagnostics.rerankerExecuted = true;
    if (scores.length !== items.length || !scores.every(Number.isFinite))
      return fallback('invalid_scores');
    const best = Math.max(...scores);
    const worst = Math.min(...scores);
    if (best < -5) return fallback(options?.rejectLowRelevance ? 'low_relevance' : 'weak_evidence');
    if (best - worst < 0.1) return fallback('weak_evidence');
    if (diagnostics) diagnostics.rerankerApplied = true;
    // 相对排名用于区分高分饱和的候选。分差很小时限制调整幅度。
    // 自动摘录可能省略关键人物。仅在弱证据组内部沿用初排，保留有力的次选调整。
    const weak = (s: number) => options?.excerptOnly && s < 0 && best - s >= 1;
    const ranks = scores.map((score, i) => {
      const ahead = scores.filter((x, j) =>
        weak(score) && weak(x) ? items[j]!.score > items[i]!.score : x > score,
      ).length;
      return ahead + 1;
    });
    return { ranks, scale: Math.min(1, (best - worst) / 0.6) };
  } catch {
    return fallback('inference_failed');
  }
}

export function blendPassageScore(initial: number, rank: number, count: number, weight: number) {
  return (1 - weight) * initial + weight * (1 - (rank - 1) / (count - 1));
}

/** 主动记忆检索保留原有权重，不随章节实验调节。 */
export async function rerankPassages(
  query: string,
  items: readonly { score: number; text: string }[],
) {
  const evidence = await rankPassageEvidence(query, items);
  if (!evidence) return null;
  return evidence.ranks.map((rank, i) =>
    blendPassageScore(items[i]!.score, rank, items.length, 0.38 * evidence.scale),
  );
}
