import { Color, PerspectiveCamera, Scene as ThreeScene, Timer, Vector2, Vector3, WebGLRenderer } from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { config } from '../config';
import { Particles } from './Particles';
import postFrag from './shaders/post.frag?raw';

const BG = '#0B0A0D';
const CAMERA_Z = 6;
const FOV = 35;

function hexToVec3(hex: string): Vector3 {
  const n = parseInt(hex.slice(1), 16);
  return new Vector3(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/** Рендерер, камера, постобработка (bloom → зерно и виньетка), resize, пауза во фоне. */
export class Scene {
  readonly renderer: WebGLRenderer;
  readonly camera: PerspectiveCamera;
  readonly scene = new ThreeScene();
  readonly composer: EffectComposer;
  readonly bloom: UnrealBloomPass;
  readonly post: ShaderPass;
  /** Для панели D: кадры, видеокарта, которую реально использует браузер, текущее качество */
  readonly stats = { fps: 0, gpu: '—', quality: 'высокое', dpr: 1, hz: 0 };
  /** Браузер рисует без видеокарты (программно) — сразу облегчённый режим */
  softwareGpu = false;
  /** Автоупрощение при низком fps; выключается параметром ?quality=high */
  adaptive = true;
  /** Вызывается, когда даже облегчённый режим не тянет — main уменьшает число точек */
  onLowPower: (() => void) | null = null;
  private lowPowerSent = false;
  /** Момент старта часов (performance.now) — от него считается ритм удара */
  startedAt = 0;
  onStart: ((startedAt: number) => void) | null = null;
  /** Вызывается каждый кадр перед отрисовкой: (время, pixel ratio) */
  onFrame: ((time: number, pixelRatio: number) => void) | null = null;

  private particles: Particles | null = null;
  private timer = new Timer();
  private running = false;
  private width = 1;
  private height = 1;
  private pixelRatio = 1;
  private fpsAcc = 0;
  private fpsFrames = 0;

  private canvasEl: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvasEl = canvas;
    this.renderer = new WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
    // Какая видеокарта на самом деле рисует сайт: на ноутбуках с двумя картами браузер
    // часто берёт встроенную, а без аппаратного ускорения — рисует процессором
    try {
      const gl = this.renderer.getContext();
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      this.stats.gpu = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    } catch {
      /* имя недоступно — не важно */
    }
    this.softwareGpu = /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(this.stats.gpu);
    this.scene.background = new Color(BG);

    this.camera = new PerspectiveCamera(FOV, 1, 0.1, 100);
    this.camera.position.set(0, 0, CAMERA_Z);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new Vector2(1, 1), config.bloom.strength, config.bloom.radius, config.bloom.threshold);
    // свечение и так размытое — считаем его в половинном разрешении (в 4 раза меньше работы)
    const bloomSetSize = this.bloom.setSize.bind(this.bloom);
    this.bloom.setSize = (w: number, h: number) => bloomSetSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)));
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this.post = new ShaderPass({
      uniforms: {
        tDiffuse: { value: null },
        uTime: { value: 0 },
        uGrain: { value: config.post.grain },
        uVignette: { value: config.post.vignette },
        // sRGB-значения как есть: проход идёт после OutputPass
        uBg: { value: hexToVec3(BG) },
        uResolution: { value: new Vector2(1, 1) },
        uWaves: { value: config.post.waves },
        uWavesDensity: { value: config.post.wavesDensity },
        uScroll: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
      `,
      fragmentShader: postFrag,
    });
    this.composer.addPass(this.post);

    this.resize();
    window.addEventListener('resize', this.resize);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('pointermove', this.onPointer, { passive: true });
    document.documentElement.addEventListener('pointerleave', this.onPointerLeave);
    window.addEventListener('blur', this.onPointerLeave);
    this.timer.connect(document);
  }

  setParticles(p: Particles): void {
    if (this.particles) this.scene.remove(this.particles.points);
    this.particles = p;
    this.scene.add(p.points);
    this.fitParticles();
  }

  /** Видимая ширина и высота на плоскости z = 0. */
  private viewSize(): { w: number; h: number } {
    const h = 2 * CAMERA_Z * Math.tan((FOV * Math.PI) / 360);
    return { w: h * this.camera.aspect, h };
  }

  private fitParticles(): void {
    if (!this.particles) return;
    const { w, h } = this.viewSize();
    this.particles.fit(w, h);
  }

  /** Потолок чёткости: понижается сам, если устройство не тянет (см. adaptQuality) */
  private dprCap = Infinity;
  /** Уменьшение движения: плёночное зерно и узор стоят на месте */
  reducedMotion = false;
  private slowWindows = 0;

  resize = (): void => {
    // Размер берём у canvas: на телефоне он растянут на «большую» высоту экрана (100lvh),
    // поэтому появление и скрытие адресной строки при прокрутке не пересобирает формы
    const w = this.canvasEl.clientWidth || window.innerWidth;
    const h = this.canvasEl.clientHeight || window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, config.render.maxPixelRatio, this.dprCap);
    if (w === this.width && h === this.height && dpr === this.pixelRatio) return;
    this.width = w;
    this.height = h;
    this.pixelRatio = dpr;
    this.stats.dpr = dpr;

    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(this.width, this.height, false);
    this.composer.setPixelRatio(this.pixelRatio);
    this.composer.setSize(this.width, this.height);
    this.post.uniforms.uResolution.value.set(this.width, this.height);

    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();
    this.fitParticles();
  };

  private onVisibility = (): void => {
    if (document.hidden) this.stop();
    else this.start();
  };

  private onPointer = (e: PointerEvent): void => {
    // на телефоне палец прокручивает страницу — частицы от него не разлетаются
    if (e.pointerType === 'touch') return;
    const x = (e.clientX / this.width) * 2 - 1;
    const y = -(e.clientY / this.height) * 2 + 1;
    this.particles?.setPointer(x, y, true);
  };

  private onPointerLeave = (): void => {
    this.particles?.setPointer(0, 0, false);
  };

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer.reset();
    this.startedAt = performance.now();
    this.renderer.setAnimationLoop(this.tick);
    this.onStart?.(this.startedAt);
  }

  stop(): void {
    this.running = false;
    this.renderer.setAnimationLoop(null);
  }

  /**
   * Если кадров меньше ~45 в секунду две проверки подряд — чёткость ниже на ступень (до 1).
   * На ноутбуке с нормальной видеокартой ничего не меняется, на слабом телефоне сайт сам становится плавнее.
   */
  private adaptQuality(): void {
    if (this.stats.fps >= 45) {
      this.slowWindows = 0;
      return;
    }
    if (++this.slowWindows < 2) return;
    this.slowWindows = 0;
    // 1) чёткость ниже на ступень, до 1
    if (this.pixelRatio > 1) {
      this.dprCap = Math.max(1, this.pixelRatio - 0.25);
      this.resize();
      return;
    }
    if (this.stats.fps >= 30) return;
    // 2) свечение выключается
    if (this.bloom.enabled) {
      this.setLight();
      return;
    }
    // 3) меньше точек (один раз)
    if (!this.lowPowerSent) {
      this.lowPowerSent = true;
      this.stats.quality = 'минимальное';
      this.onLowPower?.();
    }
  }

  /** Облегчённый режим: без свечения, чёткость 1. Сразу — если браузер рисует без видеокарты. */
  setLight(): void {
    this.bloom.enabled = false;
    this.dprCap = 1;
    this.stats.quality = 'облегчённое';
    this.resize();
  }

  /**
   * Ровный темп кадров. На экранах выше ~100 Гц рисуем каждое 2-е обновление (144 Гц → 72 к/с),
   * выше ~200 Гц — каждое 3-е: работы меньше, а шаг между кадрами всегда одинаковый.
   * На 60–75 Гц рисуем каждое обновление. (Ограничение «по времени» давало рваный темп:
   * на 75 Гц — около 37 к/с, на 144 Гц — то 2, то 3 обновления между кадрами.)
   */
  private frameSkip = 1;
  private frameIndex = 0;
  private rafSamples: number[] = [];
  private lastRaf = 0;

  private measuredAt = 0;

  private measureRefresh(timestamp: number): void {
    // окно могли перетащить на другой монитор (144 Гц ↔ 75 Гц) — перемеряем каждые 15 с
    if (this.rafSamples.length >= 40) {
      if (timestamp - this.measuredAt < 15000) return;
      this.rafSamples = [];
      this.lastRaf = 0;
    }
    if (this.lastRaf) this.rafSamples.push(timestamp - this.lastRaf);
    this.lastRaf = timestamp;
    if (this.rafSamples.length === 40) {
      const sorted = [...this.rafSamples].sort((a, b) => a - b);
      const hz = 1000 / sorted[20]; // медиана — устойчиво к редким задержкам
      this.frameSkip = hz > 200 ? 3 : hz > 100 ? 2 : 1;
      this.stats.hz = Math.round(hz);
      this.measuredAt = timestamp;
    }
  }

  private tick = (timestamp: number): void => {
    this.measureRefresh(timestamp);
    if (this.frameIndex++ % this.frameSkip !== 0) return;
    this.timer.update(timestamp);
    const delta = Math.min(this.timer.getDelta(), 1 / 20);
    const time = this.timer.getElapsed();

    this.bloom.strength = config.bloom.strength;
    this.bloom.radius = config.bloom.radius;
    this.bloom.threshold = config.bloom.threshold;
    this.post.uniforms.uTime.value = this.reducedMotion ? 0 : time;
    this.post.uniforms.uGrain.value = config.post.grain;
    this.post.uniforms.uVignette.value = config.post.vignette;
    this.post.uniforms.uWaves.value = config.post.waves;
    this.post.uniforms.uWavesDensity.value = config.post.wavesDensity;

    this.particles?.update(time, delta, this.pixelRatio, this.camera.aspect);
    this.onFrame?.(time, this.pixelRatio);
    this.composer.render(delta);

    this.fpsAcc += delta;
    this.fpsFrames++;
    if (this.fpsAcc >= 0.5) {
      this.stats.fps = Math.round(this.fpsFrames / this.fpsAcc);
      this.fpsAcc = 0;
      this.fpsFrames = 0;
      if (time > 3 && this.adaptive) this.adaptQuality();
    }
  };
}
