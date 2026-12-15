import { Euler } from 'three/src/math/Euler.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import type { ReadingBackgroundSettings } from 'src/models/settings';

type Context = CanvasRenderingContext2D;
type SkySide = 'left' | 'right' | 'preview';
const TURN = Math.PI * 2;
const SILVER = '#d0e2ff';
// 仅缩放页面上的月詠和配套环轨，设置卡片及银蓝星轨保留原构图。
export const MOONLIT_SCALE = 0.82;
// 阅读页右侧留白窄于此宽度时收起立绘、新月与环轨，避免在紧贴正文的窄栏里显得拥挤或遮挡。
export const READING_FEATURE_MIN_WIDTH = 104;

// 两款背景的月亮、立绘、光晕与投影星轨共用纵向中心，切换风格时不跳位。
export function moonlitCenterY(progress: number) {
  return 0.26 + (0.5 - progress) * 0.09;
}

function sparkle(
  ctx: Context,
  x: number,
  y: number,
  size: number,
  color: string,
  ray = size >= 1.6,
) {
  ctx.fillStyle = color;
  if (!ray) {
    ctx.beginPath();
    ctx.arc(x, y, size, 0, TURN);
  } else {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size * 0.88, size * 1.26);
    ctx.beginPath();
    ctx.moveTo(0, -1);
    for (let i = 0; i < 4; i++) {
      ctx.bezierCurveTo(0.1, -0.16, 0.13, -0.1, 1, 0);
      ctx.rotate(Math.PI / 2);
    }
    ctx.restore();
  }
  ctx.fill();
}

// 预先排好远近星点。调整窗口时只增减末尾的星，已有星点保持相对位置。
function arrangeStars(side: SkySide) {
  const limit = { left: 120, right: 420, preview: 40 }[side];
  let seed = side === 'left' ? 19 : 63;
  function random() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  return Array.from({ length: limit }, (_, index) => {
    const depth = random();
    const ray = index % 17 === 0;
    const zoom = 0.5 + depth * 0.72;
    return {
      x: random(),
      y: random(),
      phase: random() * TURN,
      zoom,
      ray,
      // 与星点大小共用同一深度，远处尽量稳定，近处才有明显视差。
      parallax: 0.07 + 0.88 * depth * depth,
      size: ray ? 4.1 * zoom : 0.88 * zoom,
      glow: ray ? 9 * zoom : depth > 0.79 ? 5 * zoom : 0,
      color: ray ? '#eef1ff' : depth > 0.86 ? '#fff6dc' : '#b7d1ff',
    };
  });
}

function createStarField(ctx: Context, side: SkySide) {
  const stars = arrangeStars(side);
  const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  halo.addColorStop(0, '#8cb5ff66');
  halo.addColorStop(0.4, '#83aaff20');
  halo.addColorStop(1, '#83aaff00');

  return (time: number, width: number, height: number, quiet: boolean, progress: number) => {
    const density = side === 'left' || quiet ? 1600 : 620;
    const count = Math.min(stars.length, Math.max(40, Math.round((width * height) / density)));
    const scale = Math.max(0.92, Math.min(1.3, height / 810));
    const brightness = side === 'left' || quiet ? 0.6 : 1;
    for (let i = 0; i < count; i++) {
      const star = stars[i]!;
      const drift = time * (0.12 + star.zoom * 0.07);
      const x = star.x * width + 11 * star.zoom * Math.sin(drift + star.phase);
      // 为近星预留更长的纵向行程，到页尾仍有星点从下方进入。
      const travel = height * 0.4 * star.parallax;
      const y =
        star.y * (height + travel) -
        progress * travel +
        17 * star.zoom * Math.cos(drift * 0.83 + star.phase);
      // 每颗星有自己的明暗周期。细星轻微闪动，近处亮星的星芒和微光一同舒展。
      const wave = Math.sin(time * (0.85 + star.zoom * 0.74) + star.phase);
      const pulse = star.glow ? 1 + 0.32 * wave : 1;
      ctx.globalAlpha = brightness * (0.61 + (star.glow ? 0.36 : 0.2) * wave);
      if (star.glow) {
        const radius = star.glow * scale * pulse;
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(radius, radius);
        ctx.fillStyle = halo;
        ctx.fillRect(-1, -1, 2, 2);
        ctx.restore();
      }
      sparkle(ctx, x, y, star.size * scale * pulse, star.color, star.ray);
    }
    ctx.globalAlpha = 1;
  };
}

// 复用旋转与向量对象，避免每帧每个星轨重复分配堆内存。
const ORBIT_ROTATION = new Euler(0, 0, 0, 'ZXY');
const ORBIT_POINT = new Vector3();

function createCrescentPainter(ctx: Context) {
  let cachedRadius = -1;
  let cachedFill: CanvasGradient | null = null;
  return (x: number, y: number, size: number) => {
    const r = size * 0.38;
    if (cachedRadius !== r || !cachedFill) {
      const fill = ctx.createLinearGradient(r, -r, 0, r);
      fill.addColorStop(0, '#9ebefb');
      fill.addColorStop(0.52, '#f4f4ff');
      fill.addColorStop(1, '#a8a0ea');
      cachedRadius = r;
      cachedFill = fill;
    }
    ctx.save();
    ctx.translate(x, y);
    // 与月詠立绘一致，弧背在右，下方的月尖伸向左下，伴星落在开口内。
    ctx.rotate(0.46);
    ctx.fillStyle = cachedFill;
    ctx.shadowBlur = 12;
    ctx.shadowColor = '#a3c9ff';
    ctx.beginPath();
    ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2);
    ctx.ellipse(0, 0, r * 0.8, r, 0, Math.PI / 2, -Math.PI / 2, true);
    ctx.fill();
    ctx.shadowBlur = 0;
    sparkle(ctx, -0.23 * r, -0.2 * r, 0.18 * r, '#fff4d6');
    sparkle(ctx, -0.48 * r, -0.54 * r, 0.064 * r, SILVER);
    ctx.restore();
  };
}

// 星轨由空间圆环旋转后按深度透视投影，亮度和大小随远近变化。
function orbit(
  ctx: Context,
  centerX: number,
  centerY: number,
  radius: number,
  angle: number,
  index: number,
) {
  ORBIT_ROTATION.set(
    1.04 + 0.08 * index + 0.06 * Math.sin(angle),
    0.08 * Math.cos(angle),
    -0.47 + 0.04 * Math.sin(angle * 0.8),
    'ZXY',
  );
  function project(a: number) {
    ORBIT_POINT.set(Math.cos(a), Math.sin(a), 0).applyEuler(ORBIT_ROTATION);
    const scale = (radius * 6) / (6 - ORBIT_POINT.z);
    return ORBIT_POINT.set(
      centerX + ORBIT_POINT.x * scale,
      centerY + ORBIT_POINT.y * scale,
      ORBIT_POINT.z,
    );
  }
  ctx.strokeStyle = '#b0caff61';
  ctx.lineWidth = 0.75;
  ctx.setLineDash(index === 1 ? [1, 5] : []);
  ctx.beginPath();
  for (let i = 0; i <= 112; i++) {
    const { x, y } = project((i * TURN) / 112);
    ctx.lineTo(x, y);
  }
  ctx.stroke();
  for (let i = 0; i < 6; i++) {
    const { x, y, z } = project(angle + (i * TURN) / 6);
    ctx.globalAlpha = 0.63 + z * 0.28;
    sparkle(ctx, x, y, (i % 2 ? 1.2 : 3.7) * (1 + z * 0.22), index === 1 ? '#ffe7c2' : SILVER);
  }
  ctx.globalAlpha = 1;
}

export function createSkyPainter(canvas: HTMLCanvasElement, side: SkySide) {
  const ctx = canvas.getContext('2d');
  const paintStars = ctx && createStarField(ctx, side);
  const paintCrescent = ctx && createCrescentPainter(ctx);
  let width = 0,
    height = 0;
  function resize() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
  }
  // 与 ReadingSky 的插画定位一致，轨道中心随留白和可用高度变化。
  function composition(workspace: boolean, moonlit: boolean, progress: number) {
    if (side === 'left') return { x: -width * 0.18, y: height * 0.71 - progress * 8, size: 0 };
    if (side === 'preview') return { x: width * 0.5, y: height * 0.5, size: height * 0.48 };
    const size = workspace
      ? Math.min(width * 0.44, height * 0.2)
      : Math.min(width * 0.76, height * 0.25, 156);
    return {
      x: width * (workspace ? 0.76 : 0.5),
      y: height * moonlitCenterY(progress),
      size: moonlit ? size * MOONLIT_SCALE : size,
    };
  }
  function paint(
    time: number,
    style: ReadingBackgroundSettings['style'] | 'stars',
    workspace = false,
    progress = 0,
  ) {
    if (!ctx || !width || !height) return;
    ctx.clearRect(0, 0, width, height);
    paintStars?.(time, width, height, workspace || style === 'stars', progress);
    if (style === 'stars' && side === 'right') return;
    const left = side === 'left';
    const { x, y, size } = composition(workspace, style === 'moonlit', progress);
    if (!left && style === 'orbit' && size >= 40) paintCrescent?.(x, y, size);
    const radius = left ? width * 1.1 : size * (style === 'orbit' ? 0.77 : 0.88);
    for (let i = 0; i < (left ? 2 : 3); i++) {
      orbit(
        ctx,
        x,
        y,
        radius * [1, 1.09, 1.38][i]!,
        i * 1.77 + (time * TURN) / [79, -105, 123][i]!,
        i,
      );
    }
  }
  return { paint, resize };
}
