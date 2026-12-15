import './setup';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, reactive, type App } from 'vue';
import { normalizeReadingBackground } from '../models/settings';
import ReadingSky from '../components/novel/ReadingSky.vue';
import { createSkyPainter } from '../components/novel/reading-sky';
import ReadingBackground from '../components/novel/ReadingBackground.vue';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('关闭或完全透明时不挂载阅读插画和动画', async () => {
  const preferences = reactive(normalizeReadingBackground({ enabled: false }));
  const host = document.createElement('div');
  app = createApp({ render: () => h(ReadingBackground, { preferences }) });
  app.mount(host);
  expect(host.children).toHaveLength(0);
  Object.assign(preferences, { enabled: true, transparency: 100 });
  await nextTick();
  expect(host.children).toHaveLength(0);
});

it('同一预览切换星轨后去除角色，切后台、减少动态效果和卸载时停止更新', async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const frames = vi.fn((_callback: FrameRequestCallback) => 14);
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', frames);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const disconnect = vi.fn();
  let resize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(fn: () => void) {
        resize = fn;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const preferences = reactive(normalizeReadingBackground());
  const host = document.createElement('div');
  app = createApp({ render: () => h(ReadingSky, { preferences, preview: true, panelOpen: true }) });
  app.mount(host);
  const figure = host.querySelector<SVGElement>('.moonlit-figure');
  expect(figure?.querySelector('image')).not.toBeNull();
  expect(figure?.querySelectorAll('use').length).toBeGreaterThan(1);
  preferences.speed = 1.25;
  await nextTick();
  expect(figure?.style.getPropertyValue('--tempo')).toBe('1.25');
  const edge = host.querySelector<HTMLElement>('.sky-right')!;
  expect(edge.style.getPropertyValue('--mist-tempo')).toBe('1.25');
  preferences.speed = 0.5;
  await nextTick();
  expect(edge.style.getPropertyValue('--mist-tempo')).toBe('0.5');
  expect(host.querySelector('[aria-hidden="true"]')).not.toBeNull();
  expect(frames).toHaveBeenCalled();
  const canvas = host.querySelector('canvas')!;
  const before = canvas.width;
  Object.defineProperty(canvas, 'clientWidth', { value: 300 });
  resize();
  // 不能在 ResizeObserver 回调里同步更改被观察对象的尺寸。
  expect(canvas.width).toBe(before);
  const tick = frames.mock.lastCall?.[0] as FrameRequestCallback;
  tick(performance.now() + 80);
  expect(canvas.width).toBeGreaterThan(before);

  preferences.style = 'orbit';
  await nextTick();
  expect(host.querySelector('.moonlit-figure')).toBeNull();
  cancel.mockClear();
  media.matches = true;
  media.dispatchEvent(new Event('change'));
  expect(cancel).toHaveBeenCalledWith(14);
  frames.mockClear();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  expect(frames).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(frames).toHaveBeenCalledTimes(1);
  cancel.mockClear();
  app.unmount();
  app = undefined;
  expect(disconnect).toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledWith(14);
  frames.mockClear();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(frames).not.toHaveBeenCalled();
});

function mockSkyContext() {
  const gradient = () => ({ addColorStop: vi.fn() });
  const calls = {
    fill: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn<(x: number, y: number, r: number, start: number, end: number) => void>(),
    translate: vi.fn<(x: number, y: number) => void>(),
    ellipse: vi.fn<CanvasRenderingContext2D['ellipse']>(),
    fillRect: vi.fn(),
    scale: vi.fn<(x: number, y: number) => void>(),
    lineTo: vi.fn<(x: number, y: number) => void>(),
    createLinearGradient: gradient,
    createRadialGradient: vi.fn(gradient),
  };
  const ctx = new Proxy(calls, {
    get(target, key) {
      return Reflect.get(target, key) ?? (() => {});
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ...calls, ctx };
}

it('高阅读页保留繁星密度，亮星复用柔光，极大画布有数量上限', () => {
  const { ctx, arc, fillRect, createRadialGradient } = mockSkyContext();
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx);
  vi.spyOn(canvas, 'clientWidth', 'get').mockReturnValue(205);
  const height = vi.spyOn(canvas, 'clientHeight', 'get');
  const painter = createSkyPainter(canvas, 'right');
  function countDots(h: number) {
    height.mockReturnValue(h);
    painter.resize();
    arc.mockClear();
    painter.paint(0, 'moonlit');
    return arc.mock.calls.length;
  }
  const small = countDots(500);
  const tall = countDots(1139);
  expect(tall).toBeGreaterThan(small * 1.7);
  expect(tall).toBeGreaterThan(220);
  expect(fillRect).toHaveBeenCalled();
  expect(createRadialGradient).toHaveBeenCalledTimes(1);
  expect(countDots(8000)).toBeLessThan(500);
});

it('页边星芒和微光错峰舒展和收拢，静止时重绘保持同一帧', () => {
  const { ctx, scale } = mockSkyContext();
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx);
  vi.spyOn(canvas, 'clientWidth', 'get').mockReturnValue(205);
  vi.spyOn(canvas, 'clientHeight', 'get').mockReturnValue(1139);
  const painter = createSkyPainter(canvas, 'right');
  painter.resize();
  function frame(time: number) {
    scale.mockClear();
    painter.paint(time, 'stars');
    return scale.mock.calls.map(([radius]) => radius);
  }
  const initial = frame(0);
  expect(frame(0)).toEqual(initial);
  const changes = frame(0.75).map((radius, i) => radius / initial[i]!);
  expect(Math.max(...changes)).toBeGreaterThan(1.15);
  expect(Math.min(...changes)).toBeLessThan(0.85);
});

it('相同进度对应相同星位，半程位移是全程的一半，远星比近星移动得少', () => {
  const { ctx, arc } = mockSkyContext();
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx);
  vi.spyOn(canvas, 'clientWidth', 'get').mockReturnValue(205);
  vi.spyOn(canvas, 'clientHeight', 'get').mockReturnValue(1139);
  const painter = createSkyPainter(canvas, 'right');
  painter.resize();
  function frame(progress: number) {
    arc.mockClear();
    painter.paint(0, 'stars', false, progress);
    return arc.mock.calls.map(([x, y, radius]) => ({ x, y, radius }));
  }
  const still = frame(0);
  const half = frame(0.5);
  const end = frame(1);
  const shifts = still
    .map(({ x, y, radius }, i) => {
      const delta = y - end[i]!.y;
      expect(end[i]!.x).toBe(x);
      expect(y - half[i]!.y).toBeCloseTo(delta / 2);
      expect(delta).toBeGreaterThan(0);
      expect(delta).toBeLessThan(1139 / 2);
      return { radius, delta };
    })
    .sort((a, b) => a.radius - b.radius);
  expect(shifts[0]!.delta).toBeLessThan(50);
  expect(shifts.at(-1)!.delta).toBeGreaterThan(240);
  expect(frame(0.5)).toEqual(half);
  expect(frame(0)).toEqual(still);
});

it.each(['right', 'preview'] as const)('银蓝新月保留纤细亮边，弧背在右、伴星在左（%s）', (side) => {
  const { ctx, arc, translate, ellipse } = mockSkyContext();
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx);
  vi.spyOn(canvas, 'clientWidth', 'get').mockReturnValue(205);
  vi.spyOn(canvas, 'clientHeight', 'get').mockReturnValue(600);
  const painter = createSkyPainter(canvas, side);
  painter.resize();
  let raysStart = 0;
  ellipse.mockImplementation(() => {
    raysStart = translate.mock.calls.length;
  });
  painter.paint(0, 'orbit');
  const outer = arc.mock.calls.find(([, , radius]) => radius > 10)!;
  const [, , radius, start, end] = outer;
  expect(Math.cos((start + end) / 2)).toBeGreaterThan(0);
  const [, , innerWidth, innerHeight] = ellipse.mock.calls[0]!;
  expect(innerHeight).toBeCloseTo(radius);
  const thickness = (radius - innerWidth) / (2 * radius);
  expect(thickness).toBeGreaterThan(0);
  expect(thickness).toBeLessThanOrEqual(0.12);
  expect(translate.mock.calls[raysStart]![0]).toBeLessThan(0);
  expect(translate.mock.calls[raysStart + 1]![0]).toBeLessThan(0);
});

it.each([false, true])('银蓝星轨的月亮和环轨共用 9% 的阅读行程，普通页面=%s', (workspace) => {
  const { ctx, translate, ellipse, lineTo } = mockSkyContext();
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx);
  vi.spyOn(canvas, 'clientWidth', 'get').mockReturnValue(205);
  vi.spyOn(canvas, 'clientHeight', 'get').mockReturnValue(1000);
  const painter = createSkyPainter(canvas, 'right');
  painter.resize();
  let moonY = 0;
  ellipse.mockImplementation(() => {
    moonY = translate.mock.lastCall![1];
  });
  function frame(progress: number) {
    lineTo.mockClear();
    painter.paint(0, 'orbit', workspace, progress);
    return { moonY, orbitY: lineTo.mock.calls[0]![1] };
  }
  const start = frame(0);
  const half = frame(0.5);
  const end = frame(1);
  expect(start.moonY).toBeCloseTo(305);
  expect(half.moonY).toBeCloseTo(260);
  expect(end.moonY).toBeCloseTo(215);
  expect(start.orbitY - half.orbitY).toBeCloseTo(45);
  expect(start.orbitY - end.orbitY).toBeCloseTo(90);
  expect(frame(0.5)).toEqual(half);
});

it('右面板展开时移除月下读书的人物和环轨，保留星点，静态模式下收起也能恢复', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(116);
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  const { ctx, fill, stroke, lineTo } = mockSkyContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return this.closest('.sky-right') ? ctx : null;
  });
  const host = document.createElement('main');
  const props = reactive({
    tablet: true,
    panelOpen: false,
    preferences: normalizeReadingBackground(),
  });
  app = createApp({ render: () => h(ReadingSky, props) });
  app.mount(host);
  const canvas = host.querySelector('.sky-right canvas');
  expect(host.querySelector('.moonlit-figure')).not.toBeNull();
  expect(stroke).toHaveBeenCalled();
  const firstY = lineTo.mock.calls[0]![1];
  const painter = createSkyPainter(canvas as HTMLCanvasElement, 'right');
  painter.resize();
  lineTo.mockClear();
  painter.paint(0, 'moonlit', false, 0.5);
  expect(firstY - lineTo.mock.calls[0]![1]).toBeCloseTo(27);
  lineTo.mockClear();
  painter.paint(0, 'moonlit', false, 1);
  expect(firstY - lineTo.mock.calls[0]![1]).toBeCloseTo(54);
  // 116px 的窄留白内，收窄的环轨仍围绕原中心，两侧横向延伸不超过 90px。
  expect(Math.max(...lineTo.mock.calls.map(([x]) => Math.abs(x - 58)))).toBeLessThan(90);
  fill.mockClear();
  stroke.mockClear();
  props.panelOpen = true;
  await nextTick();
  expect(host.querySelector('.moonlit-figure')).toBeNull();
  expect(host.querySelector('.sky-right canvas')).toBe(canvas);
  expect(fill).toHaveBeenCalled();
  expect(stroke).not.toHaveBeenCalled();
  expect(props.preferences.style).toBe('moonlit');
  props.panelOpen = false;
  await nextTick();
  expect(host.querySelector('.moonlit-figure')).not.toBeNull();
  expect(stroke).toHaveBeenCalled();
  stroke.mockClear();
  props.preferences.style = 'orbit';
  props.panelOpen = true;
  await nextTick();
  expect(host.querySelector('.moonlit-figure')).toBeNull();
  expect(stroke).toHaveBeenCalled();
});

it('星空和两层云雾按阅读进度停留，忽略侧栏滚动，处理跳转、无滚动空间和减少动态效果', async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  let tick!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    tick = fn;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const host = document.createElement('main');
  const props = reactive({
    tablet: true,
    workspace: false,
    preferences: normalizeReadingBackground(),
  });
  app = createApp({
    render: () =>
      h('div', { class: 'route-outlet' }, [
        h(ReadingSky, props),
        h('div', { class: 'chapter-content-panel' }),
        h('aside', { class: 'book-sidebar' }),
        h('div', { role: 'dialog' }),
        h('div', { class: 'desktop-index' }),
      ]),
  });
  app.mount(host);
  let now = performance.now();
  function animate(n = 1) {
    for (let i = 0; i < n; i++) tick((now += 55));
  }
  function scroll(selector: string, top: number, range = 1000) {
    const el = host.querySelector<HTMLElement>(selector)!;
    Object.defineProperties(el, {
      clientHeight: { value: 600, configurable: true },
      scrollHeight: { value: 600 + range, configurable: true },
    });
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
    animate(2);
    expect(el.scrollTop).toBe(top);
  }
  const progress = (side = 'right') =>
    parseFloat(
      host.querySelector<HTMLElement>('.sky-' + side)!.style.getPropertyValue('--sky-progress') ||
        '0',
    );
  const figureY = () =>
    parseFloat(
      host.querySelector<HTMLElement>('.sky-right')!.style.getPropertyValue('--moonlit-y'),
    );
  expect(figureY()).toBeCloseTo(30.5);
  scroll('aside', 100);
  scroll('[role=dialog]', 70);
  expect(progress()).toBe(0);
  scroll('.chapter-content-panel', 500);
  expect(progress()).toBe(0.5);
  expect(progress('left')).toBe(0.5);
  expect(figureY()).toBeCloseTo(26);
  animate(55);
  expect(progress()).toBe(0.5);
  scroll('.chapter-content-panel', 50000);
  expect(progress()).toBe(1);
  expect(figureY()).toBeCloseTo(21.5);
  scroll('.chapter-content-panel', 50, 100);
  expect(progress()).toBe(0.5);
  scroll('.chapter-content-panel', -10);
  expect(progress()).toBe(0);
  scroll('.chapter-content-panel', 100, 0);
  expect(progress()).toBe(0);
  props.workspace = true;
  await nextTick();
  scroll('[role=dialog]', 800);
  expect(progress()).toBe(0);
  scroll('.desktop-index', 140);
  expect(progress()).toBe(0.14);
  media.matches = true;
  media.dispatchEvent(new Event('change'));
  expect(progress()).toBe(0);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  expect(progress()).toBe(0.14);
});

it('平板工作台页将左侧星空传送至导航栏锚点，右侧仅绘制静谧星点薄雾', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(179);
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(771);
  const { ctx, fill, stroke, ellipse } = mockSkyContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return this.closest('.sky-right') ? ctx : null;
  });
  const rail = document.body.appendChild(document.createElement('div'));
  rail.id = 'reading-sky-rail';
  const host = document.body.appendChild(document.createElement('main'));
  try {
    const props = reactive({
      tablet: true,
      workspace: true,
      preferences: normalizeReadingBackground({ style: 'moonlit' }),
    });
    app = createApp({ render: () => h(ReadingSky, props) });
    app.mount(host);
    await nextTick();
    expect(rail.querySelector('.sky-left.sky-rail')).not.toBeNull();
    expect(host.querySelector('.sky-left')).toBeNull();
    expect(host.querySelector('.moonlit-figure')).toBeNull();
    expect(host.querySelector('.sky-right')?.classList.contains('sky-quiet')).toBe(true);
    expect(fill).toHaveBeenCalled();
    expect(stroke).not.toHaveBeenCalled();

    stroke.mockClear();
    ellipse.mockClear();
    props.preferences.style = 'orbit';
    await nextTick();
    expect(host.querySelector('.moonlit-figure')).toBeNull();
    expect(host.querySelector('.sky-right')?.classList.contains('sky-quiet')).toBe(true);
    expect(stroke).not.toHaveBeenCalled();
    expect(ellipse).not.toHaveBeenCalled();
  } finally {
    app?.unmount();
    app = undefined;
    rail.remove();
    host.remove();
  }
});

it('阅读页右侧留白过窄时收起月詠立绘、新月与环轨，放宽后恢复', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  let onResize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(fn: () => void) {
        onResize = fn;
      }
      observe() {}
      disconnect() {}
    },
  );
  let raf: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    raf = fn;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  let canvasWidth = 68;
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockImplementation(() => canvasWidth);
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(700);
  const { ctx, fill, stroke, ellipse } = mockSkyContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return this.closest('.sky-right') ? ctx : null;
  });
  const host = document.createElement('main');
  const props = reactive({
    tablet: true,
    workspace: false,
    preferences: normalizeReadingBackground({ style: 'moonlit' }),
  });
  app = createApp({ render: () => h(ReadingSky, props) });
  app.mount(host);
  await nextTick();
  expect(host.querySelector('.moonlit-figure')).toBeNull();
  expect(host.querySelector('.sky-right')?.classList.contains('sky-quiet')).toBe(true);
  expect(fill).toHaveBeenCalled();
  expect(stroke).not.toHaveBeenCalled();

  props.preferences.style = 'orbit';
  await nextTick();
  expect(stroke).not.toHaveBeenCalled();
  expect(ellipse).not.toHaveBeenCalled();

  canvasWidth = 158;
  onResize();
  raf?.(performance.now());
  await nextTick();
  expect(stroke).toHaveBeenCalled();
  expect(ellipse).toHaveBeenCalled();

  props.preferences.style = 'moonlit';
  await nextTick();
  expect(host.querySelector('.moonlit-figure')).not.toBeNull();
  expect(host.querySelector('.sky-right')?.classList.contains('sky-reading')).toBe(true);
  expect(host.querySelector('.sky-right')?.classList.contains('sky-quiet')).toBe(false);
});

it('手机模式渲染单画布全宽静谧背景并响应 window 滚动视差', async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  let tick!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    tick = fn;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(730);
  const { ctx, fill, stroke, ellipse } = mockSkyContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
  const host = document.body.appendChild(document.createElement('main'));
  try {
    const props = reactive({
      mobile: true,
      workspace: true,
      preferences: normalizeReadingBackground({ style: 'moonlit' }),
    });
    app = createApp({ render: () => h(ReadingSky, props) });
    app.mount(host);
    await nextTick();
    const right = host.querySelector<HTMLElement>('.sky-right')!;
    expect(host.querySelector('.sky-left')).toBeNull();
    expect(host.querySelector('.moonlit-figure')).toBeNull();
    expect(right.classList.contains('sky-mobile')).toBe(true);
    expect(right.classList.contains('sky-quiet')).toBe(true);
    expect(fill).toHaveBeenCalled();
    expect(stroke).not.toHaveBeenCalled();
    expect(ellipse).not.toHaveBeenCalled();

    Object.defineProperty(document.documentElement, 'scrollHeight', {
      value: 1800,
      configurable: true,
    });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: 500, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    let now = performance.now();
    tick((now += 60));
    tick((now += 60));
    expect(parseFloat(right.style.getPropertyValue('--sky-progress'))).toBeCloseTo(0.5);

    media.matches = true;
    media.dispatchEvent(new Event('change'));
    expect(parseFloat(right.style.getPropertyValue('--sky-progress'))).toBe(0);
  } finally {
    app?.unmount();
    app = undefined;
    host.remove();
  }
});

it('非预览模式窗口失焦时暂停画布与云雾动画，恢复焦点后继续', async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const frames = vi.fn((_callback: FrameRequestCallback) => 42);
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', frames);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const host = document.body.appendChild(document.createElement('main'));
  try {
    const preferences = reactive(normalizeReadingBackground());
    app = createApp({ render: () => h(ReadingSky, { preferences, workspace: true }) });
    app.mount(host);
    await nextTick();
    const right = host.querySelector<HTMLElement>('.sky-right')!;
    expect(frames).toHaveBeenCalled();
    expect(right.classList.contains('sky-paused')).toBe(false);

    cancel.mockClear();
    frames.mockClear();
    window.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(cancel).toHaveBeenCalledWith(42);
    expect(frames).not.toHaveBeenCalled();
    expect(right.classList.contains('sky-paused')).toBe(true);

    window.dispatchEvent(new Event('focus'));
    await nextTick();
    expect(frames).toHaveBeenCalledTimes(1);
    expect(right.classList.contains('sky-paused')).toBe(false);

    app.unmount();
    app = undefined;
    frames.mockClear();
    window.dispatchEvent(new Event('focus'));
    expect(frames).not.toHaveBeenCalled();
  } finally {
    app?.unmount();
    app = undefined;
    host.remove();
  }
});

it('throttled 模式下画布帧间隔放宽至 120ms，普通模式保持 48ms', async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  let tick!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    tick = fn;
    return 7;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  const { ctx, fill } = mockSkyContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
  const host = document.body.appendChild(document.createElement('main'));
  try {
    const props = reactive({
      preferences: normalizeReadingBackground({ style: 'orbit' }),
      workspace: true,
      throttled: true,
    });
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(1000);
    app = createApp({ render: () => h(ReadingSky, props) });
    app.mount(host);
    await nextTick();
    fill.mockClear();

    // 60ms < 120ms：节流模式下跳过重绘
    tick(1060);
    expect(fill).not.toHaveBeenCalled();

    // 130ms >= 120ms：触发重绘
    tick(1130);
    expect(fill).toHaveBeenCalled();

    // 取消节流后，60ms >= 48ms 立即恢复重绘
    props.throttled = false;
    await nextTick();
    fill.mockClear();
    tick(1190);
    expect(fill).toHaveBeenCalled();
    nowSpy.mockRestore();
  } finally {
    app?.unmount();
    app = undefined;
    host.remove();
  }
});
