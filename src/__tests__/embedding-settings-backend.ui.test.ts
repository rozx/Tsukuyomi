import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { getActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import { createAppI18n } from '../i18n/vue';
import { useSettingsStore } from '../stores/settings';
import { EmbeddingService, MODEL_VERSION } from '../services/embedding-service';
import { LocalReranker } from '../services/local-reranker';
import { CHAPTER_MODEL_VERSION } from '../services/chapter-embedding-service';
import {
  getWebGpuPowerPreference,
  setWebGpuPowerPreference,
} from '../utils/webgpu-power-preference';
import EmbeddingSettingsTab from '../components/settings/EmbeddingSettingsTab.vue';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  localStorage.clear();
  vi.restoreAllMocks();
});

function mount(backend: 'webgpu' | 'wasm' | null) {
  const settings = useSettingsStore();
  settings.isLoaded = true;
  settings.settings.enableLocalEmbedding = true;
  vi.spyOn(settings, 'updateMemoryInjection').mockResolvedValue(undefined);
  vi.spyOn(EmbeddingService, 'getStatus').mockReturnValue(backend ? 'ready' : 'idle');
  vi.spyOn(EmbeddingService, 'getActiveBackend').mockReturnValue(backend);
  const listeners = new Map<string, (event: CustomEvent) => void>();
  vi.spyOn(EmbeddingService, 'addEventListener').mockImplementation((name, listener) => {
    listeners.set(name, listener);
    return () => listeners.delete(name);
  });
  const root = document.createElement('div');
  document.body.appendChild(root);
  app = createApp({ render: () => h(EmbeddingSettingsTab) });
  app.use(getActivePinia()!).use(PrimeVue).use(createAppI18n('zh-CN')).mount(root);
  return {
    root,
    emit: (name: string, detail: unknown) =>
      listeners.get(name)!(new CustomEvent(name, { detail })),
  };
}

describe('设置 → 嵌入：模型后端与版本', () => {
  it('模型分组显示运行后端与模型 / 章节模型版本，不带进度条', async () => {
    const { root } = mount('webgpu');
    await nextTick();
    const info = root.querySelector('[data-testid="embedding-backend-info"]')!;
    expect(info).not.toBeNull();
    expect(info.textContent).toContain('WebGPU');
    expect(info.textContent).toContain(MODEL_VERSION);
    expect(info.textContent).toContain(CHAPTER_MODEL_VERSION.split('@').pop()!);
    expect(info.querySelector('[role="progressbar"]')).toBeNull();
    root.remove();
  });

  it('WASM 后端标明较慢；状态变化后更新后端', async () => {
    const { root, emit } = mount('wasm');
    await nextTick();
    const info = () => root.querySelector('[data-testid="embedding-backend-info"]')!;
    expect(info().textContent).toContain('WASM');

    vi.spyOn(EmbeddingService, 'getActiveBackend').mockReturnValue('webgpu');
    emit('status-changed', { status: 'ready' });
    await nextTick();
    expect(info().textContent).toContain('WebGPU');
    root.remove();
  });

  it('还没有加载模型时后端显示为占位', async () => {
    const { root } = mount(null);
    await nextTick();
    expect(root.querySelector('[data-testid="embedding-backend-info"]')!.textContent).toContain(
      '—',
    );
    root.remove();
  });

  it('展示 WebGPU 功耗模式选择器（默认低功耗），切换后仅写本机存储并触发嵌入与重排生效', async () => {
    localStorage.clear();
    const settings = useSettingsStore();
    const updateSettingsSpy = vi.spyOn(settings, 'updateSettings').mockResolvedValue(undefined);
    const applyEmbeddingSpy = vi
      .spyOn(EmbeddingService, 'applyPowerPreference')
      .mockResolvedValue(undefined);
    const applyRerankerSpy = vi
      .spyOn(LocalReranker, 'applyPowerPreference')
      .mockImplementation(() => {});

    const { root } = mount('webgpu');
    await nextTick();

    const field = root.querySelector('[data-testid="webgpu-power-preference-field"]');
    expect(field).not.toBeNull();
    const lowBtn = field!.querySelector<HTMLButtonElement>('button[data-power="low-power"]');
    const highBtn = field!.querySelector<HTMLButtonElement>(
      'button[data-power="high-performance"]',
    );
    expect(lowBtn).not.toBeNull();
    expect(highBtn).not.toBeNull();
    expect(lowBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(highBtn!.getAttribute('aria-pressed')).toBe('false');

    // 重复点击已选中的低功耗不会无谓触发重载
    lowBtn!.click();
    await nextTick();
    expect(applyEmbeddingSpy).not.toHaveBeenCalled();
    expect(applyRerankerSpy).not.toHaveBeenCalled();

    // 切换到「高性能」
    highBtn!.click();
    await nextTick();

    expect(highBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(lowBtn!.getAttribute('aria-pressed')).toBe('false');
    expect(getWebGpuPowerPreference()).toBe('high-performance');
    expect(updateSettingsSpy).not.toHaveBeenCalled();
    expect(applyEmbeddingSpy).toHaveBeenCalledTimes(1);
    expect(applyRerankerSpy).toHaveBeenCalledTimes(1);

    // 外部（如跨标签页）更新偏好时，界面状态保持同步
    setWebGpuPowerPreference('low-power');
    await nextTick();
    expect(lowBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(highBtn!.getAttribute('aria-pressed')).toBe('false');

    root.remove();
  });
});
