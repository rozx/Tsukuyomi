import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLocalEmbeddingAvailable } from 'src/services/agent-base/tooling/tool-availability';
import * as SettingsStore from 'src/stores/settings';
import * as LocalEmbedding from 'src/utils/local-embedding';

describe('基底 · 依赖本地嵌入的工具现在能不能用', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stubSettings(enableLocalEmbedding: boolean | undefined) {
    vi.spyOn(SettingsStore, 'useSettingsStore').mockReturnValue({
      settings: { enableLocalEmbedding },
    } as never);
  }

  it('按设置里的开关与设备判断', () => {
    const effective = vi
      .spyOn(LocalEmbedding, 'isLocalEmbeddingEffectivelyEnabled')
      .mockImplementation((enabled) => enabled === true);
    stubSettings(true);
    expect(isLocalEmbeddingAvailable()).toBe(true);
    stubSettings(false);
    expect(isLocalEmbeddingAvailable()).toBe(false);
    expect(effective).toHaveBeenCalledWith(false);
  });

  it('读不到设置时按未启用处理', () => {
    vi.spyOn(SettingsStore, 'useSettingsStore').mockImplementation(() => {
      throw new Error('Pinia 未初始化');
    });
    expect(isLocalEmbeddingAvailable()).toBe(false);
  });
});
