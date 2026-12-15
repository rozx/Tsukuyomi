/* eslint-disable @typescript-eslint/require-await */
import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import './setup';
import { createPinia, setActivePinia } from 'pinia';

import { EmbeddingQueue } from 'src/services/embedding-queue';
import { EmbeddingService } from 'src/services/embedding-service';
import * as memoryEmbeddingLookup from 'src/utils/memory-embedding-lookup';
import * as settingsLookup from 'src/utils/settings-lookup';
import { ChapterEmbeddingService } from 'src/services/chapter-embedding-service';
import { useSettingsStore } from 'src/stores/settings';
import type { Memory } from 'src/models/memory';
import { vi } from 'vitest';

function makeMemory(id: string, overrides: Partial<Memory> = {}): Memory {
  const mem: Memory = {
    id,
    bookId: overrides.bookId ?? 'book-1',
    content: overrides.content ?? `content-${id}`,
    summary: overrides.summary ?? `summary-${id}`,
    createdAt: overrides.createdAt ?? 1,
    lastAccessedAt: overrides.lastAccessedAt ?? 1,
  };
  if (overrides.embeddings !== undefined) mem.embeddings = overrides.embeddings;
  if (overrides.embeddingModel !== undefined) mem.embeddingModel = overrides.embeddingModel;
  return mem;
}

async function waitForIdle(timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (EmbeddingQueue.isRunning() || EmbeddingQueue.getProgress().pending > 0) {
    if (Date.now() - start > timeoutMs) throw new Error('queue idle wait timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
  // 再让事件循环跑一圈,确保 progress finalizers 完成
  await new Promise((r) => setTimeout(r, 5));
}

describe('Memory embedding 状态', () => {
  test('无多向量时为 pending，旧单向量不会被识别为 ready', () => {
    expect(memoryEmbeddingLookup.getMemoryEmbeddingStatus(makeMemory('missing'))).toBe('pending');
    const legacy = { ...makeMemory('legacy'), embedding: [1, 0] } as Memory & {
      embedding: number[];
    };
    expect(memoryEmbeddingLookup.getMemoryEmbeddingStatus(legacy)).toBe('pending');
  });

  test('当前模型的多向量为 ready，模型过期则为 stale', () => {
    expect(
      memoryEmbeddingLookup.getMemoryEmbeddingStatus(
        makeMemory('ready', {
          embeddings: [[1, 0]],
          embeddingModel: memoryEmbeddingLookup.MEMORY_EMBEDDING_VERSION,
        }),
      ),
    ).toBe('ready');
    expect(
      memoryEmbeddingLookup.getMemoryEmbeddingStatus(
        makeMemory('stale', { embeddings: [[1, 0]], embeddingModel: 'old-model' }),
      ),
    ).toBe('stale');
  });

  test('长单段记忆（summary 与 content 相同或空正文长摘要）有 1 条当前向量时不被反复判旧', () => {
    const identical = '长文本内容。'.repeat(120); // 720 字，拼起来 > 1200 字，但去重后只产出 1 段
    expect(
      memoryEmbeddingLookup.isMemoryEmbeddingStale(
        makeMemory('same-long', {
          summary: identical,
          content: identical,
          embeddings: [[1, 0]],
          embeddingModel: memoryEmbeddingLookup.MEMORY_EMBEDDING_VERSION,
        }),
      ),
    ).toBe(false);

    const longSummaryOnly = '超长摘要。'.repeat(260); // 1300 字
    expect(
      memoryEmbeddingLookup.isMemoryEmbeddingStale(
        makeMemory('summary-only-long', {
          summary: longSummaryOnly,
          content: '',
          embeddings: [[1, 0]],
          embeddingModel: memoryEmbeddingLookup.MEMORY_EMBEDDING_VERSION,
        }),
      ),
    ).toBe(false);

    // 真正产出多段的长记忆只有 1 条向量时仍判 stale
    expect(
      memoryEmbeddingLookup.isMemoryEmbeddingStale(
        makeMemory('multi-seg-long', {
          summary: '简短摘要',
          content: '不同正文内容。'.repeat(220),
          embeddings: [[1, 0]],
          embeddingModel: memoryEmbeddingLookup.MEMORY_EMBEDDING_VERSION,
        }),
      ),
    ).toBe(true);
  });
});

describe('EmbeddingQueue - 入队与批处理', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // 总开关默认为 false,测试默认打开以复用既有断言
    useSettingsStore().settings.enableLocalEmbedding = true;
    // eq 通过 settings-lookup 叶子读总开关,让它透传 store 当前值
    spyOn(settingsLookup, 'readEnableLocalEmbeddingFromDB').mockImplementation(
      async () => useSettingsStore().settings.enableLocalEmbedding,
    );
    EmbeddingQueue.__resetForTesting();
    // 默认让 service "已就绪"
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    spyOn(EmbeddingService, 'init').mockResolvedValue(undefined);
  });

  afterEach(() => {
    EmbeddingQueue.__resetForTesting();
    mock.restore();
  });

  for (const kind of ['chapter', 'memory'] as const) {
    test(`Worker 不可用时保留当前及后续 ${kind} 任务，恢复后可继续`, async () => {
      let ready = true;
      spyOn(EmbeddingService, 'isReady').mockImplementation(() => ready);
      spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id) =>
        makeMemory(id),
      );
      const update = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(
        true,
      );
      const chapter = spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(
        async () => {
          ready = false;
          throw new Error('worker stopped');
        },
      );
      const embed = spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts) => {
        ready = false;
        return texts.map(() => null);
      });
      if (kind === 'chapter') {
        EmbeddingQueue.enqueueChapter('a', 'book-1');
        EmbeddingQueue.enqueueChapter('b', 'book-1');
      } else {
        EmbeddingQueue.enqueueMemory('a', 'book-1');
        EmbeddingQueue.enqueueMemory('b', 'book-1');
      }
      await vi.waitFor(() => expect(ready).toBe(false));
      await vi.waitFor(() => expect(EmbeddingQueue.isRunning()).toBe(false));
      expect(EmbeddingQueue.getProgress().pending).toBe(2);
      expect(EmbeddingQueue.getProgress().completed).toBe(0);
      expect(update).not.toHaveBeenCalled();
      ready = true;
      chapter.mockResolvedValue(true);
      embed.mockImplementation(async (texts) => texts.map(() => new Float32Array([1, 0])));
      EmbeddingQueue.tryResume();
      await waitForIdle();
      expect(EmbeddingQueue.getProgress().pending).toBe(0);
    });

    test(`Worker 已快速恢复时，旧 ${kind} 批次仍需重试而非误计完成`, async () => {
      const processed: number[] = [];
      const off = EmbeddingQueue.addEventListener('idle', (event) => {
        processed.push((event.detail as { totalProcessed: number }).totalProcessed);
      });
      spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id) =>
        makeMemory(id),
      );
      const update = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(
        true,
      );
      // reload 会派发生命周期事件；isReady 模拟已恢复，不能仅凭 catch 时的状态判断。
      const chapter = spyOn(ChapterEmbeddingService, 'embedChapter')
        .mockImplementationOnce(async () => {
          await EmbeddingService.reload();
          throw new Error('旧 Worker 请求已取消');
        })
        .mockResolvedValue(true);
      const embed = spyOn(EmbeddingService, 'embedBatch')
        .mockImplementationOnce(async (texts) => {
          await EmbeddingService.reload();
          return texts.map(() => null);
        })
        .mockImplementation(async (texts) => texts.map(() => new Float32Array([1, 0])));
      if (kind === 'chapter') EmbeddingQueue.enqueueChapter('a', 'book-1');
      else EmbeddingQueue.enqueueMemory('a', 'book-1');
      await waitForIdle();
      off();
      expect(kind === 'chapter' ? chapter : embed).toHaveBeenCalledTimes(2);
      expect(processed).toEqual([1]);
      if (kind === 'memory') expect(update).toHaveBeenCalledTimes(1);
    });
  }

  test('enqueue 单条后自动处理并写回 embeddings', async () => {
    const memoryA = makeMemory('a');
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue(memoryA);
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(
      true,
    );
    spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([
      new Float32Array([0.1, 0.2]),
      new Float32Array([0.3, 0.4]),
    ]);

    EmbeddingQueue.enqueue('a');
    await waitForIdle();

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const call = updateSpy.mock.calls[0]!;
    expect(call[0]).toBe('a');
    const embeddings = call[1];
    expect(embeddings).toHaveLength(2);
    expect(embeddings[0]![0]).toBeCloseTo(0.1, 5);
    expect(embeddings[0]![1]).toBeCloseTo(0.2, 5);
    expect(call[2]).toBe(memoryEmbeddingLookup.MEMORY_EMBEDDING_VERSION);
  });

  test('记忆摘要与正文分别嵌入，摘要不会被正文稀释', async () => {
    const memory = makeMemory('summary-anchor', {
      summary: '角色关系摘要',
      content: '这里是正文内容',
    });
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue(memory);
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    const embedSpy = spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([
      new Float32Array([1, 0]),
      new Float32Array([0, 1]),
    ]);

    EmbeddingQueue.enqueue(memory.id);
    await waitForIdle();

    expect(embedSpy).toHaveBeenCalledTimes(1);
    expect(embedSpy.mock.calls[0]?.[0]).toEqual(['角色关系摘要', '这里是正文内容']);
  });

  test('长记忆按短段嵌入并把全部向量聚合写回', async () => {
    const content = Array.from(
      { length: 18 },
      (_, index) => `第 ${index + 1} 段：${'长文本内容。'.repeat(90)}`,
    ).join('\n');
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue(
      makeMemory('long-memory', { summary: '长记忆摘要', content }),
    );
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(
      true,
    );
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => texts.map((_, index) => new Float32Array([index + 1, index + 2])),
    );

    EmbeddingQueue.enqueue('long-memory');
    await waitForIdle();

    const embeddedTexts = embedBatchSpy.mock.calls.flatMap((call) => call[0] as string[]);
    expect(embeddedTexts.length).toBeGreaterThan(1);
    expect(embeddedTexts.length).toBeLessThanOrEqual(12);
    expect(embeddedTexts.every((text) => text.length <= 1200)).toBe(true);
    expect(embedBatchSpy.mock.calls.every((call) => (call[0] as string[]).length <= 8)).toBe(true);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const persistedEmbeddings = (
      updateSpy.mock.calls[0] as unknown as [string, number[][], string]
    )[1];
    expect(persistedEmbeddings).toHaveLength(embeddedTexts.length);
    expect(persistedEmbeddings[0]).toEqual([1, 2]);
  });

  test('重复 enqueue 同一 id 不会重复处理', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue(makeMemory('a'));
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(
      true,
    );
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) =>
      texts.map(() => new Float32Array([0.5])),
    );

    EmbeddingQueue.enqueue('a');
    EmbeddingQueue.enqueue('a');
    EmbeddingQueue.enqueue('a');
    await waitForIdle();

    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  test('按 BATCH_SIZE 切片处理', async () => {
    // 每条记忆的摘要与正文各一个 segment：10 条 → 20 个 jobs → 3 批(8 + 8 + 4)
    const ids = Array.from({ length: 10 }, (_, i) => `m${i}`);
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);

    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => texts.map(() => new Float32Array([0.1])),
    );

    for (const id of ids) EmbeddingQueue.enqueue(id);
    await waitForIdle();

    expect(embedBatchSpy).toHaveBeenCalledTimes(3);
    expect((embedBatchSpy.mock.calls[0]?.[0] as string[]).length).toBe(8);
    expect((embedBatchSpy.mock.calls[1]?.[0] as string[]).length).toBe(8);
    expect((embedBatchSpy.mock.calls[2]?.[0] as string[]).length).toBe(4);
  });

  test('总开关在处理过程中被关闭时:当前批次完成后立即停,剩余 pending 保留', async () => {
    useSettingsStore().settings.enableLocalEmbedding = true;
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);

    // 第一批 memory 的 embedBatch 在返回前把总开关关闭。两个 chapter 在它之后入队,
    // 应该被循环里新增的"每轮重读开关"守卫挡下,不会进入处理。
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => {
        useSettingsStore().settings.enableLocalEmbedding = false;
        return texts.map(() => new Float32Array([0.1]));
      },
    );
    const embedChapterSpy = spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);

    EmbeddingQueue.enqueueMemory('a');
    EmbeddingQueue.enqueueChapter('ch-1');
    EmbeddingQueue.enqueueChapter('ch-2');

    // 等待 run() 结束(processing 回到 false)。pending 不会清空,所以不能用 waitForIdle
    const start = Date.now();
    while (EmbeddingQueue.isRunning()) {
      if (Date.now() - start > 2000) throw new Error('run did not stop');
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 5)); // 让 finalizer 跑一圈

    // 第一批(memory 'a')完成了;循环里的守卫生效,章节批一个都没启动
    expect(embedBatchSpy).toHaveBeenCalledTimes(1);
    expect(embedChapterSpy).not.toHaveBeenCalled();
    // 两个 chapter 仍在 pending 里等用户重新开启
    expect(EmbeddingQueue.getProgress().breakdown.chapter.pending).toBe(2);
  });

  test('tryResume 在重新开启后消费之前被停下的 pending', async () => {
    // 关闭状态下入队两条,确认不处理
    useSettingsStore().settings.enableLocalEmbedding = false;
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => texts.map(() => new Float32Array([0.1])),
    );

    EmbeddingQueue.enqueueMemory('m1');
    EmbeddingQueue.enqueueMemory('m2');
    await new Promise((r) => setTimeout(r, 20));
    expect(embedBatchSpy).not.toHaveBeenCalled();
    expect(EmbeddingQueue.getProgress().pending).toBe(2);

    // 重新开启 + tryResume → 之前积压的 pending 自动消费
    useSettingsStore().settings.enableLocalEmbedding = true;
    EmbeddingQueue.tryResume();
    await waitForIdle();

    expect(embedBatchSpy).toHaveBeenCalledTimes(1);
    expect((embedBatchSpy.mock.calls[0]?.[0] as string[]).length).toBe(4);
    expect(EmbeddingQueue.getProgress().pending).toBe(0);
  });

  test('总开关关闭时:不处理 pending,也不调用 embedBatch', async () => {
    useSettingsStore().settings.enableLocalEmbedding = false;
    const getMemSpy = spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue(
      makeMemory('a'),
    );
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([
      new Float32Array([0.1]),
    ]);

    EmbeddingQueue.enqueue('a');
    // 给 scheduleRun 一点时间(microtask + 若干 tick)
    await new Promise((r) => setTimeout(r, 30));

    // 总电源关,run 直接退出 → 依赖服务链一个都不该被调用
    expect(embedBatchSpy).not.toHaveBeenCalled();
    expect(getMemSpy).not.toHaveBeenCalled();
    // pending 保留,等用户开总开关后再 resume/scheduleRun 消费
    expect(EmbeddingQueue.getProgress().pending).toBe(1);
  });

  test('cancel 从 pending 中移除并使进度前进', async () => {
    // 阻塞 embedBatch,让队列保持运行中
    let release!: () => void;
    const block = new Promise<void>((r) => {
      release = r;
    });
    let markEmbedStarted!: () => void;
    const embedStarted = new Promise<void>((r) => {
      markEmbedStarted = r;
    });
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) => {
      markEmbedStarted();
      await block;
      return texts.map(() => new Float32Array([0.1]));
    });

    // 入队 12 条(8 会被第一个批次抓走,剩 4 在 pending)
    for (let i = 0; i < 12; i++) EmbeddingQueue.enqueue(`m${i}`);

    // 等待首批确实从 pending 取走并进入 embedBatch
    await embedStarted;
    expect(EmbeddingQueue.getProgress().pending).toBe(4);

    EmbeddingQueue.cancel('m10');
    expect(EmbeddingQueue.getProgress().pending).toBe(3);

    // 放开阻塞,让队列收尾
    release();
    await waitForIdle();
  });

  test('pause 阻止新批次启动,resume 恢复处理', async () => {
    const ids = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'];
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => texts.map(() => new Float32Array([0.1])),
    );

    // 先暂停,再入队,run 应不被调度
    EmbeddingQueue.pause();
    for (const id of ids) EmbeddingQueue.enqueue(id);

    await new Promise((r) => setTimeout(r, 20));
    expect(embedBatchSpy).toHaveBeenCalledTimes(0);
    expect(EmbeddingQueue.getProgress().pending).toBe(10);

    // resume 后应自动启动处理
    EmbeddingQueue.resume();
    await waitForIdle();
    expect(embedBatchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  test('单批失败时继续下一批,不中断队列', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `m${i}`);
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);

    let call = 0;
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => {
        call += 1;
        if (call === 1) throw new Error('first batch crashed');
        return texts.map(() => new Float32Array([0.1]));
      },
    );

    let errorCount = 0;
    const off = EmbeddingQueue.addEventListener('error', () => {
      errorCount += 1;
    });

    for (const id of ids) EmbeddingQueue.enqueue(id);
    await waitForIdle();
    off();

    expect(errorCount).toBe(1);
    // 两批都被尝试处理
    expect(embedBatchSpy.mock.calls.length).toBe(2);
    // completed 应覆盖全部 10 条(失败的也计入进度)
    // 注意:处理完成后 completed 会被 reset,所以用入队数 vs 处理调用数
  });

  test('进度事件包含 total/completed/pending 字段', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([new Float32Array([0.1])]);

    const snapshots: Array<ReturnType<typeof EmbeddingQueue.getProgress>> = [];
    const off = EmbeddingQueue.addEventListener('progress', (e) => {
      snapshots.push(e.detail as ReturnType<typeof EmbeddingQueue.getProgress>);
    });

    EmbeddingQueue.enqueue('m1');
    await waitForIdle();
    off();

    expect(snapshots.length).toBeGreaterThan(0);
    const first = snapshots[0]!;
    expect(first).toHaveProperty('total');
    expect(first).toHaveProperty('completed');
    expect(first).toHaveProperty('pending');
    expect(first).toHaveProperty('running');
    expect(first).toHaveProperty('paused');
  });

  test('enqueueBacklog 只入队需要嵌入的记忆', async () => {
    const memories = [
      makeMemory('ok', {
        embeddings: [[0.1, 0.2]],
        embeddingModel: memoryEmbeddingLookup.MEMORY_EMBEDDING_VERSION,
      }),
      makeMemory('missing'),
      makeMemory('stale', {
        embeddings: [[0.3]],
        embeddingModel: 'old-model@128',
      }),
    ];
    spyOn(memoryEmbeddingLookup, 'getAllBookMemoriesFromDB').mockResolvedValue(memories);
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(
      async (id: string) => memories.find((m) => m.id === id) ?? null,
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => texts.map(() => new Float32Array([0.5])),
    );

    const added = await EmbeddingQueue.enqueueBacklog('book-1');
    expect(added).toBe(2);
    await waitForIdle();

    // 只有 missing 和 stale 被送进 embedBatch；每条各含摘要与正文两个 segment。
    const callTexts = (embedBatchSpy.mock.calls[0]?.[0] as string[]) ?? [];
    expect(callTexts).toHaveLength(4);
  });

  test('enqueueBacklog 会升级只有旧单向量的长记忆', async () => {
    const legacyLongMemory = {
      ...makeMemory('legacy-long', {
        content: '旧版长记忆。'.repeat(220),
        embeddingModel: memoryEmbeddingLookup.MEMORY_EMBEDDING_VERSION,
      }),
      embedding: [0.1, 0.2],
    } as Memory & { embedding: number[] };
    spyOn(memoryEmbeddingLookup, 'getAllBookMemoriesFromDB').mockResolvedValue([legacyLongMemory]);
    EmbeddingQueue.pause();

    const added = await EmbeddingQueue.enqueueBacklog('book-1');

    expect(added).toBe(1);
    expect(EmbeddingQueue.getProgress().breakdown.memory.pending).toBe(1);
  });

  test('EmbeddingService 未就绪时清空处理但保留 pending', async () => {
    (
      EmbeddingService.isReady as unknown as { mockReturnValue: (v: boolean) => void }
    ).mockReturnValue(false);
    (
      EmbeddingService.init as unknown as { mockResolvedValue: (v: unknown) => void }
    ).mockResolvedValue(undefined);

    EmbeddingQueue.enqueue('a');
    // 等待 run() 完成其未就绪分支
    await new Promise((r) => setTimeout(r, 20));

    expect(EmbeddingQueue.isRunning()).toBe(false);
    // pending 仍保留,等下次 service 就绪再处理
    expect(EmbeddingQueue.getProgress().pending).toBe(1);
  });
});

describe('EmbeddingQueue - chapter kind', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useSettingsStore().settings.enableLocalEmbedding = true;
    EmbeddingQueue.__resetForTesting();
    // 该 describe 不依赖总开关的切换,默认启用
    spyOn(settingsLookup, 'readEnableLocalEmbeddingFromDB').mockResolvedValue(true);
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    spyOn(EmbeddingService, 'init').mockResolvedValue(undefined);
  });

  afterEach(() => {
    EmbeddingQueue.__resetForTesting();
    mock.restore();
  });

  test('enqueueChapter 入队后调用 ChapterEmbeddingService.embedChapter', async () => {
    const embedSpy = spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);

    EmbeddingQueue.enqueueChapter('ch-1');
    await waitForIdle();

    expect(embedSpy).toHaveBeenCalledTimes(1);
    expect(embedSpy.mock.calls[0]?.[0]).toBe('ch-1');
  });

  test('章节批次暂停时保留任务且不记为完成，继续后重新执行', async () => {
    const paused = Promise.withResolvers<void>();
    let calls = 0;
    const embed = spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(
      async (_chapterId, shouldContinue) => {
        calls += 1;
        if (calls === 1) {
          EmbeddingQueue.pause();
          expect(await shouldContinue!()).toBe(false);
          paused.resolve();
          return false;
        }
        return true;
      },
    );
    EmbeddingQueue.enqueueChapter('paused-chapter', 'book-1');
    await paused.promise;
    while (EmbeddingQueue.isRunning()) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(EmbeddingQueue.getProgress().breakdown.chapter).toMatchObject({
      pending: 1,
      completed: 0,
    });
    EmbeddingQueue.resume();
    await waitForIdle();
    expect(embed).toHaveBeenCalledTimes(2);
  });

  test('重复 enqueueChapter 同一 id 不会重复处理', async () => {
    const embedSpy = spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);

    EmbeddingQueue.enqueueChapter('ch-dup');
    EmbeddingQueue.enqueueChapter('ch-dup');
    EmbeddingQueue.enqueueChapter('ch-dup');
    await waitForIdle();

    expect(embedSpy).toHaveBeenCalledTimes(1);
  });

  test('cancelChapter 从 pending 中移除', async () => {
    // 阻塞 embedChapter 让队列保持运行
    let release!: () => void;
    const block = new Promise<void>((r) => {
      release = r;
    });
    let markEmbedStarted!: () => void;
    const embedStarted = new Promise<void>((r) => {
      markEmbedStarted = r;
    });
    spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(async () => {
      markEmbedStarted();
      await block;
      return true;
    });

    EmbeddingQueue.enqueueChapter('ch-0');
    EmbeddingQueue.enqueueChapter('ch-1');
    EmbeddingQueue.enqueueChapter('ch-2');

    await embedStarted;
    // ch-0 被取走正在处理,ch-1 / ch-2 在 pending
    expect(EmbeddingQueue.getProgress().breakdown.chapter.pending).toBe(2);

    EmbeddingQueue.cancelChapter('ch-1');
    expect(EmbeddingQueue.getProgress().breakdown.chapter.pending).toBe(1);

    release();
    await waitForIdle();
  });

  test('chapter 与 memory 混合入队时 memory 合批,chapter 单独处理', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([
      new Float32Array([0.1]),
    ]);
    const embedChapterSpy = spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);

    // chapter 在前,memory 在后,memory 应独立合批
    EmbeddingQueue.enqueueChapter('ch-A');
    EmbeddingQueue.enqueueMemory('m1');
    EmbeddingQueue.enqueueMemory('m2');
    EmbeddingQueue.enqueueChapter('ch-B');
    EmbeddingQueue.enqueueMemory('m3');

    await waitForIdle();

    // chapter 各处理一次(两次)
    expect(embedChapterSpy).toHaveBeenCalledTimes(2);
    // memory 之间被合批,而 ch-B 隔开第一批和第三批:ch-A → [m1,m2] → ch-B → [m3]
    expect(embedBatchSpy).toHaveBeenCalledTimes(2);
    expect((embedBatchSpy.mock.calls[0]?.[0] as string[]).length).toBe(4);
    expect((embedBatchSpy.mock.calls[1]?.[0] as string[]).length).toBe(2);
  });

  test('breakdown 字段分别统计 memory / chapter', async () => {
    // 阻塞两类处理
    let release!: () => void;
    const block = new Promise<void>((r) => {
      release = r;
    });
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) => {
      await block;
      return texts.map(() => new Float32Array([0.1]));
    });
    spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(async () => {
      await block;
      return true;
    });

    EmbeddingQueue.enqueueMemory('m1');
    EmbeddingQueue.enqueueMemory('m2');
    EmbeddingQueue.enqueueChapter('ch-1');
    EmbeddingQueue.enqueueChapter('ch-2');

    const progress = EmbeddingQueue.getProgress();
    expect(progress.breakdown.memory.total).toBe(2);
    expect(progress.breakdown.chapter.total).toBe(2);
    expect(progress.breakdown.memory.pending + progress.breakdown.chapter.pending).toBe(4);

    release();
    await waitForIdle();
  });

  test('enqueueChapterBacklog 只入队需要嵌入的章节', async () => {
    spyOn(ChapterEmbeddingService, 'findChaptersNeedingEmbedding').mockResolvedValue([
      'ch-need-1',
      'ch-need-2',
    ]);
    const embedSpy = spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);

    const added = await EmbeddingQueue.enqueueChapterBacklog('book-1');
    expect(added).toBe(2);
    await waitForIdle();

    expect(embedSpy).toHaveBeenCalledTimes(2);
    const calledIds = (embedSpy.mock.calls.map((c) => c[0]) as string[]).sort();
    expect(calledIds).toEqual(['ch-need-1', 'ch-need-2']);
  });

  test('enqueueChapterBacklog 已在 pending 中的 id 不重复入队', async () => {
    spyOn(ChapterEmbeddingService, 'findChaptersNeedingEmbedding').mockResolvedValue([
      'ch-A',
      'ch-B',
    ]);
    spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);

    // 先暂停队列,手动入队 ch-A,此时 ch-A 在 pending 中
    EmbeddingQueue.pause();
    EmbeddingQueue.enqueueChapter('ch-A');
    expect(EmbeddingQueue.getProgress().breakdown.chapter.pending).toBe(1);

    // backlog 扫描发现 ch-A 已在 pending,只应新增 ch-B
    const added = await EmbeddingQueue.enqueueChapterBacklog('book-1');
    expect(added).toBe(1);
    expect(EmbeddingQueue.getProgress().breakdown.chapter.pending).toBe(2);

    EmbeddingQueue.resume();
    await waitForIdle();
  });

  test('不同 bookId 的 memory 不会合批', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) => {
      // m1,m2 属于 book-1;m3,m4 属于 book-2
      const bookId = id === 'm1' || id === 'm2' ? 'book-1' : 'book-2';
      return makeMemory(id, { bookId });
    });
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => texts.map(() => new Float32Array([0.1])),
    );

    // 交叉入队 —— 应被切成两批(book-1 的 [m1,m2] 和 book-2 的 [m3,m4])
    EmbeddingQueue.enqueueMemory('m1');
    EmbeddingQueue.enqueueMemory('m2');
    EmbeddingQueue.enqueueMemory('m3');
    EmbeddingQueue.enqueueMemory('m4');

    await waitForIdle();

    // 两批,每批各自包含同书两条记忆的摘要与正文。
    expect(embedBatchSpy).toHaveBeenCalledTimes(2);
    const batch1 = embedBatchSpy.mock.calls[0]?.[0] as string[];
    const batch2 = embedBatchSpy.mock.calls[1]?.[0] as string[];
    expect(batch1.length).toBe(4);
    expect(batch2.length).toBe(4);
  });

  test('enqueue 传入 bookId 后 currentTask 暴露该 bookId', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue(
      makeMemory('m1', { bookId: 'book-X' }),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);

    let releaseBatch!: () => void;
    const block = new Promise<void>((r) => {
      releaseBatch = r;
    });
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) => {
      await block;
      return texts.map(() => new Float32Array([0.1]));
    });

    const seenTasks: Array<{ bookId: string | null; kind: string }> = [];
    const off = EmbeddingQueue.addEventListener('progress', (e) => {
      const task = (e.detail as { currentTask?: { bookId: string | null; kind: string } })
        ?.currentTask;
      if (task) seenTasks.push({ bookId: task.bookId, kind: task.kind });
    });

    EmbeddingQueue.enqueueMemory('m1', 'book-X');
    // 等调度跑起来
    await new Promise((r) => setTimeout(r, 20));

    expect(seenTasks.length).toBeGreaterThan(0);
    expect(seenTasks[0]!.bookId).toBe('book-X');
    expect(seenTasks[0]!.kind).toBe('memory');

    releaseBatch();
    await waitForIdle();
    off();

    // 队列空后 currentTask 应被清空
    expect(EmbeddingQueue.getProgress().currentTask).toBeNull();
  });

  test('chapter 批失败不影响后续队列', async () => {
    spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(async (id: string) => {
      if (id === 'ch-bad') throw new Error('boom');
      return true;
    });

    let errorCount = 0;
    const off = EmbeddingQueue.addEventListener('error', () => {
      errorCount += 1;
    });

    EmbeddingQueue.enqueueChapter('ch-bad');
    EmbeddingQueue.enqueueChapter('ch-good');
    await waitForIdle();
    off();

    expect(errorCount).toBe(1);
    // 两个 chapter 都被尝试处理
    expect(EmbeddingQueue.getProgress().pending).toBe(0);
  });
});

describe('EmbeddingQueue - applySyncGate', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useSettingsStore().settings.enableLocalEmbedding = true;
    spyOn(settingsLookup, 'readEnableLocalEmbeddingFromDB').mockImplementation(
      async () => useSettingsStore().settings.enableLocalEmbedding,
    );
    EmbeddingQueue.__resetForTesting();
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    spyOn(EmbeddingService, 'init').mockResolvedValue(undefined);
  });

  afterEach(() => {
    EmbeddingQueue.__resetForTesting();
    mock.restore();
  });

  test('gate 挂起时阻止新批次启动，gate 释放后自动恢复', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    const embedBatchSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation(
      async (texts: string[]) => texts.map(() => new Float32Array([0.1])),
    );

    EmbeddingQueue.applySyncGate(true);
    for (let i = 0; i < 4; i++) EmbeddingQueue.enqueue(`m${i}`);

    await new Promise((r) => setTimeout(r, 20));
    expect(embedBatchSpy).toHaveBeenCalledTimes(0);
    expect(EmbeddingQueue.isPaused()).toBe(true);

    EmbeddingQueue.applySyncGate(false);
    await waitForIdle();
    expect(embedBatchSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(EmbeddingQueue.isPaused()).toBe(false);
  });

  test('gate 释放不会解除用户主动点击的 pause', async () => {
    EmbeddingQueue.pause();
    expect(EmbeddingQueue.isPaused()).toBe(true);

    // 用户已经手动 pause，gate 再次请求 pause 是 no-op
    EmbeddingQueue.applySyncGate(true);
    expect(EmbeddingQueue.isPaused()).toBe(true);

    // gate 释放时不能把用户的 pause 一起清掉
    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.isPaused()).toBe(true);
  });

  test('推理中途 gate 生效时不写入记忆向量，批次重新入队并在 gate 释放后重算', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(
      true,
    );
    let releaseInference: (() => void) | undefined;
    const inferenceStarted = new Promise<void>((started) => {
      spyOn(EmbeddingService, 'embedBatch').mockImplementationOnce(async (texts: string[]) => {
        started();
        await new Promise<void>((resolve) => (releaseInference = resolve));
        return texts.map(() => new Float32Array([0.1]));
      });
    });

    EmbeddingQueue.enqueue('m-inflight');
    await inferenceStarted;

    EmbeddingQueue.applySyncGate(true);
    releaseInference!();
    await new Promise((r) => setTimeout(r, 20));

    expect(updateSpy).not.toHaveBeenCalled();
    expect(EmbeddingQueue.getProgress().pending).toBe(1);

    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) =>
      texts.map(() => new Float32Array([0.2])),
    );
    EmbeddingQueue.applySyncGate(false);
    await waitForIdle();
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  test('持久化阶段 gate 生效时停止写入剩余记忆，并把未写入的条目重新入队', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) =>
      texts.map(() => new Float32Array([0.1])),
    );
    const written: string[] = [];
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockImplementation(
      async (id: string) => {
        written.push(id);
        // 第一条写入期间同步开始
        if (written.length === 1) EmbeddingQueue.applySyncGate(true);
        return true;
      },
    );

    EmbeddingQueue.applySyncGate(true);
    EmbeddingQueue.enqueue('w1', 'book-1');
    EmbeddingQueue.enqueue('w2', 'book-1');
    EmbeddingQueue.applySyncGate(false);
    await new Promise((r) => setTimeout(r, 30));

    expect(written).toEqual(['w1']);
    expect(EmbeddingQueue.getProgress().pending).toBe(1);

    updateSpy.mockImplementation(async (id: string) => {
      written.push(id);
      return true;
    });
    EmbeddingQueue.applySyncGate(false);
    await waitForIdle();
    expect(written).toEqual(['w1', 'w2']);
  });

  test('写入时传入计算向量所用的正文与摘要，内容已变化未写入则重新入队', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) =>
      texts.map(() => new Float32Array([0.1])),
    );
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB')
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);

    EmbeddingQueue.enqueue('m-race', 'book-1');
    await waitForIdle();

    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(updateSpy).toHaveBeenCalledWith('m-race', expect.anything(), expect.any(String), {
      content: 'content-m-race',
      summary: 'summary-m-race',
    });
  });

  test('gate 挂起期间手动 resume 不能绕过 gate', () => {
    EmbeddingQueue.applySyncGate(true);
    expect(EmbeddingQueue.getProgress().syncGated).toBe(true);

    EmbeddingQueue.resume();
    expect(EmbeddingQueue.isPaused()).toBe(true);
    expect(EmbeddingQueue.getProgress().syncGated).toBe(true);

    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.isPaused()).toBe(false);
    expect(EmbeddingQueue.getProgress().syncGated).toBe(false);
  });

  test('gate 挂起期间手动 pause 在 gate 释放后保留', () => {
    EmbeddingQueue.applySyncGate(true);
    EmbeddingQueue.pause();

    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.isPaused()).toBe(true);
    expect(EmbeddingQueue.getProgress().syncGated).toBe(false);
  });

  test('gate 期间先 pause 再 resume，仍不能绕过 gate', () => {
    EmbeddingQueue.applySyncGate(true);
    EmbeddingQueue.pause();
    EmbeddingQueue.resume();

    expect(EmbeddingQueue.isPaused()).toBe(true);
    expect(EmbeddingQueue.getProgress().syncGated).toBe(true);

    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.isPaused()).toBe(false);
  });

  test('用户已暂停时 gate 生效，同步期间 resume 仍被 gate 拦住', () => {
    EmbeddingQueue.pause();
    EmbeddingQueue.applySyncGate(true);
    expect(EmbeddingQueue.getProgress().syncGated).toBe(true);

    EmbeddingQueue.resume();
    expect(EmbeddingQueue.isPaused()).toBe(true);

    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.isPaused()).toBe(false);
    expect(EmbeddingQueue.getProgress().syncGated).toBe(false);
  });

  test('进度单独报告用户暂停：与同步闸门互不覆盖', () => {
    expect(EmbeddingQueue.getProgress().userPaused).toBe(false);
    EmbeddingQueue.applySyncGate(true);
    expect(EmbeddingQueue.getProgress()).toMatchObject({ paused: true, userPaused: false });

    EmbeddingQueue.pause();
    expect(EmbeddingQueue.getProgress()).toMatchObject({ syncGated: true, userPaused: true });

    EmbeddingQueue.resume();
    expect(EmbeddingQueue.getProgress()).toMatchObject({ paused: true, userPaused: false });

    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.getProgress()).toMatchObject({ paused: false, userPaused: false });
  });

  test('gate 重复释放幂等', () => {
    EmbeddingQueue.applySyncGate(true);
    expect(EmbeddingQueue.isPaused()).toBe(true);

    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.isPaused()).toBe(false);

    EmbeddingQueue.applySyncGate(false);
    expect(EmbeddingQueue.isPaused()).toBe(false);
  });

  test('单条 memory 持久化偶发失败时会重新入队重试', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockResolvedValue(
      makeMemory('mem-retry-1'),
    );
    spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([
      new Float32Array([1, 0]),
      new Float32Array([0, 1]),
    ]);
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB')
      .mockRejectedValueOnce(new Error('transient IDB error'))
      .mockResolvedValueOnce(true);

    EmbeddingQueue.enqueueMemory('mem-retry-1', 'book-1');
    await waitForIdle();
    expect(updateSpy).toHaveBeenCalledTimes(2);
  });
});

describe('EmbeddingQueue - 守恒计数、inFlight 去重、分类型 ETA 与协调', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useSettingsStore().settings.enableLocalEmbedding = true;
    spyOn(settingsLookup, 'readEnableLocalEmbeddingFromDB').mockImplementation(
      async () => useSettingsStore().settings.enableLocalEmbedding,
    );
    EmbeddingQueue.__resetForTesting();
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    spyOn(EmbeddingService, 'init').mockResolvedValue(undefined);
  });

  afterEach(() => {
    EmbeddingQueue.__resetForTesting();
    vi.unstubAllGlobals();
    mock.restore();
  });

  test('运行期间 total === completed + failed + inFlight + pending 且最后一项 remaining 不提前归零', async () => {
    let release!: () => void;
    const block = new Promise<void>((r) => {
      release = r;
    });
    const started = new Promise<void>((resolve) => {
      spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(async () => {
        resolve();
        await block;
        return true;
      });
    });

    EmbeddingQueue.enqueueChapter('ch-only', 'book-1');
    await started;

    const mid = EmbeddingQueue.getProgress();
    expect(mid.pending).toBe(0);
    expect(mid.inFlight).toBe(1);
    expect(mid.remaining).toBe(1);
    expect(mid.total).toBe(1);
    expect(mid.completed + mid.failed + mid.inFlight + mid.pending).toBe(mid.total);
    expect(mid.breakdown.chapter).toEqual({
      total: 1,
      completed: 0,
      failed: 0,
      inFlight: 1,
      pending: 0,
      remaining: 1,
    });

    release();
    await waitForIdle();
    const after = EmbeddingQueue.getProgress();
    expect(after.remaining).toBe(0);
    expect(after.inFlight).toBe(0);
    expect(after.total).toBe(0);
  });

  test('inFlight 去重：backlog 扫描不重复入队正在执行的项；主动标脏/强制重建合并为至多一次后续执行', async () => {
    let releaseFirst!: () => void;
    const firstBlock = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let callCount = 0;
    const forceFlags: boolean[] = [];
    const firstStarted = new Promise<void>((resolve) => {
      spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(
        async (_id, _shouldContinue, options) => {
          callCount += 1;
          forceFlags.push(Boolean(options?.force));
          if (callCount === 1) {
            resolve();
            await firstBlock;
          }
          return true;
        },
      );
    });
    spyOn(ChapterEmbeddingService, 'findChaptersNeedingEmbedding').mockResolvedValue(['ch-1']);

    EmbeddingQueue.enqueueChapter('ch-1', 'book-1');
    await firstStarted;

    // 1. 执行期间 backlog 扫描命中同一章 → 忽略，不重复入队
    const backlogAdded = await EmbeddingQueue.enqueueChapterBacklog('book-1');
    expect(backlogAdded).toBe(0);
    expect(EmbeddingQueue.getProgress().pending).toBe(0);
    expect(EmbeddingQueue.getProgress().total).toBe(1);

    // 2. 执行期间多次主动标脏 + 强制重建 → 合并为 1 次后续重算且保留 force: true
    EmbeddingQueue.enqueueChapter('ch-1', 'book-1');
    EmbeddingQueue.enqueueChapter('ch-1', 'book-1', { force: true });
    expect(EmbeddingQueue.getProgress().pending).toBe(0);

    releaseFirst();
    await waitForIdle();

    expect(callCount).toBe(2);
    expect(forceFlags).toEqual([false, true]);
  });

  test('embedBatch 静默返回 null 或单批非断连错误计入 failed 而非 completed', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    const updateSpy = spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(
      true,
    );
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) =>
      texts.map(() => null),
    );

    const progressSnapshots: Array<{ completed: number; failed: number; total: number }> = [];
    const offProgress = EmbeddingQueue.addEventListener('progress', (event) => {
      const detail = event.detail as { completed: number; failed: number; total: number };
      progressSnapshots.push({
        completed: detail.completed,
        failed: detail.failed,
        total: detail.total,
      });
    });
    let errorEvents = 0;
    const offError = EmbeddingQueue.addEventListener('error', () => {
      errorEvents += 1;
    });

    EmbeddingQueue.enqueueMemory('m-null', 'book-1');
    await waitForIdle();
    offProgress();
    offError();

    expect(updateSpy).not.toHaveBeenCalled();
    expect(errorEvents).toBeGreaterThanOrEqual(1);
    expect(progressSnapshots.some((p) => p.failed === 1 && p.completed === 0)).toBe(true);
    expect(progressSnapshots.some((p) => p.completed > 0)).toBe(false);
  });

  test('cancel 清空最后一个 pending（无 inFlight）时重置会话计数并派发 idle', async () => {
    EmbeddingQueue.pause();
    EmbeddingQueue.enqueueChapter('ch-1', 'book-1');
    EmbeddingQueue.enqueueChapter('ch-2', 'book-1');
    expect(EmbeddingQueue.getProgress().total).toBe(2);

    let idleCount = 0;
    const off = EmbeddingQueue.addEventListener('idle', () => {
      idleCount += 1;
    });

    EmbeddingQueue.cancelChapter('ch-1');
    expect(idleCount).toBe(0);
    EmbeddingQueue.cancelChapter('ch-2');
    off();

    expect(idleCount).toBe(1);
    expect(EmbeddingQueue.getProgress()).toMatchObject({
      total: 0,
      completed: 0,
      failed: 0,
      inFlight: 0,
      pending: 0,
      remaining: 0,
    });
  });

  test('分类型 ETA：记忆与章节分开计时，缺某类样本时不拿另一类耗时外推', async () => {
    spyOn(memoryEmbeddingLookup, 'getMemoryByIdFromDB').mockImplementation(async (id: string) =>
      makeMemory(id),
    );
    spyOn(memoryEmbeddingLookup, 'updateMemoryEmbeddingInDB').mockResolvedValue(true);
    spyOn(EmbeddingService, 'embedBatch').mockImplementation(async (texts: string[]) => {
      await new Promise((r) => setTimeout(r, 15));
      return texts.map(() => new Float32Array([0.1]));
    });

    let releaseChapter1!: () => void;
    const chapter1Block = new Promise<void>((r) => {
      releaseChapter1 = r;
    });
    const chapter1Started = new Promise<void>((resolve) => {
      spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(async (id) => {
        if (id === 'ch-1') {
          resolve();
          await chapter1Block;
        } else {
          await new Promise((r) => setTimeout(r, 25));
        }
        return true;
      });
    });

    EmbeddingQueue.pause();
    EmbeddingQueue.enqueueMemory('m1', 'book-1');
    EmbeddingQueue.enqueueChapter('ch-1', 'book-1');
    EmbeddingQueue.enqueueChapter('ch-2', 'book-1');
    EmbeddingQueue.resume();

    // 等 memory 完成且进入 ch-1，此时只有 memory 样本、没有 chapter 样本
    await chapter1Started;
    expect(EmbeddingQueue.getProgress().etaMs).toBeNull();

    releaseChapter1();
    await waitForIdle();
  });

  test('同书并发 backlog 扫描合并为一次底层查询', async () => {
    let releaseScan!: () => void;
    const scanBlock = new Promise<void>((r) => {
      releaseScan = r;
    });
    const findSpy = spyOn(
      ChapterEmbeddingService,
      'findChaptersNeedingEmbedding',
    ).mockImplementation(async () => {
      await scanBlock;
      return ['ch-1', 'ch-2'];
    });
    EmbeddingQueue.pause();

    const p1 = EmbeddingQueue.enqueueChapterBacklog('book-coalesce');
    const p2 = EmbeddingQueue.enqueueChapterBacklog('book-coalesce');
    releaseScan();
    const [a1, a2] = await Promise.all([p1, p2]);

    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(a1).toBe(2);
    expect(a2).toBe(2);
    expect(EmbeddingQueue.getProgress().pending).toBe(2);
  });

  test('enqueueAllChaptersForRecompute 只入队非空章节并透传 force: true', async () => {
    const getEmbeddableSpy = spyOn(
      ChapterEmbeddingService,
      'getEmbeddableChapterIds',
    ).mockResolvedValue(['ch-nonempty']);
    const embedSpy = spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);

    const added = await EmbeddingQueue.enqueueAllChaptersForRecompute('book-force');
    expect(added).toBe(1);
    expect(getEmbeddableSpy).toHaveBeenCalledWith('book-force');
    await waitForIdle();

    expect(embedSpy).toHaveBeenCalledTimes(1);
    expect(embedSpy.mock.calls[0]?.[0]).toBe('ch-nonempty');
    expect(embedSpy.mock.calls[0]?.[2]).toEqual({ force: true });
  });

  test('Web Lock 存在时按轮次获取排他锁，批次完成后通过 BroadcastChannel 通知其他标签页', async () => {
    const lockNames: string[] = [];
    const posted: unknown[] = [];
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage(msg: unknown) {
          posted.push(msg);
        }
        close() {}
      },
    );
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (name: string, cb: () => Promise<void>) => {
          lockNames.push(name);
          await cb();
        },
      },
    });
    try {
      spyOn(ChapterEmbeddingService, 'embedChapter').mockResolvedValue(true);
      EmbeddingQueue.enqueueChapter('ch-lock', 'book-lock');
      await waitForIdle();

      expect(lockNames).toEqual(['tsukuyomi:embedding-queue-runner']);
      expect(posted.some((m) => (m as { bookId?: string })?.bookId === 'book-lock')).toBe(true);
    } finally {
      if (originalLocks) {
        Object.defineProperty(navigator, 'locks', originalLocks);
      } else {
        Reflect.deleteProperty(navigator, 'locks');
      }
      vi.unstubAllGlobals();
    }
  });
});

describe('EmbeddingQueue - applyTaskGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    EmbeddingQueue.__resetForTesting();
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    spyOn(EmbeddingService, 'init').mockResolvedValue();
    spyOn(settingsLookup, 'readEnableLocalEmbeddingFromDB').mockResolvedValue(true);
  });

  afterEach(() => {
    EmbeddingQueue.__resetForTesting();
    mock.restore();
    vi.useRealTimers();
  });

  test('前台翻译任务闸门暂缓后台向量化，不影响 userPaused 与 syncGated，释放后自动继续', async () => {
    const embedded: string[] = [];
    spyOn(ChapterEmbeddingService, 'embedChapter').mockImplementation(async (id) => {
      embedded.push(id);
      return true;
    });

    EmbeddingQueue.applyTaskGate(true);
    expect(EmbeddingQueue.getProgress()).toMatchObject({
      paused: true,
      userPaused: false,
      syncGated: false,
      taskGated: true,
    });

    EmbeddingQueue.enqueueChapter('ch-deferred', 'book-1');
    await vi.advanceTimersByTimeAsync(200);
    expect(embedded).toEqual([]);
    expect(EmbeddingQueue.isRunning()).toBe(false);

    // 任务闸门生效期间，用户 resume 只清 userPaused，不会提前放行
    EmbeddingQueue.pause();
    expect(EmbeddingQueue.getProgress()).toMatchObject({
      paused: true,
      userPaused: true,
      taskGated: true,
    });
    EmbeddingQueue.resume();
    await vi.advanceTimersByTimeAsync(200);
    expect(EmbeddingQueue.getProgress()).toMatchObject({
      paused: true,
      userPaused: false,
      taskGated: true,
    });
    expect(embedded).toEqual([]);

    // 任务结束后释放闸门，自动恢复消费
    EmbeddingQueue.applyTaskGate(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(embedded).toEqual(['ch-deferred']);
    expect(EmbeddingQueue.isRunning()).toBe(false);
    expect(EmbeddingQueue.getProgress()).toMatchObject({
      paused: false,
      taskGated: false,
      pending: 0,
    });
  });

  test('用户已暂停或同步闸门生效时，释放任务闸门仍保持暂停', () => {
    EmbeddingQueue.pause();
    EmbeddingQueue.applyTaskGate(true);
    EmbeddingQueue.applyTaskGate(false);
    expect(EmbeddingQueue.getProgress()).toMatchObject({
      paused: true,
      userPaused: true,
      taskGated: false,
    });

    EmbeddingQueue.resume();
    EmbeddingQueue.applySyncGate(true);
    EmbeddingQueue.applyTaskGate(true);
    EmbeddingQueue.applyTaskGate(false);
    expect(EmbeddingQueue.getProgress()).toMatchObject({
      paused: true,
      syncGated: true,
      taskGated: false,
    });
  });
});
