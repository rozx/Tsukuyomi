<template>
  <svg
    class="moonlit-figure"
    viewBox="0 0 1024 1536"
    aria-hidden="true"
    :style="{ '--tempo': speed }"
  >
    <defs>
      <image :id="art" :href="moonlit" width="1024" height="1536" />
      <clipPath :id="base"><path :d="cutout" clip-rule="evenodd" /></clipPath>
      <linearGradient :id="fade" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="white" />
        <stop offset="1" stop-color="black" />
      </linearGradient>
      <mask :id="head">
        <path :d="headShape" fill="white" />
        <rect x="335" y="365" width="393" height="116" :fill="'url(#' + fade + ')'" />
      </mask>
      <mask :id="hair">
        <rect x="690" y="1110" width="300" height="317" fill="white" />
        <path d="M754 1045H966V1114H735Z" :fill="'url(#' + tailFade + ')'" />
      </mask>
      <linearGradient :id="tailFade" x1="0" y1="1" x2="0" y2="0" :href="'#' + fade" />
      <radialGradient :id="glow">
        <stop stop-color="#f3faff" stop-opacity=".94" />
        <stop offset="1" stop-color="#a4d6ff" stop-opacity="0" />
      </radialGradient>
    </defs>
    <!-- 母图在颈部、发梢下方延伸，重叠区渐隐；手、袖口和书始终是连续的一层。 -->
    <use :href="'#' + art" :clip-path="'url(#' + base + ')'" />
    <g class="locks"><use :href="'#' + art" :mask="'url(#' + hair + ')'" /></g>
    <g class="breath">
      <g class="nod">
        <use :href="'#' + art" :mask="'url(#' + head + ')'" />
        <g class="lids" opacity="0">
          <animate
            attributeName="opacity"
            dur="5.2s"
            values="0;0;1;1;0;0"
            keyTimes="0;0.22;0.224;0.261;0.268;1"
            repeatCount="indefinite"
          />
          <path
            v-for="{ fill, width, open, closed } in eyelids"
            :key="open"
            :fill="fill"
            :stroke="width ? '#3e253b' : 'none'"
            stroke-linecap="round"
            :stroke-width="width"
          >
            <animate
              attributeName="d"
              dur="5.2s"
              keyTimes="0;0.22;0.234;0.244;0.268;1"
              :values="[open, open, closed, closed, open, open].join(';')"
              repeatCount="indefinite"
            />
          </path>
        </g>
      </g>
    </g>
    <ellipse class="book-light" cx="335" cy="561" rx="156" ry="74" :fill="'url(#' + glow + ')'" />
    <path class="page" d="M334 587Q353 534 411 513Q360 548 334 587" fill="#deefff" />
  </svg>
</template>

<script setup lang="ts">
import { useId } from 'vue';
import moonlit from 'src/assets/reading/moonlit.webp';

defineProps<{ speed: number }>();
// 预览与主背景可以同时出现，SVG 内的引用必须属于当前实例。
const id = useId();
const art = id + '-art';
const base = id + '-base';
const hair = id + '-hair';
const head = id + '-head';
const fade = id + '-fade';
const tailFade = id + '-tail-fade';
const glow = id + '-glow';
const headShape = 'M330 69 L577 64 L734 201 L728 365 H335 Z';
const cutout = 'M0 0H1024V1536H0Z M344 77L574 74L706 203L708 342H344Z M695 1134H974V1400H695Z';
// 按左右眼各自的视角描出上下眼睑和睫毛。闭眼快，睁眼稍慢。
const eyelids = [
  {
    fill: '#f5dce0',
    open: 'M497 361Q486 342 470 347L471 351Q482 346 494 361Z',
    closed: 'M497 361Q486 342 470 347L474 355Q481 365 495 363Z',
  },
  {
    fill: '#f5dce0',
    open: 'M496 362L496 370Q484 368 474 358L475 355Q485 369 496 367Z',
    closed: 'M496 362L496 370Q484 368 474 358L474 355Q481 365 495 363Z',
  },
  {
    fill: 'none',
    width: '3.6',
    open: 'M471 351Q482 346 494 361',
    closed: 'M474 355Q481 365 495 363',
  },
  {
    fill: '#f3d7dc',
    open: 'M563 320Q535 322 516 330L518 340Q535 328 561 322Z',
    closed: 'M563 320Q535 322 516 330L519 342Q539 353 560 325Z',
  },
  {
    fill: '#f3d7dc',
    open: 'M558 325Q545 356 525 350L520 342Q538 362 560 326Z',
    closed: 'M558 325Q545 356 525 350L519 342Q539 353 560 325Z',
  },
  {
    fill: 'none',
    width: '4.2',
    open: 'M518 340Q535 328 561 322',
    closed: 'M519 342Q539 353 560 325',
  },
];
</script>

<style scoped>
/* 各关节使用画稿坐标，发梢的摆动稍晚于呼吸。 */
.breath {
  animation: breathe calc(4.8s / var(--tempo)) ease-in-out infinite;
}
.nod {
  transform-origin: 580px 428px;
  animation: read calc(8.6s / var(--tempo)) ease-in-out infinite;
}
.locks {
  transform-origin: 805px 1095px;
  animation: sway calc(5.6s / var(--tempo)) ease-in-out infinite;
}

.page {
  transform-origin: 333px 587px;
  animation: leaf calc(8.6s / var(--tempo)) ease-in-out infinite;
}
.book-light {
  animation: light calc(4.8s / var(--tempo)) ease-in-out infinite;
}
.lids {
  pointer-events: none;
}
@keyframes breathe {
  48% {
    transform: translateY(-5px);
  }
}
@keyframes read {
  0%,
  100% {
    transform: rotate(-1.4deg);
  }
  35%,
  46% {
    transform: rotate(1.75deg);
  }
  72% {
    transform: rotate(-0.5deg);
  }
}
@keyframes sway {
  0%,
  100% {
    transform: rotate(-3deg);
  }
  51% {
    transform: rotate(4.2deg);
  }
}
@keyframes leaf {
  0%,
  52%,
  100% {
    transform: rotate(5deg);
    opacity: 0;
  }
  64% {
    transform: rotate(-32deg);
    opacity: 1;
  }
  76% {
    transform: rotate(-78deg);
    opacity: 0;
  }
}
@keyframes light {
  0%,
  100% {
    opacity: 0.05;
  }
  46% {
    opacity: 0.54;
  }
}
@media (prefers-reduced-motion: reduce) {
  g,
  .page,
  .book-light {
    animation: none;
  }
  .lids,
  .page,
  .book-light {
    display: none;
  }
}
</style>
