<template>
  <div class="space-y-1.5" data-testid="cloud-turnstile-widget">
    <iframe
      v-if="useIframeMode && iframeSrc"
      :key="iframeKey"
      :src="iframeSrc"
      title="Tsukuyomi Human Verification"
      class="h-[74px] w-full max-w-[320px] rounded border-0 bg-transparent"
      referrerpolicy="no-referrer"
    />
    <div v-else ref="containerRef" class="min-h-[68px]" />

    <div v-if="hasError" class="flex items-center gap-2 text-xs text-amber-400">
      <span>{{ t('syncUi.cloud.turnstileFailed') }}</span>
      <Button
        size="small"
        text
        severity="secondary"
        :label="t('syncUi.cloud.turnstileRetry')"
        @click="reset"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Button from 'primevue/button';
import { useI18n } from 'vue-i18n';
import type { CloudTurnstileAction } from 'src/models/cloud-sync';

interface TurnstileRenderOptions {
  sitekey: string;
  action?: string;
  theme?: 'light' | 'dark' | 'auto';
  callback?: (token: string) => void;
  'expired-callback'?: () => void;
  'error-callback'?: (errorCode?: string) => void;
}

interface TurnstileApi {
  render: (container: HTMLElement | string, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const TURNSTILE_SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let scriptLoadPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileScript(): Promise<TurnstileApi> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Browser environment unavailable'));
  }
  if (window.turnstile && typeof window.turnstile.render === 'function') {
    return Promise.resolve(window.turnstile);
  }
  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }
  scriptLoadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-tsukuyomi-turnstile="1"]',
    );
    let targetScript: HTMLScriptElement | null = null;

    const finish = () => {
      if (window.turnstile && typeof window.turnstile.render === 'function') {
        if (targetScript) {
          targetScript.dataset.tsukuyomiTurnstileState = 'loaded';
        }
        resolve(window.turnstile);
      } else {
        targetScript?.remove();
        scriptLoadPromise = null;
        reject(new Error('Turnstile API unavailable after script load'));
      }
    };
    const fail = () => {
      targetScript?.remove();
      scriptLoadPromise = null;
      reject(new Error('Failed to load Turnstile script'));
    };

    if (existing) {
      if (existing.dataset.tsukuyomiTurnstileState === 'loading') {
        targetScript = existing;
        existing.addEventListener('load', finish, { once: true });
        existing.addEventListener('error', fail, { once: true });
        return;
      }
      // 清除已失败或未完成初始化的旧脚本节点，确保点击重试时重新发起网络加载
      existing.remove();
    }

    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.dataset.tsukuyomiTurnstile = '1';
    script.dataset.tsukuyomiTurnstileState = 'loading';
    targetScript = script;
    script.addEventListener('load', finish, { once: true });
    script.addEventListener('error', fail, { once: true });
    document.head.appendChild(script);
  });
  return scriptLoadPromise;
}

function generateChallengeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

interface Props {
  siteKey: string;
  action: CloudTurnstileAction;
  apiEndpoint: string;
  theme?: 'light' | 'dark' | 'auto';
  mode?: 'auto' | 'script' | 'iframe';
}

const props = withDefaults(defineProps<Props>(), {
  theme: 'dark',
  mode: 'auto',
});

const emit = defineEmits<{
  token: [value: string];
  expired: [];
  error: [code: string];
}>();

const { t } = useI18n();
const containerRef = ref<HTMLElement | null>(null);
const hasError = ref(false);
const nonce = ref(generateChallengeNonce());
const iframeKey = ref(0);
let widgetId: string | null = null;
let disposed = false;

const useIframeMode = computed(() => {
  if (props.mode === 'iframe') return true;
  if (props.mode === 'script') return false;
  return typeof window !== 'undefined' && window.location?.protocol === 'file:';
});

const normalizedEndpoint = computed(() => props.apiEndpoint.trim().replace(/\/+$/, ''));

const expectedIframeOrigin = computed(() => {
  try {
    return new URL(normalizedEndpoint.value).origin;
  } catch {
    return null;
  }
});

const iframeSrc = computed(() => {
  if (!useIframeMode.value || !expectedIframeOrigin.value || !props.siteKey) return '';
  const params = new URLSearchParams({
    action: props.action,
    nonce: nonce.value,
    theme: props.theme,
  });
  return `${normalizedEndpoint.value}/v1/auth/challenge?${params.toString()}`;
});

function cleanupScriptWidget(): void {
  if (widgetId !== null && typeof window !== 'undefined' && window.turnstile?.remove) {
    try {
      window.turnstile.remove(widgetId);
    } catch {
      // 忽略已卸载节点的清理异常
    }
  }
  widgetId = null;
}

async function mountScriptWidget(): Promise<void> {
  if (useIframeMode.value || !props.siteKey || !containerRef.value) return;
  cleanupScriptWidget();
  hasError.value = false;
  try {
    const api = await loadTurnstileScript();
    if (disposed || useIframeMode.value || !containerRef.value) return;
    widgetId = api.render(containerRef.value, {
      sitekey: props.siteKey,
      action: props.action,
      theme: props.theme,
      callback: (token: string) => {
        hasError.value = false;
        emit('token', token);
      },
      'expired-callback': () => {
        emit('expired');
      },
      'error-callback': (code?: string) => {
        hasError.value = true;
        emit('error', String(code || 'unknown'));
      },
    });
  } catch (err) {
    if (disposed) return;
    hasError.value = true;
    emit('error', err instanceof Error ? err.message : 'load_failed');
  }
}

function handleWindowMessage(event: MessageEvent): void {
  if (!useIframeMode.value) return;
  if (!expectedIframeOrigin.value || event.origin !== expectedIframeOrigin.value) return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== 'object') return;
  if (data.type !== 'tsukuyomi-turnstile' || data.nonce !== nonce.value) return;

  if (data.status === 'solved' && typeof data.token === 'string' && data.token) {
    hasError.value = false;
    emit('token', data.token);
    return;
  }
  if (data.status === 'expired') {
    emit('expired');
    return;
  }
  if (data.status === 'error') {
    hasError.value = true;
    emit('error', typeof data.errorCode === 'string' ? data.errorCode : 'unknown');
  }
}

function reset(): void {
  hasError.value = false;
  emit('expired');
  if (useIframeMode.value) {
    nonce.value = generateChallengeNonce();
    iframeKey.value += 1;
    return;
  }
  if (widgetId !== null && typeof window !== 'undefined' && window.turnstile?.reset) {
    try {
      window.turnstile.reset(widgetId);
      return;
    } catch {
      // 回退到重新挂载
    }
  }
  void mountScriptWidget();
}

watch(
  [
    () => props.siteKey,
    () => props.action,
    () => props.theme,
    () => props.apiEndpoint,
    useIframeMode,
  ],
  () => {
    if (useIframeMode.value) {
      cleanupScriptWidget();
      nonce.value = generateChallengeNonce();
      iframeKey.value += 1;
      hasError.value = false;
    } else {
      void mountScriptWidget();
    }
  },
);

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('message', handleWindowMessage);
  }
  if (!useIframeMode.value) {
    void mountScriptWidget();
  }
});

onBeforeUnmount(() => {
  disposed = true;
  if (typeof window !== 'undefined') {
    window.removeEventListener('message', handleWindowMessage);
  }
  cleanupScriptWidget();
});

defineExpose({ reset });
</script>
