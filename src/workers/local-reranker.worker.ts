import type { EmbeddingBackend, EmbeddingProgressEvent } from 'src/models/embedding';
import { RERANK_QUERY_LIMIT, type RankReply, type RankRequest } from 'src/models/local-reranker';
import { EmbeddingDownloadProgress } from 'src/services/embedding-download-progress';

const MODEL = 'Horizon-Labs/multilingual-reranker-small';
const scope = self as unknown as {
  onmessage: (event: MessageEvent<RankRequest | null>) => void;
  postMessage: (message: RankReply) => void;
};
async function load(backend: EmbeddingBackend) {
  const { env, AutoTokenizer, AutoModelForSequenceClassification } =
    await import('@huggingface/transformers');
  const wasm = env.backends.onnx.wasm;
  if (wasm) {
    wasm.numThreads = 1;
    wasm.proxy = false;
  }
  const webgpu = (
    env.backends.onnx as {
      webgpu?: { powerPreference?: 'low-power' | 'high-performance' };
    }
  )?.webgpu;
  if (webgpu) {
    webgpu.powerPreference = 'low-power';
  }
  const download = new EmbeddingDownloadProgress();
  const progress_callback = (event: EmbeddingProgressEvent) => {
    const percent = download.update(event).aggregatePercent;
    scope.postMessage({ status: 'loading', percent });
  };
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL, { progress_callback });
  const model = await AutoModelForSequenceClassification.from_pretrained(MODEL, {
    dtype: 'q8',
    device: backend,
    progress_callback,
  });
  return {
    backend,
    dispose: () => model.dispose(),
    async predict({ query, passages }: RankRequest) {
      const logits: number[] = [];
      // 每组独立 padding，限制同时驻留的注意力矩阵大小。
      for (let offset = 0; offset < passages.length; offset += 4) {
        const batch = passages.slice(offset, offset + 4);
        const inputs = tokenizer(
          batch.map(() => query.slice(0, RERANK_QUERY_LIMIT)),
          {
            text_pair: batch,
            padding: true,
            truncation: true,
            max_length: 384,
          },
        );
        const output = await model(inputs);
        const scores = Array.from(output.logits.data as Float32Array);
        if (scores.length !== batch.length || !scores.every(Number.isFinite))
          throw Error('Invalid logits');
        logits.push(...scores);
      }
      return logits;
    },
  };
}

let runtime: Awaited<ReturnType<typeof load>> | undefined;
async function run(request: RankRequest | null) {
  const backend = runtime?.backend ?? ('gpu' in navigator ? 'webgpu' : 'wasm');
  try {
    runtime ??= await load(backend);
    const logits = request ? await runtime.predict(request) : undefined;
    scope.postMessage({ status: 'ready', backend, logits });
  } catch (error) {
    if (backend !== 'webgpu') throw error;
    await runtime?.dispose().catch(() => {});
    runtime = await load('wasm');
    const logits = request ? await runtime.predict(request) : undefined;
    scope.postMessage({ status: 'ready', backend: 'wasm', logits });
  }
}
// 页面一次只派发一个任务；关闭时直接终止整个 Worker，释放模型。
scope.onmessage = ({ data }) => {
  void run(data).catch(() => scope.postMessage({ status: 'failed' }));
};
