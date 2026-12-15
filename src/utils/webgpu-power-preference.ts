import { DEFAULT_WEBGPU_POWER_PREFERENCE, type WebGpuPowerPreference } from 'src/models/embedding';

/** 设备级 WebGPU 功耗偏好键；不参与云端 Gist 同步，避免台式机高性能配置同步到笔记本。 */
export const WEBGPU_POWER_PREFERENCE_STORAGE_KEY = 'tsukuyomi:webgpu-power-preference';

const listeners = new Set<(preference: WebGpuPowerPreference) => void>();

function isWebGpuPowerPreference(value: unknown): value is WebGpuPowerPreference {
  return value === 'low-power' || value === 'high-performance';
}

function normalizePowerPreference(value: unknown): WebGpuPowerPreference {
  return isWebGpuPowerPreference(value) ? value : DEFAULT_WEBGPU_POWER_PREFERENCE;
}

export function getWebGpuPowerPreference(): WebGpuPowerPreference {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_WEBGPU_POWER_PREFERENCE;
    return normalizePowerPreference(localStorage.getItem(WEBGPU_POWER_PREFERENCE_STORAGE_KEY));
  } catch {
    return DEFAULT_WEBGPU_POWER_PREFERENCE;
  }
}

export function setWebGpuPowerPreference(value: WebGpuPowerPreference): boolean {
  const next = normalizePowerPreference(value);
  const previous = getWebGpuPowerPreference();
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(WEBGPU_POWER_PREFERENCE_STORAGE_KEY, next);
  } catch {
    return false;
  }
  if (next !== previous) {
    for (const listener of listeners) listener(next);
  }
  return true;
}

export function subscribeWebGpuPowerPreference(
  listener: (preference: WebGpuPowerPreference) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== WEBGPU_POWER_PREFERENCE_STORAGE_KEY && event.key !== null) return;
    const next = normalizePowerPreference(event.newValue);
    for (const listener of listeners) listener(next);
  });
}
