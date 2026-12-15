<template>
  <Teleport v-if="!preview && !mobile" defer to="#reading-sky-rail" :disabled="!inRail">
    <div
      class="reading-sky sky-left sky-mist"
      :class="{
        'sky-rail': inRail,
        'sky-wide-left': !inRail && tablet && workspace,
        'sky-paused': paused,
      }"
      :style="layerStyle"
      aria-hidden="true"
    >
      <canvas ref="left" />
    </div>
  </Teleport>
  <div
    class="reading-sky sky-right"
    :class="{
      'sky-tablet': tablet,
      'sky-mobile': mobile,
      'sky-preview': preview,
      'sky-workspace': workspace && !mobile,
      'sky-quiet': scene === 'stars',
      'sky-reading': !workspace && !preview && !mobile && scene !== 'stars',
      'sky-paused': paused,
    }"
    :style="layerStyle"
    aria-hidden="true"
  >
    <div class="sky-mist" />
    <canvas ref="right" />
    <MoonlitFigure v-if="scene === 'moonlit'" :speed="preferences.speed" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ReadingBackgroundSettings } from 'src/models/settings';
import MoonlitFigure from './MoonlitFigure.vue';
import {
  createSkyPainter,
  moonlitCenterY,
  MOONLIT_SCALE,
  READING_FEATURE_MIN_WIDTH,
} from './reading-sky';

const NORMAL_FRAME_INTERVAL_MS = 48;
const THROTTLED_FRAME_INTERVAL_MS = 120;

const props = defineProps<{
  preferences: ReadingBackgroundSettings;
  preview?: boolean;
  tablet?: boolean;
  mobile?: boolean;
  workspace?: boolean;
  panelOpen?: boolean;
  throttled?: boolean;
}>();
const hasRailAnchor =
  typeof document !== 'undefined' && Boolean(document.querySelector('#reading-sky-rail'));
const inRail = computed(() => !props.preview && !props.mobile && hasRailAnchor);
const narrowReading = ref(false);
const windowFocused = ref(true);
const paused = computed(() => !props.preview && !windowFocused.value);
// 手机全站、平板工作台页、窄阅读留白，以及右侧对话占用留白时只保留星点与薄雾，设置预览仍展示完整风格。
const scene = computed(() => {
  if (props.preview) return props.preferences.style;
  if (
    props.mobile ||
    (props.tablet && props.workspace) ||
    (!props.workspace && narrowReading.value)
  ) {
    return 'stars';
  }
  return props.panelOpen && props.preferences.style === 'moonlit'
    ? 'stars'
    : props.preferences.style;
});
const layerStyle = computed(() => ({
  opacity: 1 - props.preferences.transparency / 100,
  '--mist-tempo': props.preferences.speed,
  '--moonlit-scale': MOONLIT_SCALE,
}));
const left = ref<HTMLCanvasElement>();
const right = ref<HTMLCanvasElement>();
let cleanup: (() => void) | undefined;

onMounted(() => {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const painters = [createSkyPainter(right.value!, props.preview ? 'preview' : 'right')];
  if (left.value) painters.push(createSkyPainter(left.value, 'left'));
  let frame = 0;
  let last = 0;
  let time = 0;
  let needsResize = true;
  // 左侧可能被传送到导航栏，两个边缘共用同一阅读进度。设置预览独立于页面。
  const main = props.preview ? null : right.value?.closest('main');
  const edges = [left.value?.parentElement, right.value?.parentElement];
  let scroller: HTMLElement | null = null;
  let scrollPending = false;
  let progress: number | undefined;
  function syncNarrow() {
    const width = right.value?.clientWidth ?? 0;
    narrowReading.value =
      !props.preview &&
      !props.mobile &&
      !props.workspace &&
      width > 0 &&
      width < READING_FEATURE_MIN_WIDTH;
  }
  function scroll({ target }: Event) {
    if (!(target instanceof HTMLElement)) return;
    if (props.workspace || props.mobile) {
      if (target !== main && !target.closest('.route-outlet')) return;
      if (
        target.closest(
          'aside, nav, [role="dialog"], textarea, [contenteditable], .book-sidebar, .cp-messages, .tcp-messages, .mbs-panel',
        )
      )
        return;
      if (props.mobile && target.scrollHeight <= target.clientHeight) return;
    } else if (!target.matches('.chapter-content-panel')) return;

    scroller = target;
    scrollPending = true;
  }
  function onWindowScroll() {
    scroller = null;
    scrollPending = true;
  }
  function readProgress() {
    if (!main || reduced.matches) return 0;
    if (scroller && !main.contains(scroller)) scroller = null;
    if (props.mobile && !scroller) {
      const root = document.scrollingElement ?? document.documentElement;
      const range = root.scrollHeight - window.innerHeight;
      return range > 0 ? Math.max(0, Math.min(1, window.scrollY / range)) : 0;
    }
    // 章节虚拟列表会恢复阅读位置并修正总高度，按当前可滚动距离取值。
    if (!scroller) {
      scroller = props.workspace ? main : main.querySelector<HTMLElement>('.chapter-content-panel');
    }
    if (!scroller) return 0;
    const range = scroller.scrollHeight - scroller.clientHeight;
    return range > 0 ? Math.max(0, Math.min(1, scroller.scrollTop / range)) : 0;
  }
  function paint() {
    scrollPending = false;
    const next = readProgress();
    if (next !== progress) {
      progress = next;
      for (const edge of edges) edge?.style.setProperty('--sky-progress', String(progress));
      right.value?.parentElement?.style.setProperty(
        '--moonlit-y',
        moonlitCenterY(progress) * 100 + '%',
      );
    }
    if (needsResize) {
      syncNarrow();
      for (const painter of painters) painter.resize();
      needsResize = false;
    }
    for (const painter of painters) painter.paint(time, scene.value, props.workspace, progress);
  }
  function tick(now: number) {
    frame = requestAnimationFrame(tick);
    const minInterval = props.throttled ? THROTTLED_FRAME_INTERVAL_MS : NORMAL_FRAME_INTERVAL_MS;
    if (!needsResize && !scrollPending && now - last < minInterval) return;
    time += (Math.min(now - last, 150) * props.preferences.speed) / 1000;
    last = now;
    paint();
  }
  function sync() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (document.hidden || paused.value) return;
    paint();
    if (reduced.matches) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
  function onWindowBlur() {
    windowFocused.value = false;
    sync();
  }
  function onWindowFocus() {
    windowFocused.value = true;
    sync();
  }
  // 合并尺寸变化，在下一帧才写入画布；静态模式只请求一次重绘。
  const observer = new ResizeObserver(() => {
    needsResize = true;
    if (!frame && !document.hidden && !paused.value) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
    }
  });
  observer.observe(right.value!);
  if (left.value) observer.observe(left.value);
  sync();
  main?.addEventListener('scroll', scroll, { capture: true, passive: true });
  if (props.mobile && !props.preview) {
    window.addEventListener('scroll', onWindowScroll, { passive: true });
  }
  if (!props.preview) {
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
  }
  reduced.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  watch(scene, paint);
  watch(
    () => props.workspace,
    () => {
      scroller = null;
      needsResize = true;
      paint();
    },
    { flush: 'post' },
  );
  cleanup = () => {
    cancelAnimationFrame(frame);
    main?.removeEventListener('scroll', scroll, true);
    window.removeEventListener('scroll', onWindowScroll);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('focus', onWindowFocus);
    observer.disconnect();
    reduced.removeEventListener('change', sync);
    document.removeEventListener('visibilitychange', sync);
  };
});
onBeforeUnmount(() => cleanup?.());
</script>

<style scoped>
.reading-sky {
  position: absolute;
  inset-block: 0;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
  z-index: -1;
  contain: layout style paint;
  mask-image: linear-gradient(transparent, black 15%, black 80%, transparent 99%);
}
/* 近处的云丝和远处的薄雾分速漂移。扩大裁剪范围，避免露出纹理边界。 */
.sky-mist::before,
.sky-mist::after {
  content: '';
  position: absolute;
  inset: -8% -24%;
  pointer-events: none;
  mask: url('../../assets/reading/mist.webp') right center / auto 100% no-repeat;
  mask-mode: luminance;
  background: linear-gradient(156deg, #87c9ff, #b1bafd 60%, #9d93f2);
  translate: 0 calc(var(--sky-progress, 0) * -18%);
  transform: translateY(var(--mist-y, 0%));
  will-change: transform;
  opacity: 0.78;
}
.sky-mist::after {
  inset: 0 -20% 0 -20%;
  translate: 0 calc(var(--sky-progress, 0) * -7%);
  transform: translateY(calc(var(--mist-y, 0%) - 10%));
  background: #97baff;
  filter: blur(5px);
  opacity: 0.49;
  z-index: -1;
}
.sky-paused::before,
.sky-paused::after,
.sky-paused > .sky-mist::before,
.sky-paused > .sky-mist::after,
.sky-paused :deep(*) {
  animation-play-state: paused !important;
}
@media (prefers-reduced-motion: no-preference) {
  .sky-mist::before,
  .sky-mist::after {
    animation: drift calc(15s / var(--mist-tempo)) ease-in-out -6s infinite alternate;
  }
  .sky-mist::after {
    animation-duration: calc(24s / var(--mist-tempo));
    animation-delay: -15s;
    animation-direction: alternate-reverse;
    top: -16%;
  }
}
@keyframes drift {
  from {
    transform: translate3d(-14%, calc(var(--mist-y, 0%) + 2%), 0);
  }
  to {
    transform: translate3d(12%, calc(var(--mist-y, 0%) - 4%), 0);
  }
}
canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.sky-left {
  left: 0;
  width: clamp(1rem, calc(50% - 28rem), 15rem);
  background: radial-gradient(ellipse at left 70%, #8389e961, transparent 64%);
}
/* 未传送进左侧导航栏时向右渐隐，避免内容区里出现生硬竖向截断边。 */
.sky-left:not(.sky-rail) {
  mask-image:
    linear-gradient(90deg, black 45%, transparent),
    linear-gradient(transparent, black 15%, black 80%, transparent 99%);
  mask-composite: intersect;
}
.sky-left::before,
.sky-left::after {
  --mist-y: 32%;
  mask-position: left center;
  animation-delay: -11s;
}
.sky-left::after {
  animation-delay: -4s;
}
.sky-rail {
  width: 100%;
  z-index: 0;
}
.sky-right {
  /* 56rem 正文容器外沿 + 段落操作区。星轨和立绘只使用这部分留白。 */
  --inset: var(--reading-action-space, 6rem);
  --margin-width: min(15rem, calc(max(1.25rem, 50% - 28rem) + var(--inset)));
  right: 0;
  width: var(--margin-width);
  container-type: size;
}
.sky-right > .sky-mist {
  position: absolute;
  inset: 0;
}
/* 向左多留一倍宽度给环境光和远雾。画布仍按内容区的原宽度绘制。 */
.sky-reading {
  box-sizing: content-box;
  padding-left: var(--margin-width);
  background: radial-gradient(
    ellipse 75% 29% at 75% var(--moonlit-y, 30.5%),
    #8793ed58,
    #7286d827 38%,
    #6681bf09 73%,
    transparent
  );
  mask-image:
    linear-gradient(90deg, black 96%, transparent),
    linear-gradient(transparent 2%, black 17%, black 78%, transparent 97%);
  mask-composite: intersect;
}
.sky-reading > .sky-mist {
  mask-image: linear-gradient(90deg, transparent, #0001 24%, #0004 43%, #000a 60%, black 78%);
}
.sky-reading > .sky-mist::before {
  /* 较清晰的近云维持原范围和漂移距离。 */
  left: 38%;
  right: -12%;
}
.sky-reading > .sky-mist::after {
  right: -10%;
  left: -10%;
  animation-duration: calc(40s / var(--mist-tempo));
}
.sky-reading > canvas {
  mask-image: linear-gradient(90deg, transparent, #0003 10%, #000c 27%, black 40%);
}
.sky-tablet {
  /* 窄 Electron 窗口没有平板双栏的段落按钮留白。 */
  --inset: var(--reading-action-space, var(--tablet-paragraph-actions, 0rem));
}

/* 非章节页用更宽的星空过渡，主插画贴右，内容卡片始终在其上。 */
.sky-workspace {
  width: clamp(7rem, 16%, 18rem);
  mask-image:
    linear-gradient(90deg, transparent, black 47%, black 96%, transparent),
    linear-gradient(transparent, black 15%, black 80%, transparent 99%);
  mask-composite: intersect;
  background: radial-gradient(
    ellipse 88% 38% at 76% var(--moonlit-y, 30.5%),
    #7987f89c,
    transparent
  );
}
.sky-workspace .moonlit-figure {
  left: 76%;
  width: calc(min(44%, 20cqh) * var(--moonlit-scale));
}
.sky-wide-left {
  width: 16%;
}

/* 面板边缘只留星点与薄雾，淡入正文留白，避免在窄栏里留下竖向光带。 */
.sky-quiet {
  background: none;
  mask-image:
    linear-gradient(90deg, transparent, #0003 32%, #000b 84%, #0006),
    linear-gradient(transparent, black 22%, black 78%, transparent);
  mask-composite: intersect;
}

/* 手机端全宽固定铺在顶栏与底栏之间，仅保留轻盈星点与两侧柔雾，正文和卡片叠在其上。 */
.sky-mobile {
  position: fixed;
  top: var(--mobile-sysbar-height, 37px);
  bottom: var(--mobile-tabbar-height, 77px);
  inset-inline: 0;
  width: auto;
  background: none;
  mask-image: linear-gradient(transparent, black 14%, black 82%, transparent);
  mask-composite: add;
}
.sky-mobile > .sky-mist::before {
  mask-position: right center;
  mask-size: auto 92%;
  opacity: 0.45;
}
.sky-mobile > .sky-mist::after {
  --mist-y: 18%;
  mask-position: left center;
  mask-size: auto 92%;
  opacity: 0.36;
}

.moonlit-figure {
  position: absolute;
  left: 75%;
  top: var(--moonlit-y, 30.5%);
  transform: translate(-50%, -50%);
  width: calc(min(76cqw, 25cqh, 156px) * var(--moonlit-scale));
  height: auto;
  aspect-ratio: 2 / 3;
  filter: drop-shadow(0 0 6px #acbaff55);
}
@media (prefers-reduced-motion: no-preference) {
  .sky-right:not(.sky-preview) .moonlit-figure {
    animation: reveal-figure 220ms ease-out;
  }
}
@keyframes reveal-figure {
  from {
    opacity: 0;
  }
}
@container (width < 104px) {
  .sky-right:not(.sky-preview) .moonlit-figure {
    display: none;
  }
}
.sky-preview {
  inset: 0;
  width: 100%;
  mask-image: none;
  z-index: 0;
  background: radial-gradient(ellipse 40% 80% at center, #747fec, transparent);
}
.sky-preview .moonlit-figure {
  left: 50%;
  top: 50%;
  width: 48cqh;
}
.sky-preview > .sky-mist::before,
.sky-preview > .sky-mist::after {
  mask-size: cover;
}
</style>
