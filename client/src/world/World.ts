import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  Color,
  type Group,
  MathUtils,
  Mesh,
  MeshBasicNodeMaterial,
  PCFShadowMap,
  type PerspectiveCamera,
  RingGeometry,
  Scene,
  Timer,
  Vector2,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import { float, sin, uniform } from 'three/tsl';
import { worldTime } from './engine/clock';
import { CameraRig } from './camera/rig';
import { Pipeline, type PipelineParts } from './engine/pipeline';
import { AutoQuality, PRESETS, type QualityLevel, type QualitySetting } from './engine/quality';
import { Lighting } from './env/lighting';
import { SUNSET } from './env/looks';
import { wetness } from './env/materials';
import { Ocean } from './env/ocean';
import { Sky } from './env/sky';
import { Palms, SHADOW_ONLY_LAYER, wind } from './env/palms';
import { beachHeight, buildGround } from './env/ground';
import { Background } from './city/Background';
import { District, repoColor, type PlotKey, type PlotState } from './city/District';
import { BAY_EDGE_X, CITY, HANGOUT, PLOTS, PLOT_COLUMNS, PLOT_D, PLOT_W, STREETS_EW, STREETS_NS } from './city/layout';
import { Cast } from './agents/cast';
import { People } from './agents/People';
import { Life } from './life/Life';
import { Director } from './director';
import { DEFAULT_STALE_MS, laneOf, type Lane } from '../data/derive';
import type { Item, Snapshot, Tick } from '../data/types';
import { Overlay, type Pin } from '../ui/overlay';
import { KIND_ICON, icon } from '../ui/icons';
import { Sightlines } from './camera/sightlines';
import { behindCamera } from './engine/behind';

export interface WorldOptions {
  reducedMotion: boolean;
  quality: QualitySetting;
  onStatus?: (s: WorldStatus) => void;
  /** The graphics device was lost (GPU crash or reset): the city can't draw any more. */
  onLost?: (message: string) => void;
}

export type Pick = { kind: 'agent'; id: string } | { kind: 'plot'; key: PlotKey } | { kind: 'ground'; x: number; z: number };

const LANE_RING: Record<Lane, Color> = {
  needs: new Color(0xff3f8e),
  working: new Color(0x2fd8ff),
  move: new Color(0x5dffa8),
  stale: new Color(0xa49dbd),
  shells: new Color(0xa49dbd),
};

export interface WorldStatus {
  backend: 'webgpu' | 'webgl2';
  quality: QualityLevel;
  fps: number;
}

/** How far the camera stands from someone whose card is open. */
export const FOCUS_DISTANCE = 17;
/** District materials that can stand between the close-up camera and a person. */
const OCCLUDERS = new Set(['stucco', 'trim', 'roof', 'awning', 'wood', 'concrete', 'planter', 'glass_block', 'glass', 'interior']);
/**
 * Close-up angles to try, [yaw offset°, pitch°], nearest the default first:
 * cost = turn / 35° + pitch change / 8°.
 */
const VIEW_CANDIDATES: [number, number][] = (() => {
  const out: [number, number][] = [];
  for (const d of [0, 20, -20, 40, -40, 60, -60, 85, -85, 110, -110, 140, -140, 180])
    for (const p of [27, 34, 41, 48]) out.push([d, p]); // within the rig's 25-65 deg (lower ones were clamped back)
  return out.sort((x, y) => Math.abs(x[0]) / 35 + Math.abs(x[1] - 27) / 8 - (Math.abs(y[0]) / 35 + Math.abs(y[1] - 27) / 8));
})();
/** Closer than this (metres from what the camera looks at), only the focused plot keeps its label. */
const CLOSE_UP_TAGS = 55;
/**
 * Calm: after this long without input (focused or not: on a second screen an
 * unfocused window is still in view), the city stops drawing until something
 * changes. Drawing every frame kept a fanless laptop at about a core plus the
 * GPU, all day. "Keep the city lively" in Settings turns it off.
 */
const CALM_AFTER_MS = 45_000;
/** Drawing time for a change to show (people sitting down or standing up, labels moving). */
const CHANGE_MS = 2500;
/** A new "needs you" gets a few seconds of motion: the wave, the badge, so a glance catches it. */
const NEEDS_MS = 5000;
/** How far a plot's own view stands back (focusPlot). */
const PLOT_VIEW_DISTANCE = 46;

export class World {
  readonly scene = new Scene();
  readonly rig: CameraRig;
  private readonly sky = new Sky();
  private readonly ocean = new Ocean();
  private readonly ground: Group;
  private readonly palmGroups: Group[] = [];
  /** What can block the close-up camera's view of someone (built once the city is in). */
  private readonly sightlines = new Sightlines();
  private readonly lighting: Lighting;
  private pipeline: Pipeline;
  private readonly timer = new Timer();
  private readonly look = SUNSET;
  private qualitySetting: QualitySetting;
  private level: QualityLevel;
  private readonly auto: AutoQuality;
  readonly district: District;
  private readonly background: Background;
  private staleMs = DEFAULT_STALE_MS;
  private lastSnapshot: Snapshot | null = null;
  readonly overlay: Overlay;
  private readonly cast = new Cast();
  private people: People | null = null;
  private life: Life | null = null;
  private readonly plotTags = new Map<PlotKey, { pin: Pin; key: string }>();
  private lastFrame = 0;
  private fpsFrames = 0;
  private fpsSince = performance.now();
  private fps = 0;
  private reducedMotion: boolean;
  private running = false;
  readonly director: Director;
  private idleCamera = true;
  /** Called after each rendered frame, for HTML that follows the world. */
  onFrame: ((camera: PerspectiveCamera, w: number, h: number, now: number) => void) | null = null;
  /** Clicks in the city: a person, a plot, or open ground. */
  onPick: ((p: Pick) => void) | null = null;
  /** The city went calm (stopped drawing) or woke up. */
  onCalm: ((calm: boolean) => void) | null = null;
  /** How long without input before the city goes calm (a field, so tests can shorten it). */
  calmAfterMs = CALM_AFTER_MS;
  private awakeUntil = performance.now() + CALM_AFTER_MS;
  private calm = false;
  private calmWatch = 0;
  private liveMotion = false;
  private lost = false;
  private seen = '';
  private needing = new Set<string>();
  private selected: string | null = null;
  private readonly ring: Mesh;
  private readonly ringColor = uniform(new Color(0x2fd8ff));
  private hoverNdc: Vector2 | null = null;
  private readonly needsAt: Vector3[] = [];

  /** With `?perf` in the URL: GPU milliseconds per frame (WebGPU timestamp queries), newest last. */
  readonly gpuTimes: number[] = [];
  private readonly perf = new URLSearchParams(location.search).has('perf');

  static async create(canvas: HTMLCanvasElement, opts: WorldOptions): Promise<World> {
    const perf = new URLSearchParams(location.search).has('perf');
    // Reversed depth (float): surfaces a few millimetres apart (a door's glass
    // in front of its leaf, a lit window behind its frame) stay resolved even a
    // few hundred metres away, where a standard depth buffer let them take turns
    // winning, and the AA jitter turned that into flicker.
    const renderer = new WebGPURenderer({ canvas, antialias: false, powerPreference: 'high-performance', trackTimestamp: perf, reversedDepthBuffer: true });
    await renderer.init();
    return new World(renderer, canvas, opts);
  }

  private constructor(
    readonly renderer: WebGPURenderer,
    private readonly canvas: HTMLCanvasElement,
    private readonly opts: WorldOptions,
  ) {
    this.reducedMotion = opts.reducedMotion;
    this.qualitySetting = opts.quality;
    this.level = opts.quality === 'auto' ? 'balanced' : opts.quality;
    this.auto = new AutoQuality(this.level);

    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    // Standard (PCF) shadows. Variance shadows looked softer but made three draw
    // every shadow *receiver* into the shadow map too (209 surfaces on top of 67
    // casters, plus two blur passes): about 120 draw calls a frame. PCF draws only
    // casters. Its samples are rotated by a fixed per-pixel pattern, so `radius`
    // (lighting.ts) stays small to keep edges from crawling while the camera moves.
    renderer.shadowMap.type = PCFShadowMap;

    this.rig = new CameraRig(canvas, canvas.clientWidth / Math.max(1, canvas.clientHeight));
    this.rig.reducedMotion = this.reducedMotion;
    // Keep the camera clear of the buildings (a height map read from their geometry).
    this.rig.obstacle = (x, z) => this.district.heightAt(x, z);

    this.ground = buildGround();
    const streetPalms = plantPalms().group;
    this.palmGroups.push(streetPalms);
    this.scene.add(this.sky.mesh, this.ocean.mesh, this.ground, streetPalms);
    this.lighting = new Lighting(renderer, this.scene, this.sky);
    // The sun also sees shadow-only stand-ins (palm fronds without their alpha test).
    this.lighting.sun.shadow.camera.layers.enable(SHADOW_ONLY_LAYER);
    this.district = new District(this.scene);
    this.background = new Background(this.scene);
    this.overlay = new Overlay(canvas.parentElement ?? document.body);

    // The selection ring at the chosen person's feet.
    const ringMat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
    ringMat.colorNode = this.ringColor;
    ringMat.opacityNode = float(0.7).add(sin(worldTime.mul(3)).mul(0.25));
    this.ring = new Mesh(new RingGeometry(0.5, 0.66, 48).rotateX(-Math.PI / 2), ringMat);
    this.ring.visible = false;
    this.ring.renderOrder = 5;
    this.scene.add(this.ring);

    this.director = new Director(this.rig, () => this.needsAt);
    this.rig.onClick = (ndc) => this.handleClick(ndc);
    this.rig.onDoubleClick = (ndc) => this.handleDoubleClick(ndc);
    canvas.addEventListener('pointermove', (e) => {
      if (e.buttons) return;
      const r = canvas.getBoundingClientRect();
      this.hoverNdc = new Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    });
    canvas.addEventListener('pointerleave', () => {
      this.hoverNdc = null;
      this.people?.setHover(null);
      this.setHotPlot(null);
      canvas.classList.remove('is-pointing');
    });

    this.applyQuality(this.level);
    this.pipeline = new Pipeline(renderer, this.scene, this.rig.camera, this.level);
    this.applyLook();
    this.lighting.updateEnvironment(true);
    this.setReducedMotion(this.reducedMotion);
    this.resize();

    new ResizeObserver(() => this.resize()).observe(canvas);
    this.watchPixelRatio();
    // Auto quality tells a battery frame-rate cap apart from a city that's too heavy.
    const battery = (navigator as Navigator & { getBattery?: () => Promise<{ charging: boolean; addEventListener(t: string, f: () => void): void }> }).getBattery;
    void battery
      ?.call(navigator)
      .then((b) => {
        const update = () => (this.auto.onBattery = !b.charging);
        update();
        b.addEventListener('chargingchange', update);
      })
      .catch(() => {});
    // A lost device (the GPU process crashed or reset) used to freeze the city with no word.
    renderer.onDeviceLost = (info) => {
      this.lost = true;
      this.stop();
      this.opts.onLost?.(info?.message || 'the graphics device was lost');
    };
    document.addEventListener('visibilitychange', () => (document.hidden ? this.stop() : this.wake(1000)));
    // Any input anywhere on the page means someone is here: full speed again (and for a while).
    for (const ev of ['pointermove', 'pointerdown', 'wheel', 'keydown', 'touchstart'] as const) {
      window.addEventListener(ev, () => this.wake(this.calmAfterMs), { passive: true, capture: true });
    }
    // Default framing: the district from the land side, the sea and sunset beyond.
    this.rig.flyTo({ target: new Vector3(0, 0, 30), distance: 165 }, 0.01);
  }

  get backend(): 'webgpu' | 'webgl2' {
    const b = this.renderer.backend as { isWebGPUBackend?: boolean };
    return b.isWebGPUBackend ? 'webgpu' : 'webgl2';
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastFrame = performance.now();
    this.renderer.setAnimationLoop((t) => this.frame(t));
  }

  stop() {
    this.running = false;
    this.renderer.setAnimationLoop(null);
  }

  /** Draw (again) for at least `ms`: something changed, or someone is here. */
  wake(ms: number) {
    this.awakeUntil = Math.max(this.awakeUntil, performance.now() + ms);
    if (this.calm) {
      this.calm = false;
      window.clearInterval(this.calmWatch);
      this.onCalm?.(false);
    }
    if (!document.hidden && !this.lost) this.start();
  }

  /** Keep ambient motion going even when nobody is using the city (Settings: Keep the city lively). */
  setLiveMotion(on: boolean) {
    this.liveMotion = on;
    this.wake(this.calmAfterMs);
  }

  /**
   * Nobody is using the city and nothing is moving: stop drawing. A light
   * check keeps watching the camera (a flight started from a list or a card,
   * the framing shift of a card) and the tour, and wakes the city for them;
   * changes from the server wake it in sync().
   */
  private goCalm() {
    this.stop();
    this.calm = true;
    this.onCalm?.(true);
    this.calmWatch = window.setInterval(() => {
      if (this.rig.moving || this.director.running) this.wake(2000);
    }, 400);
  }

  setQuality(q: QualitySetting) {
    this.wake(1000);
    this.qualitySetting = q;
    const level = q === 'auto' ? this.auto.level : q;
    if (level !== this.level) this.rebuildPipeline(level);
  }

  setIdleCamera(on: boolean) {
    this.idleCamera = on;
    this.director.enabled = on && !this.reducedMotion;
    if (!this.director.enabled) this.director.stop();
  }

  setReducedMotion(on: boolean) {
    this.wake(1000);
    this.reducedMotion = on;
    this.rig.reducedMotion = on;
    this.director.enabled = this.idleCamera && !on;
    if (on) this.director.stop();
    this.sky.setMotion(!on);
    this.ocean.setMotion(!on);
    wind.value = on ? 0 : 1;
    this.people?.setReducedMotion(on);
    this.life?.setReducedMotion(on);
  }

  private perfEl: HTMLElement | null = null;
  private perfAcc = { n: 0, frame: 0, cpu: 0, at: 0 };

  /**
   * With ?perf: real numbers on your own screen (a headless browser paces its
   * frames and can't measure the GPU): frame rate, frame and CPU time per frame,
   * draw calls, triangles and quality, every half second.
   */
  private perfReadout(frameMs: number, cpuMs: number, now: number) {
    const a = this.perfAcc;
    a.n++;
    a.frame += frameMs;
    a.cpu += cpuMs;
    if (now - a.at < 500) return;
    if (!this.perfEl) {
      this.perfEl = document.createElement('pre');
      this.perfEl.className = 'perf-readout';
      this.perfEl.setAttribute('aria-hidden', 'true');
      this.canvas.parentElement?.appendChild(this.perfEl);
    }
    const info = this.renderer.info.render;
    const frame = a.frame / a.n;
    this.perfEl.textContent =
      `${(1000 / frame).toFixed(0)} fps · frame ${frame.toFixed(1)} ms · cpu ${(a.cpu / a.n).toFixed(1)} ms\n` +
      `${info.drawCalls} draws · ${(info.triangles / 1e6).toFixed(2)}M tris · ${this.level}`;
    this.perfAcc = { n: 0, frame: 0, cpu: 0, at: now };
  }

  /** With ?perf: rebuild the post-processing without some of its passes, to measure them. */
  perfPipeline(parts: PipelineParts) {
    if (!this.perf) return;
    this.pipeline.dispose();
    this.pipeline = new Pipeline(this.renderer, this.scene, this.rig.camera, this.level, parts);
    this.pipeline.apply(this.look);
    this.resize();
  }

  private rebuildPipeline(level: QualityLevel) {
    this.level = level;
    this.applyQuality(level);
    this.pipeline.dispose();
    this.pipeline = new Pipeline(this.renderer, this.scene, this.rig.camera, level);
    this.pipeline.apply(this.look);
    this.resize();
  }

  private applyQuality(level: QualityLevel) {
    const p = PRESETS[level];
    this.lighting.setShadowMapSize(p.shadowMap);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, p.pixelRatio));
    this.life?.setLevel(level);
  }

  /**
   * Moving the window to a screen with another pixel density (a Retina laptop to
   * an external display) doesn't resize the canvas, so the ResizeObserver never
   * fired: re-apply the render resolution when the density changes.
   */
  private watchPixelRatio() {
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    mq.addEventListener(
      'change',
      () => {
        this.applyQuality(this.level);
        this.resize();
        this.watchPixelRatio();
      },
      { once: true },
    );
  }

  private resize() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (!w || !h) return;
    this.wake(300);
    this.renderer.setSize(w, h, false);
    this.rig.resize(w / h);
    this.rig.viewHeight = h;
  }

  private applyLook() {
    const l = this.look;
    this.sky.apply(l);
    this.lighting.apply(l);
    this.ocean.apply(l);
    this.pipeline?.apply(l);
    this.renderer.toneMappingExposure = l.exposure;
    wetness.value = Math.max(0, l.lamps - 0.3) * 0.6;
    this.district.windowsLevel.value = 0.25 + l.windows * 0.9;
    this.district.neonLevel.value = 0.3 + l.neon * 1.2;
    this.background.windowsLevel.value = 0.1 + l.windows * 1.0;
    this.background.neonLevel.value = 0.2 + l.neon * 1.1;
    this.district.setNeonLevel(0.55 + l.neon * 0.6);
    this.district.lampsLevel.value = 0.12 + l.lamps * 1.5;
    this.district.screensLevel.value = 0.35 + l.lamps * 0.9;
    this.life?.setLamps(l.lamps);
  }

  private frame(now: number) {
    const cpuStart = this.perf ? performance.now() : 0;
    this.timer.update(now);
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);

    // Every frame while the page is visible (people, water and traffic always
    // move, and a throttled frame rate reads as lag); the loop stops when hidden.
    const frameMs = now - this.lastFrame;
    this.lastFrame = now;
    worldTime.value += dt;

    this.director.update(dt);
    this.rig.update(dt);
    const cam = this.rig.camera;
    this.sky.follow(cam.position);
    const view = this.rig.current;
    this.lighting.follow(view.target, view.distance * 0.75);
    this.lighting.updateEnvironment();

    this.people?.update(dt, cam);
    this.life?.update(dt, cam);
    this.district.updateCamera(cam, dt, this.rig.current.distance);
    this.updateRing();
    this.updateHover();
    this.focusTags();
    this.pipeline.render();
    if (this.perf) {
      void this.renderer.resolveTimestampsAsync('render').then((ms) => {
        if (typeof ms !== 'number') return;
        this.gpuTimes.push(ms);
        if (this.gpuTimes.length > 600) this.gpuTimes.shift();
      });
    }
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    this.overlay.update(cam, w, h);
    this.onFrame?.(cam, w, h, now);
    if (this.perf) this.perfReadout(frameMs, performance.now() - cpuStart, now);

    if (this.qualitySetting === 'auto' && !document.hidden) {
      const next = this.auto.sample(frameMs, now);
      if (next) this.rebuildPipeline(next);
    }
    this.fpsFrames++;
    if (now - this.fpsSince > 1000) {
      this.fps = (this.fpsFrames * 1000) / (now - this.fpsSince);
      this.fpsFrames = 0;
      this.fpsSince = now;
      this.opts.onStatus?.({ backend: this.backend, quality: this.level, fps: this.fps });
    }
    if (!this.liveMotion && now > this.awakeUntil && !this.rig.moving && !this.director.running && !this.people?.transitioning) this.goCalm();
  }

  /** Loads the buildings and props. */
  /** With `?perf`: how long each startup stage took (ms since navigation). */
  private mark(label: string) {
    if (this.perf) console.log(`[prompt-beach] ${label}: ${Math.round(performance.now())} ms`);
  }

  async loadCity() {
    this.mark('loading the city');
    const timed = <T,>(label: string, pr: Promise<T>) => pr.then((v) => (this.mark(label), v));
    const [, , castOk] = await Promise.all([
      timed('district ready', this.district.load()),
      timed('skylines ready', this.background.load()),
      timed('cast ready', this.cast.load()).then(
        () => true,
        (err) => (console.warn('No people yet:', err), false),
      ),
    ]);
    // Palms the buildings ask for (planters, the trailer's yard, the beach bar).
    if (this.district.palmSpots.length) {
      const plotPalms = new Palms(5);
      plotPalms.plant(
        this.district.palmSpots.map((p) => p.position),
        this.district.palmSpots.map((p) => p.height),
      );
      this.scene.add(plotPalms.group);
      this.palmGroups.push(plotPalms.group);
    }
    if (castOk) {
      this.people = new People(this.scene, this.cast, this.district, this.overlay);
      this.people.setReducedMotion(this.reducedMotion);
    }
    if (this.lastSnapshot) this.sync(this.lastSnapshot);
    this.mark('people placed');
    this.lighting.updateEnvironment(true);
    this.ocean.bakeSeabed(this.renderer, this.ground);
    this.sightlines.build(
      this.district.group.children.filter((o): o is Mesh => (o as Mesh).isMesh && OCCLUDERS.has(o.name.replace('merged/', ''))),
      this.palmGroups,
    );
    this.mark(`sightlines: ${this.sightlines.triangles} triangles`);
    this.mark('city built');
    // Build every GPU pipeline now, in parallel and off the main thread, instead of
    // one by one inside the first frames (which froze the page for seconds).
    await this.renderer.compileAsync(this.scene, this.rig.camera).catch(() => {});
    this.mark('shaders compiled');
    // The dissolving twins of the building materials (a building the lens enters
    // fades), compiled in the background so the first fade doesn't stall.
    void this.district.warmDissolve(() => this.renderer.compileAsync(this.district.group, this.rig.camera, this.scene)).then(() => this.mark('dissolve shaders compiled'));

    // Background life loads after the reveal; the district comes first.
    const life = new Life(this.scene, castOk ? this.cast : null);
    life.setLevel(this.level);
    life.setReducedMotion(this.reducedMotion);
    life.setLamps(this.look.lamps);
    this.life = life;
    life
      .load()
      .then(() => this.renderer.compileAsync(this.scene, this.rig.camera))
      .then(() => this.mark('background life ready'))
      .catch((err) => console.warn('Background life failed to load:', err));
  }

  setStaleAfter(ms: number) {
    this.staleMs = ms;
    if (this.lastSnapshot) this.sync(this.lastSnapshot);
  }

  /** Applies a server snapshot to the city. */
  sync(snap: Snapshot) {
    this.lastSnapshot = snap;
    const now = Date.now();
    const needsOn = new Set<PlotKey>();
    const busy = new Set<PlotKey>();
    for (const item of snap.items) {
      if (item.phase === 'shell' || item.archived || item.plot === null) continue;
      busy.add(item.plot);
      if (laneOf(item, now, this.staleMs) === 'needs') needsOn.add(item.plot);
    }
    const states: PlotState[] = [];
    for (const [key, p] of Object.entries(snap.world?.plots ?? {})) {
      if (p.plot === 'overflow') continue; // waiting for a plot: its people are at the beach bar
      states.push({ key: p.plot, occupied: true, dormant: !p.active, color: repoColor(key), needs: needsOn.has(p.plot) });
    }
    if (busy.has('hangout')) states.push({ key: 'hangout', occupied: true, dormant: false, color: repoColor('hangout'), needs: needsOn.has('hangout') });
    this.district.update(states);
    this.syncTags(snap);
    this.people?.sync(snap.items, this.staleMs);

    // Something to see in 3D changed (who is where, in which state; which plots are in use): draw for
    // a moment. Titles, phases and helper counts only change labels, which update without it; a
    // working agent's phase flips every few seconds. A new "needs you" gets a few seconds more.
    const shown = snap.items.filter((i) => i.agent && i.phase !== 'shell' && !i.archived && i.plot !== null);
    const seen = shown.map((i) => `${i.surfaceId}:${i.plot}:${i.spot}:${laneOf(i, now, this.staleMs)}`).join('|') + `#${states.map((p) => `${p.key}${p.dormant ? 'd' : ''}${p.needs ? 'n' : ''}`).join(',')}`;
    if (seen !== this.seen) this.wake(CHANGE_MS);
    this.seen = seen;
    const needing = new Set(shown.filter((i) => laneOf(i, now, this.staleMs) === 'needs').map((i) => i.surfaceId));
    if ([...needing].some((id) => !this.needing.has(id))) this.wake(NEEDS_MS);
    this.needing = needing;
  }

  tick(t: Tick) {
    // Tool-call pops are ambient: a calm city stays calm (the counts and badges carry the state).
    if (this.calm) return;
    this.people?.tick(t, this.rig.camera);
  }

  /** Floating name tags over occupied plots: repo name and an icon for its kind. */
  private syncTags(snap: Snapshot) {
    const wanted = new Map<PlotKey, { key: string; name: string; kind: string; dormant: boolean }>();
    for (const [key, p] of Object.entries(snap.world?.plots ?? {})) {
      if (p.plot !== 'overflow') wanted.set(p.plot, { key, name: p.name, kind: p.kind, dormant: !p.active });
    }
    if (snap.items.some((i) => i.plot === 'hangout' && i.phase !== 'shell' && !i.archived)) wanted.set('hangout', { key: 'hangout', name: 'Beach bar', kind: 'other', dormant: false });

    for (const [plot, t] of this.plotTags) {
      if (!wanted.has(plot) || wanted.get(plot)!.key !== t.key) {
        this.overlay.remove(t.pin);
        this.plotTags.delete(plot);
      }
    }
    // Past the seats, agents lie on towels in a row along the plot's front; past
    // the row, the tag shows "+N".
    const extra = new Map<PlotKey, number>();
    for (const i of snap.items) {
      if (i.agent && i.phase !== 'shell' && !i.archived && i.plot !== null && !this.hasPlace(i)) extra.set(i.plot, (extra.get(i.plot) ?? 0) + 1);
    }
    for (const [plot, w] of wanted) {
      let t = this.plotTags.get(plot);
      if (!t) {
        const anchor = this.district.tagAnchor(plot);
        if (!anchor) continue;
        const el = document.createElement('div');
        el.className = 'tag';
        el.dataset.plot = String(plot);
        t = { pin: this.overlay.add(el, anchor, { lift: 6, maxDistance: 520, kind: 'tag' }), key: w.key };
        this.plotTags.set(plot, t);
      }
      const el = t.pin.el;
      const color = repoColor(w.key);
      el.classList.toggle('tag--dormant', w.dormant);
      el.style.setProperty('--repo', `#${color.getHexString()}`);
      const iconName = KIND_ICON[w.kind] ?? 'branch';
      const html = `${icon(iconName, 'i tag__icon')}<span class="tag__name"></span>`;
      if (el.dataset.kind !== iconName) {
        el.innerHTML = html;
        el.dataset.kind = iconName;
      }
      if (el.querySelector('.tag__name')!.textContent !== w.name) t.pin.size = null;
      el.querySelector('.tag__name')!.textContent = w.name;
      const more = extra.get(plot) ?? 0;
      let moreEl = el.querySelector<HTMLElement>('.tag__more');
      if (more && !moreEl) {
        moreEl = document.createElement('span');
        moreEl.className = 'tag__more';
        el.appendChild(moreEl);
      }
      if (moreEl) {
        if (moreEl.hidden !== !more) t.pin.size = null;
        moreEl.hidden = !more;
        moreEl.textContent = `+${more}`;
        moreEl.title = `${more} more here without a seat`;
      }
    }
  }

  // ------------------------------------------------------------ interaction

  private ndcToPick(ndc: Vector2): Pick | null {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const id = this.people?.pick(this.rig.camera, ndc, w, h);
    if (id) return { kind: 'agent', id };
    // A wall or a roof is that building's plot. (Through the ground alone, a
    // click on a building landed behind it: on the street, or the next plot.)
    const building = this.district.buildingOn(this.rig.rayAt(ndc));
    if (building !== null) return { kind: 'plot', key: building };
    const g = this.rig.groundAt(ndc);
    if (!g) return null;
    const key = this.plotAt(g.x, g.z);
    return key !== null ? { kind: 'plot', key } : { kind: 'ground', x: g.x, z: g.z };
  }

  private handleClick(ndc: Vector2) {
    const p = this.ndcToPick(ndc);
    if (p) this.onPick?.(p);
  }

  private handleDoubleClick(ndc: Vector2) {
    const p = this.ndcToPick(ndc);
    if (!p) return;
    if (p.kind === 'agent') this.focusAgent(p.id);
    else if (p.kind === 'plot') this.focusPlot(p.key);
    else this.rig.flyTo({ target: new Vector3(p.x, 0, p.z), distance: Math.min(this.rig.desired.distance, 70) }, 1.1);
  }

  private plotAt(x: number, z: number): PlotKey | null {
    for (const p of PLOTS) if (Math.abs(x - p.x) < PLOT_W / 2 && Math.abs(z - p.z) < PLOT_D / 2) return p.index;
    if (Math.abs(x - HANGOUT.x) < 10 && Math.abs(z - HANGOUT.z) < 8) return 'hangout';
    return null;
  }

  /**
   * In a close-up only the label of the plot being looked at stays: other
   * projects' labels hang high over their plots, and from close by they slid
   * across the scene with every zoom. They come back as the camera pulls out.
   */
  private focusTags() {
    const v = this.rig.current;
    const closeUp = v.distance < CLOSE_UP_TAGS;
    const here = closeUp ? this.plotAt(v.target.x, v.target.z) : null;
    for (const [plot, t] of this.plotTags) t.pin.visible = !closeUp || plot === here;
  }

  /**
   * Is the view already on this plot? Then a click on its building keeps the
   * view (it closes a card, nothing more) instead of pulling back to the plot's
   * overview: you were clicking beside someone, not asking to go there.
   */
  looksAt(key: PlotKey): boolean {
    const v = this.rig.desired;
    return v.distance <= PLOT_VIEW_DISTANCE + 10 && this.plotAt(v.target.x, v.target.z) === key;
  }

  private hoverAt = 0;
  private hotPlot: PlotKey | null = null;
  private updateHover() {
    if (!this.people || !this.hoverNdc) return;
    const now = performance.now();
    if (now - this.hoverAt < 60) return;
    this.hoverAt = now;
    const still = !this.rig.moving;
    const id = still ? this.people.pick(this.rig.camera, this.hoverNdc, this.canvas.clientWidth, this.canvas.clientHeight) : null;
    // A building you could click to go to: the hand, and its project's tag lights up.
    let plot = still && !id ? this.district.buildingOn(this.rig.rayAt(this.hoverNdc)) : null;
    if (plot !== null && this.looksAt(plot)) plot = null;
    this.people.setHover(id);
    this.setHotPlot(plot);
    this.canvas.classList.toggle('is-pointing', Boolean(id) || plot !== null);
  }

  private setHotPlot(plot: PlotKey | null) {
    if (plot === this.hotPlot) return;
    if (this.hotPlot !== null) this.plotTags.get(this.hotPlot)?.pin.el.classList.remove('tag--hot');
    this.hotPlot = plot;
    if (plot !== null) this.plotTags.get(plot)?.pin.el.classList.add('tag--hot');
  }

  /** Selects a person in the world: their ring, their name, and the camera follows. */
  select(id: string | null, lane: Lane | null) {
    this.wake(2500);
    this.selected = id;
    this.people?.setSelected(id);
    if (lane) this.ringColor.value.copy(LANE_RING[lane]);
    if (!id) this.rig.setFollow(null);
  }

  private updateRing() {
    const pos = this.selected ? this.people?.positionOf(this.selected, this.ring.position) : null;
    this.ring.visible = Boolean(pos);
    if (pos) this.ring.position.y += 0.03;
  }

  /** Flies to a framed close-up of someone and keeps them in frame until the user pans. */
  /** Pixels one metre spans at `distance` from the camera (for spacing the card). */
  pxPerMAt(distance: number): number {
    const cam = this.rig.camera;
    return this.canvas.clientHeight / (2 * Math.tan(MathUtils.degToRad(cam.fov / 2)) * distance);
  }

  focusAgent(id: string, seconds = 1.2): boolean {
    this.wake(2500);
    const p = this.people?.positionOf(id, new Vector3());
    if (!p) return false;
    this.rig.poke();
    const yaw = this.rig.desired.yaw;
    // Face them from the street side when we're far off; keep the angle when already close.
    const close = this.rig.desired.target.distanceTo(p) < 40 && this.rig.desired.distance < 60;
    // ...unless a parasol, an awning or a palm is in the way from there: then the nearest clear angle.
    // A towel lies on the floor: aim at its laptop rather than where a seated chest would be.
    const towel = this.people?.onTowel(id) ?? false;
    const aim = (q: Vector3) => (towel ? q.setY(q.y + 0.3) : q.setY(0.9));
    const view = this.clearView(p, close ? yaw : 0, towel ? [0.05, 0.3, 0.5] : [0.85, 1.2, 1.45]);
    this.rig.flyTo({ target: aim(p.clone()), distance: FOCUS_DISTANCE, pitch: view.pitch, yaw: view.yaw }, seconds);
    const follow = new Vector3();
    this.rig.setFollow(() => {
      const q = this.people?.positionOf(id, follow);
      return q ? aim(q) : null;
    });
    return true;
  }

  /** Whether an agent has a place in the city: a seat, or a towel in its plot's row. */
  hasPlace(it: Item): boolean {
    if (it.plot === null) return false;
    return it.spot !== null || (it.towel !== null && this.district.towel(it.plot, it.towel) !== null);
  }

  /**
   * The close-up angle nearest the preferred one (27° down, facing `baseYaw`)
   * from which the person's chest and head are both in sight (or a towel's
   * laptop: `heights` above the ground). Tries turning a little, then from
   * higher up, then further round.
   */
  private clearView(p: Vector3, baseYaw: number, heights: number[]): { yaw: number; pitch: number } {
    const base = { yaw: baseYaw, pitch: MathUtils.degToRad(27) };
    if (!this.sightlines.triangles) return base;
    const target = heights[0] < 0.5 ? p.clone().setY(p.y + 0.3) : p.clone().setY(0.9);
    // A seated person: chest, head and the top of the head must all be in sight.
    const points = heights.map((h) => p.clone().setY(p.y + h));
    // Where the camera will really be: the rig shifts it sideways to make room for the card.
    const perPx = (2 * FOCUS_DISTANCE * Math.tan(MathUtils.degToRad(this.rig.camera.fov / 2))) / Math.max(1, this.canvas.clientHeight);
    const side = (this.rig.shiftPx + this.rig.cardPx) * perPx;
    const pos = new Vector3();
    let best = base;
    let fewest = 4;
    for (const [dYaw, pitchDeg] of VIEW_CANDIDATES) {
      const yaw = baseYaw + MathUtils.degToRad(dYaw);
      const pitch = MathUtils.degToRad(pitchDeg);
      const cp = Math.cos(pitch);
      pos.set(
        target.x + Math.cos(yaw) * side + Math.sin(yaw) * cp * FOCUS_DISTANCE,
        target.y + Math.sin(pitch) * FOCUS_DISTANCE,
        target.z - Math.sin(yaw) * side + Math.cos(yaw) * cp * FOCUS_DISTANCE,
      );
      if (pos.y < this.district.heightAt(pos.x, pos.z) + 1) continue; // inside a building
      const blocked = points.reduce((n, q) => n + Number(this.sightlines.blocked(pos, q)), 0);
      if (blocked === 0) return { yaw, pitch };
      if (blocked < fewest) {
        fewest = blocked;
        best = { yaw, pitch };
      }
    }
    return best;
  }

  focusPlot(key: PlotKey) {
    this.wake(2500);
    const c = this.district.center(key);
    if (!c) return;
    this.rig.poke();
    this.rig.setFollow(null);
    this.rig.flyTo({ target: c.setY(0), distance: PLOT_VIEW_DISTANCE, pitch: MathUtils.degToRad(42) }, 1.4);
  }

  flyToGround(x: number, z: number) {
    this.rig.poke();
    this.rig.setFollow(null);
    this.rig.flyTo({ target: new Vector3(x, 0, z) }, 1.0);
  }

  /** The whole district from the land side. */
  overview() {
    this.wake(2500);
    this.rig.poke();
    this.rig.setFollow(null);
    this.rig.flyTo({ target: new Vector3(0, 0, 30), distance: 165, pitch: MathUtils.degToRad(40), yaw: 0 }, 1.6);
  }

  private readonly anchorTmp = new Vector3();

  /** Screen position (CSS px) of a steady point above someone, and whether it's in front of the camera. */
  screenOf(id: string, out: { x: number; y: number; behind: boolean; pxPerM?: number }): boolean {
    const at = this.people?.anchorOf(id, this.anchorTmp);
    if (!at) return false;
    const cam = this.rig.camera;
    // How many pixels one metre spans at the person, for spacing HTML around them.
    const h = this.canvas.clientHeight;
    const dist = cam.position.distanceTo(at);
    out.pxPerM = h / (2 * Math.tan(MathUtils.degToRad(cam.fov / 2)) * Math.max(1, dist));
    out.behind = behindCamera(cam, at); // before project(), which overwrites `at`
    const v = at.project(cam);
    out.x = (v.x * 0.5 + 0.5) * this.canvas.clientWidth;
    out.y = (-v.y * 0.5 + 0.5) * h;
    return true;
  }

  /** Where the people who need you are (for the idle camera). */
  setNeeds(ids: string[]) {
    this.needsAt.length = 0;
    for (const id of ids) {
      const p = this.people?.positionOf(id, new Vector3());
      if (p) this.needsAt.push(p);
    }
  }

  get peoplePositions() {
    return this.people?.positions() ?? [];
  }

  get view() {
    const v = this.rig.current;
    return { x: v.target.x, z: v.target.z, yaw: v.yaw, distance: v.distance };
  }

  get status(): WorldStatus {
    return { backend: this.backend, quality: this.level, fps: this.fps };
  }
}

/** Palms along the promenade, the street sidewalks and scattered on the beach. */
function plantPalms(): Palms {
  const palms = new Palms();
  const pts: Vector3[] = [];
  let s = 29;
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const avenue = (x: number) => STREETS_NS.some((a) => Math.abs(x - a.x) < a.width / 2 + 3);
  // Never on a plot: the terraces belong to the people.
  const onPlot = (x: number) => PLOT_COLUMNS.some((px) => Math.abs(x - px) < PLOT_W / 2 + 1.5);
  for (let x = CITY.x0 + 4; x < 120; x += 9) pts.push(new Vector3(x + (r() - 0.5) * 2, 0.16, -15.5 + (r() - 0.5)));
  for (const st of STREETS_EW) {
    for (let x = CITY.x0; x < 120; x += 7) {
      const px = x + (r() - 0.5) * 3;
      if (avenue(px) || onPlot(px)) continue;
      pts.push(new Vector3(px, 0.14, st.z - st.width / 2 - 1.1));
      if (!onPlot(px + 8) && !avenue(px + 8)) pts.push(new Vector3(px + 8, 0.14, st.z + st.width / 2 + 1.1));
    }
  }
  for (let i = 0; i < 30; i++) {
    const x = CITY.x0 + 6 + r() * (BAY_EDGE_X - 16 - CITY.x0);
    const z = -26 - r() * 22;
    if (Math.abs(x - HANGOUT.x) < 14 && Math.abs(z - HANGOUT.z) < 12) continue;
    pts.push(new Vector3(x, beachHeight(z, x), z));
  }
  palms.plant(pts, undefined, nearDistrict);
  return palms;
}

/** Where shadows are worth their cost: the district, the promenade and the beach in front of it. */
export function nearDistrict(p: { x: number; z: number }) {
  return p.x > -125 && p.x < 130 && p.z > -75 && p.z < CITY.z1 + 4;
}

