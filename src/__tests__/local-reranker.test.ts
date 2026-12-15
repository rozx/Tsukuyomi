import './setup';
import { it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useSettingsStore } from '../stores/settings';
import { LocalReranker, rerankPassages } from '../services/local-reranker';
import { setPlatformOverride } from '../utils/platform';
beforeEach(() => {
  setActivePinia(createPinia());
  useSettingsStore().settings.enableLocalEmbedding = true;
});
afterEach(() => {
  LocalReranker.setEnabled(false);
  setPlatformOverride(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const passages = [
  { text: '皇女登场', score: 0.83 },
  { text: '皇女受审', score: 0.71 },
];
it('关闭、移动端和单条候选不分配 Worker', async () => {
  const ctor = vi.fn();
  vi.stubGlobal('Worker', ctor);
  expect(await rerankPassages('受审', passages)).toBeNull();
  setPlatformOverride({ is: { mobile: true } });
  LocalReranker.setEnabled(true);
  expect(await rerankPassages('受审', passages)).toBeNull();
  expect(ctor).not.toHaveBeenCalled();
});
it('融合原分数，按候选位置打分，不因单个相似词永久丢掉低分候选', async () => {
  const predict = vi.spyOn(LocalReranker, 'predict').mockResolvedValue([-4, 3]);
  const scores = await rerankPassages('受审', passages);
  expect(scores![1]).toBeGreaterThan(scores![0]!);
  expect(scores![1]).toBeLessThan(1);
  for (const invalid of [[NaN, 2], [1], [-8, -6], [1, 1.01]]) {
    predict.mockResolvedValue(invalid);
    expect(await rerankPassages('受审', passages)).toBeNull();
  }
  predict.mockRejectedValue(new Error('worker failed'));
  expect(await rerankPassages('受审', passages)).toBeNull();
});
function mockWorker() {
  const terminate = vi.fn();
  const send = vi.fn();
  class FakeWorker {
    terminate = terminate;
    postMessage = send;
    onmessage?: (event: MessageEvent) => void;
  }
  const worker = new FakeWorker();
  vi.stubGlobal(
    'Worker',
    vi.fn(function () {
      return worker;
    }),
  );
  LocalReranker.setEnabled(true);
  expect(send).toHaveBeenCalledWith({ powerPreference: 'low-power' });
  const ready = () =>
    worker.onmessage?.(new MessageEvent('message', { data: { status: 'ready', backend: 'wasm' } }));
  return { terminate, send, ready };
}

it('关闭嵌入后，迟到的查询和预热都不能重启模型，重新开启后保留偏好', async () => {
  const { terminate, send } = mockWorker();
  const settings = useSettingsStore().settings;
  const lateQuery = Promise.resolve().then(() => LocalReranker.predict('迟到', ['a', 'b']));
  settings.enableLocalEmbedding = false;
  LocalReranker.stop();
  expect(terminate).toHaveBeenCalledOnce();
  expect(await lateQuery).toBeNull();
  LocalReranker.warmup();
  expect(send).toHaveBeenCalledTimes(1);
  settings.enableLocalEmbedding = true;
  LocalReranker.warmup();
  expect(send).toHaveBeenCalledTimes(2);
});

it('重排预热只读取已初始化的设置，不提前创建设置仓库', () => {
  const fresh = createPinia();
  setActivePinia(fresh);
  const worker = vi.fn();
  vi.stubGlobal('Worker', worker);
  LocalReranker.setEnabled(true);
  expect(worker).not.toHaveBeenCalled();
  expect(fresh.state.value).not.toHaveProperty('settings');
});

it('总开关关闭操作尚未写入设置时也禁止重启 Worker', async () => {
  const { send } = mockWorker();
  const resume = LocalReranker.suspend();
  try {
    await LocalReranker.predict('查询', ['a', 'b']);
    LocalReranker.warmup();
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    resume();
  }
  LocalReranker.warmup();
  expect(send).toHaveBeenCalledTimes(2);
});

it('冷启动和并发查询即时回退，关闭时中断推理并忽略旧消息', async () => {
  const { terminate, send, ready } = mockWorker();
  expect(await LocalReranker.predict('首次', ['a', 'b'])).toBeNull();
  ready();
  const pending = LocalReranker.predict('q', ['a', 'b']);
  expect(send).toHaveBeenLastCalledWith({ query: 'q', passages: ['a', 'b'] });
  expect(await LocalReranker.predict('并发', ['a', 'b'])).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
  LocalReranker.setEnabled(false);
  expect(await pending).toBeNull();
  expect(terminate).toHaveBeenCalled();
  ready();
  expect(LocalReranker.state.status).toBe('idle');
});

it('推理超时不阻断原搜索，也不在后续每次查询重试', async () => {
  vi.useFakeTimers();
  const { terminate, ready } = mockWorker();
  ready();
  const pending = LocalReranker.predict('q', ['a', 'b']);
  await vi.advanceTimersByTimeAsync(30001);
  expect(await pending).toBeNull();
  expect(LocalReranker.state.status).toBe('failed');
  expect(terminate).toHaveBeenCalledOnce();
  expect(await LocalReranker.predict('q', ['a', 'b'])).toBeNull();
  expect(Worker).toHaveBeenCalledOnce();
});

it('WebGPU 推理出错时释放会话并用 WASM 分批重试原查询', async () => {
  const postMessage = vi.fn();
  const port = { postMessage, onmessage: undefined as undefined | ((e: MessageEvent) => void) };
  vi.stubGlobal('self', port);
  vi.stubGlobal('navigator', { gpu: {} });
  const dispose = vi.fn().mockResolvedValue(undefined);
  const gpu = Object.assign(vi.fn().mockRejectedValue(new Error('GPU device lost')), { dispose });
  const wasm = vi
    .fn()
    .mockResolvedValueOnce({ logits: { data: new Float32Array([1, 2, 3, 4]) } })
    .mockResolvedValueOnce({ logits: { data: new Float32Array([5]) } });
  const webgpuEnv: { powerPreference?: string } = { powerPreference: 'high-performance' };
  const load = vi.fn().mockImplementation(() => {
    expect(webgpuEnv.powerPreference).toBe('low-power');
    return Promise.resolve(load.mock.calls.length === 1 ? gpu : wasm);
  });
  const tokenize = vi.fn();
  vi.doMock('@huggingface/transformers', () => ({
    env: { backends: { onnx: { wasm: {}, webgpu: webgpuEnv } } },
    AutoTokenizer: { from_pretrained: () => Promise.resolve(tokenize) },
    AutoModelForSequenceClassification: { from_pretrained: load },
  }));
  try {
    await import('../workers/local-reranker.worker');
    port.onmessage!(
      new MessageEvent('message', { data: { query: '受审', passages: ['a', 'b', 'c', 'd', 'e'] } }),
    );
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({
        status: 'ready',
        backend: 'wasm',
        logits: [1, 2, 3, 4, 5],
      }),
    );
    expect(webgpuEnv.powerPreference).toBe('low-power');
    expect(dispose).toHaveBeenCalledOnce();
    expect(load.mock.calls.map(([, opts]) => opts.device)).toEqual(['webgpu', 'wasm']);
    expect(tokenize).toHaveBeenLastCalledWith(
      ['受审'],
      expect.objectContaining({ text_pair: ['e'], max_length: 384 }),
    );
  } finally {
    vi.doUnmock('@huggingface/transformers');
  }
});

it('重排 Worker 透传设备级 WebGPU 功耗偏好，切换时仅重启已激活 Worker 且未启用时不启动', async () => {
  const { setWebGpuPowerPreference } = await import('../utils/webgpu-power-preference');
  localStorage.clear();
  const created: Array<{ terminate: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }> =
    [];
  vi.stubGlobal(
    'Worker',
    vi.fn(function () {
      const entry = { terminate: vi.fn(), send: vi.fn() };
      created.push(entry);
      return {
        terminate: entry.terminate,
        postMessage: entry.send,
        onmessage: undefined as undefined | ((e: MessageEvent) => void),
      };
    }),
  );

  // 未启用重排时切换功耗偏好，不得分配 Worker
  setWebGpuPowerPreference('high-performance');
  LocalReranker.applyPowerPreference();
  expect(created).toHaveLength(0);

  // 启用重排后，预热消息携带 high-performance
  LocalReranker.setEnabled(true);
  expect(created).toHaveLength(1);
  expect(created[0]!.send).toHaveBeenCalledWith({ powerPreference: 'high-performance' });

  // 活跃期间切换回 low-power，终止旧 Worker 并以 low-power 重启新 Worker
  setWebGpuPowerPreference('low-power');
  LocalReranker.applyPowerPreference();
  expect(created[0]!.terminate).toHaveBeenCalledOnce();
  expect(created).toHaveLength(2);
  expect(created[1]!.send).toHaveBeenCalledWith({ powerPreference: 'low-power' });

  localStorage.clear();
});

it('local-reranker.worker 收到 high-performance 偏好时写入 ONNX webgpu 配置', async () => {
  vi.resetModules();
  const postMessage = vi.fn();
  const port = { postMessage, onmessage: undefined as undefined | ((e: MessageEvent) => void) };
  vi.stubGlobal('self', port);
  vi.stubGlobal('navigator', { gpu: {} });
  const webgpuEnv: { powerPreference?: string } = { powerPreference: 'low-power' };
  const modelFn = Object.assign(
    vi.fn().mockResolvedValue({ logits: { data: new Float32Array([0.5]) } }),
    { dispose: vi.fn().mockResolvedValue(undefined) },
  );
  const load = vi.fn().mockImplementation(() => {
    expect(webgpuEnv.powerPreference).toBe('high-performance');
    return Promise.resolve(modelFn);
  });
  vi.doMock('@huggingface/transformers', () => ({
    env: { backends: { onnx: { wasm: {}, webgpu: webgpuEnv } } },
    AutoTokenizer: { from_pretrained: () => Promise.resolve(vi.fn()) },
    AutoModelForSequenceClassification: { from_pretrained: load },
  }));
  try {
    await import('../workers/local-reranker.worker');
    port.onmessage!(new MessageEvent('message', { data: { powerPreference: 'high-performance' } }));
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({
        status: 'ready',
        backend: 'webgpu',
        logits: undefined,
      }),
    );
    expect(webgpuEnv.powerPreference).toBe('high-performance');
  } finally {
    vi.doUnmock('@huggingface/transformers');
    vi.resetModules();
  }
});
