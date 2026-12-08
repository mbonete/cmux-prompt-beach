import {
  AdditiveBlending,
  Color,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicNodeMaterial,
  Object3D,
  PlaneGeometry,
  Quaternion,
  Raycaster,
  type Camera,
  type Ray,
  type Material,
  type Mesh,
  type Scene,
  Vector3,
} from 'three/webgpu';
import {
  attribute,
  bool,
  cameraPosition,
  dot,
  float,
  fract,
  instancedBufferAttribute,
  int,
  materialEmissive,
  positionWorld,
  pow,
  screenCoordinate,
  smoothstep,
  texture,
  uniform,
  uniformArray,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import type { MeshStandardNodeMaterial } from 'three/webgpu';
import { aoAtlas, mergeStatic, type MergeSource } from '../engine/merge';
import { loadGLTF, loadJSON } from '../engine/assets';
import { InstancedModel } from '../engine/instancer';
import { levelEmission, perInstanceEmission } from '../engine/materials';
import { Beam, PlotOutline, STATE_COLORS } from './markers';
import { HANGOUT, PLOTS, PLOT_COUNT } from './layout';
import { beachHeight, onSidewalk } from '../env/ground';

// The plots: a fixed building per plot (authored), always present. A vacant
// plot sits shuttered and dark; when a repo moves in its windows and neon come
// on, its outline lights in the repo's colour, and its tag appears. Buildings
// and props are instanced across plots.

export type PlotKey = number | 'hangout';

export interface Spot {
  position: Vector3;
  quaternion: Quaternion;
  kind: 'desk' | 'lounger' | 'stool' | 'bench' | 'steps' | 'standing';
  seatH: number;
  tableH: number;
}

export interface PlotState {
  key: PlotKey;
  occupied: boolean;
  /** A repo that has no sessions right now (kept 7 days): tag and outline dimmed. */
  dormant: boolean;
  color: Color;
  needs: boolean;
}

interface BuildingManifest {
  assets: Record<string, { kind: string; files: string[] }>;
  /** Which building stands where; owned by the buildings kit. Falls back to PLOT_DESIGN. */
  layout?: { plots?: string[]; hangout?: string };
}

/** Coarse height map of a building type: max height per 2 m cell over a 24 × 20 m area. */
interface HeightGrid {
  cells: Float32Array;
  /**
   * The same area at 0.5 m, from the building's faces (roofs between their
   * corners, the tops of walls) rather than its corners alone: what a click on
   * a wall or a roof lands on. -Infinity where there is no building.
   */
  fine: Float32Array;
  /** The highest point (local metres). */
  top: number;
  /** Everything near the floor at 0.25 m, every material (chairs, stools, counters): where someone can stand. */
  low: Float32Array;
}
const CELL = 2;
const GRID_W = 12; // 24 m along local X (plot 20 m + 2 m each side)
const GRID_D = 10; // 20 m along local Z
const HALF_W = (GRID_W * CELL) / 2;
const HALF_D = (GRID_D * CELL) / 2;
/** What a click on a building lands on: its solid parts and floors (not bulbs, rails, neon or water). */
const BODY = new Set(['stucco', 'trim', 'roof', 'awning', 'wood', 'concrete', 'planter', 'glass_block', 'glass', 'interior', 'terrazzo']);
const FINE = 0.5;
const FINE_W = (GRID_W * CELL) / FINE;
const FINE_D = (GRID_D * CELL) / FINE;
/** The floor map (where someone can stand) is finer still: furniture is close together. */
const LOW = 0.25;
const LOW_W = (GRID_W * CELL) / LOW;
const LOW_D = (GRID_D * CELL) / LOW;

interface PlotRuntime {
  key: PlotKey;
  type: string;
  world: Matrix4;
  inverse: Matrix4;
  /** Index into the per-plot light levels the merged buildings read. */
  slot: number;
  spots: Spot[];
  tag: Vector3;
  beam: Vector3;
  outline: PlotOutline;
  beamFx: Beam;
}

/** Preferred building per plot index; the first one available in the kit is used. */
const PLOT_DESIGN: string[][] = [
  ['plot_deco_hotel'],
  ['plot_beach_cafe', 'plot_diner', 'plot_deco_hotel'],
  ['plot_diner', 'plot_deco_hotel'],
  ['plot_deco_hotel'],
];
const HANGOUT_DESIGN = ['plot_beach_bar', 'plot_beach_cafe', 'plot_deco_hotel'];

/** Pastel stucco tints, cycled across plots so repeated buildings still read as different. */
const PASTELS = [0xf6c5c0, 0xbfe9dc, 0xfae3a8, 0xc8dcf6, 0xe3cff4, 0xf8d5b2, 0xffffff, 0xd8f0c4].map((h) => new Color(h));

/** Neon colours for repos (pink is reserved for "needs you"). */
const REPO_NEON = [0x2fd8ff, 0xffb347, 0xa78bfa, 0x5dffa8, 0xff9f6b, 0x7dd3fc, 0xffd166, 0xd9a4ff, 0x34e3c4, 0xc4f25a].map((h) => new Color(h));

export function repoColor(key: string): Color {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return REPO_NEON[Math.abs(h) % REPO_NEON.length];
}

const BASE = '/assets/buildings/';
/** 32 plots, the beach bar and the co-working. */
const SLOTS = PLOT_COUNT + 2;
/** Materials whose shadows matter; glass, lights, water and floors don't cast. */
// Metal is mostly thin (stool rings, rails, ribs): its shadows were finer than a
// shadow texel and flickered, so it doesn't cast.
const CASTS = new Set(['stucco', 'trim', 'concrete', 'roof', 'wood', 'awning', 'planter', 'glass_block']);


export class District {
  readonly group = new Group();
  private readonly plots = new Map<PlotKey, PlotRuntime>();
  /** Per plot (slot): windows and neon (0.08 vacant … 1 lived in), and terrace bulbs. */
  private readonly windowLit = uniformArray(new Array(SLOTS).fill(0.08), 'float');
  private readonly bulbLit = uniformArray(new Array(SLOTS).fill(0), 'float');
  /** Terrace string lights and lanterns: 0 by day, about 1.5 at night. */
  readonly lampsLevel = uniform(0.1);
  /** Where the plots want palms (from `palm_N` empties), with their heights. */
  readonly palmSpots: { position: Vector3; height: number }[] = [];
  private pools: { mesh: InstancedMesh; lit: InstancedBufferAttribute; owner: PlotKey[] } | null = null;
  /** Laptop screens: glowing where someone lives, more so after dark. */
  readonly screensLevel = uniform(0.6);
  private readonly screens: { attr: InstancedBufferAttribute; owner: PlotKey[] }[] = [];
  private readonly heights = new Map<string, HeightGrid>();
  /**
   * A laptop on the table in front of a seat (key "plot:spot"), shown while
   * someone sits there. Only those in use are drawn: they're kept packed at the
   * front of the instance list (`slot`, -1 when put away).
   */
  private readonly deskItems = new Map<string, { slot: number; matrix: Matrix4 }>();
  private deskModels: { laptop: InstancedModel; inUse: string[] } | null = null;
  /**
   * Where agents past a plot's seats get a towel (with their laptop on it): one
   * row along the plot's front, centre first, then alternating outward.
   */
  private readonly towelRows = new Map<PlotKey, { position: Vector3; quaternion: Quaternion }[]>();
  /** The same laptop as one plain model, for someone working with it on their lap (no table at their seat). */
  private lapModel: Object3D | null = null;
  /** The highest roof in the district (world metres): a pick ray starts looking below it. */
  private tallest = 0;
  /**
   * Per plot (slot): 0 solid … 1 gone, while the camera's lens is inside its
   * building or right against it. The camera never tilts or stops for a
   * building; the building makes way instead.
   */
  private readonly fade = uniformArray(new Array(SLOTS).fill(0), 'float');
  /** Per plot: the world height below which nothing dissolves (its ground floor stays). */
  private readonly fadeFloor = uniformArray(new Array(SLOTS).fill(0), 'float');
  /**
   * How far from the lens a faded building actually dissolves: up to a little
   * short of what you're looking at. Zoomed onto someone at a table, the
   * awning over the lens makes way; their table, seat and counter stay whole.
   */
  private readonly fadeReach = uniform(1e6);
  private readonly fadeHit = new Uint8Array(SLOTS);
  /**
   * Each merged mesh's normal material and its dissolving twin. The twin can
   * discard pixels, which costs Apple GPUs their hidden-surface removal, so it's
   * only swapped in while some building is fading.
   */
  private readonly variants: { mesh: Mesh; solid: Material; dissolve: Material }[] = [];
  private dissolving = false;
  private warming = false;
  readonly windowsLevel = uniform(1);
  readonly neonLevel = uniform(1);

  constructor(private readonly scene: Scene) {
    this.group.name = 'district';
    scene.add(this.group);
  }

  async load(): Promise<void> {
    const manifest = await loadJSON<BuildingManifest>(`${BASE}manifest.json`);
    const available = new Set(Object.entries(manifest.assets).filter(([, a]) => a.kind === 'plot').map(([id]) => id));
    const pick = (prefs: string[]) => prefs.find((p) => available.has(p)) ?? [...available][0];

    const lay = manifest.layout ?? {};
    const prefer = (first: string | undefined, rest: string[]) => pick(first ? [first, ...rest] : rest);
    const slots: { key: PlotKey; x: number; y: number; z: number; rot: number; type: string }[] = [
      ...PLOTS.map((p) => ({ key: p.index as PlotKey, x: p.x, y: 0, z: p.z, rot: p.rot, type: prefer(lay.plots?.[p.index], PLOT_DESIGN[p.index % PLOT_DESIGN.length]) })),
      // The beach bar stands on the sand (its deck sits on posts).
      { key: 'hangout', ...HANGOUT, y: beachHeight(HANGOUT.z, HANGOUT.x), type: prefer(lay.hangout, HANGOUT_DESIGN) },
    ];

    // Load each building type once; read its empties (spots, anchors, props).
    const types = [...new Set(slots.map((s) => s.type))];
    const templates = new Map(await Promise.all(types.map(async (t) => [t, (await loadGLTF(`${BASE}${t}.gltf`)).scene] as const)));
    const t0 = performance.now();

    for (const t of types) this.heights.set(t, heightGrid(templates.get(t)!));
    for (const s of slots) this.tallest = Math.max(this.tallest, s.y + this.heights.get(s.type)!.top);

    const propPlacements = new Map<string, { m: Matrix4; key: PlotKey }[]>();
    const poolSpots: { m: Matrix4; radius: number; color: Color; key: PlotKey }[] = [];
    const floors = new Map<string, Map<string, number>>();
    for (const t of types) {
      let needsRay = false;
      templates.get(t)!.traverse((o) => {
        if (/^light_\d+$/.test(o.name) && (o.userData as { floor_y?: number }).floor_y === undefined) needsRay = true;
      });
      if (needsRay) floors.set(t, lightFloors(templates.get(t)!));
    }
    const sources = new Map<string, MergeSource>(types.map((t) => [t, { template: meshOnly(templates.get(t)!), placements: [] }]));

    slots.forEach((s, i) => {
      const template = templates.get(s.type)!;
      const world = new Matrix4().compose(new Vector3(s.x, s.y, s.z), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), s.rot), new Vector3(1, 1, 1));
      sources.get(s.type)!.placements.push({ matrix: world, tint: PASTELS[i % PASTELS.length], slot: i });
      const spots: Spot[] = [];
      let tag = new Vector3(s.x, 14, s.z);
      let beam = new Vector3(s.x, 0, s.z);
      template.updateMatrixWorld(true);
      template.traverse((o) => {
        const m = new Matrix4().multiplyMatrices(world, o.matrixWorld);
        if (/^spot_\d$/.test(o.name)) {
          const e = o.userData as { spot_kind?: Spot['kind']; spot_index?: number; seat_h?: number; table_h?: number };
          const pos = new Vector3();
          const q = new Quaternion();
          m.decompose(pos, q, new Vector3());
          spots[e.spot_index ?? Number(o.name.slice(5))] = { position: pos, quaternion: q, kind: e.spot_kind ?? 'standing', seatH: e.seat_h ?? 0.46, tableH: e.table_h ?? 0.74 };
        } else if (/^light_\d+$/.test(o.name)) {
          const e = o.userData as { light_radius?: number; light_color?: string; floor_y?: number };
          // The kit says where the floor under each light is; older outputs fall back to a raycast.
          const floor = e.floor_y ?? floors.get(s.type)?.get(o.name) ?? 0.05;
          const local = new Vector3().setFromMatrixPosition(o.matrixWorld);
          local.y = floor + 0.04;
          const at = local.applyMatrix4(world);
          const r = Math.max(1.5, Math.min(7, e.light_radius ?? 3.5));
          poolSpots.push({ m: new Matrix4().compose(at, new Quaternion(), new Vector3(r, 1, r)), radius: r, color: new Color(e.light_color ?? '#ffcf96'), key: s.key });
        } else if (/^palm_\d+$/.test(o.name)) {
          const e = o.userData as { palm_height?: number };
          const at = new Vector3().setFromMatrixPosition(m);
          // On the sand (the beach bar), palms stand on the dunes, not at the deck's origin height.
          if (s.key === 'hangout') at.y = beachHeight(at.z, at.x);
          this.palmSpots.push({ position: at, height: e.palm_height ?? 8 });
        } else if (o.name === 'tag_anchor') tag = new Vector3().setFromMatrixPosition(m);
        else if (o.name === 'beam_anchor') beam = new Vector3().setFromMatrixPosition(m);
        else if (typeof (o.userData as { prop_id?: unknown }).prop_id === 'string') {
          // By its prop_id: the loader strips ':' and '.' from node names, so "prop:…" never matched
          // and no prop was ever placed.
          const id = (o.userData as { prop_id: string }).prop_id;
          if (!PROPS_SHOWN.has(id)) return;
          if (!propPlacements.has(id)) propPlacements.set(id, []);
          propPlacements.get(id)!.push({ m, key: s.key });
        }
      });

      const outline = new PlotOutline();
      outline.group.position.set(s.x, s.y, s.z);
      outline.group.rotation.y = s.rot;
      outline.group.visible = false;
      const beamFx = new Beam();
      beamFx.group.position.copy(beam);
      beamFx.setColumnBase(Math.max(4, tag.y - beam.y - 3));
      this.group.add(outline.group, beamFx.group);
      this.plots.set(s.key, { key: s.key, type: s.type, world, inverse: world.clone().invert(), slot: i, spots, tag, beam, outline, beamFx });
      this.setLit(s.key, 0.08);
      (this.fadeFloor.array as number[])[i] = s.y + 0.45;
    });

    for (const p of this.plots.values()) p.spots.forEach((s, i) => s?.kind === 'lounger' && (p.spots[i] = this.loungerSeat(p, s, i)));

    const t1 = performance.now();
    this.buildMerged([...sources.values()]);
    if (location.search.includes('perf')) console.log(`[prompt-beach] district: buildings loaded at ${Math.round(t0)} ms, read in ${Math.round(t1 - t0)} ms, merged in ${Math.round(performance.now() - t1)} ms`);
    this.buildPools(poolSpots);
    await this.placeProps(propPlacements);
    // (Only laptops the city actually shows: the kit's own are among the props left off.)
    for (const p of this.plots.values()) this.planTowels(p);
    await this.placeDeskItems((propPlacements.get('classic_laptop') ?? []).map(({ m }) => new Vector3().setFromMatrixPosition(m)));
  }

  /** Every plot building, merged by material: one draw per material for the whole district. */
  private buildMerged(sources: MergeSource[]) {
    const atlas = aoAtlas(sources);
    const { parts } = mergeStatic(sources, { tintable: new Set(['stucco']), atlas });
    for (const { mesh, name, detail } of parts) {
      mesh.castShadow = CASTS.has(name) && !detail;
      mesh.receiveShadow = true;
      if (name === 'interior' || name === 'neon_accent' || name === 'bulb') {
        const mat = mesh.material as MeshStandardNodeMaterial;
        const map = mat.emissiveMap ? vec3(texture(mat.emissiveMap, uv()).rgb) : vec3(1, 1, 1);
        // The slot arrives interpolated (3.0 can be 2.9999998): round, never truncate,
        // or windows take a neighbouring plot's light and flicker with the AA jitter.
        const slot = int(attribute('aSlot', 'float').add(0.5));
        const lit = float((name === 'bulb' ? this.bulbLit : this.windowLit).element(slot) as never);
        const level = name === 'interior' ? this.windowsLevel : name === 'bulb' ? this.lampsLevel : this.neonLevel;
        mat.emissiveNode = vec3(materialEmissive).mul(map).mul(lit).mul(level);
      }
      const solid = mesh.material as MeshStandardNodeMaterial;
      const dissolve = solid.clone();
      // (three's types call maskNode a plain Node; it is a boolean node at runtime.)
      dissolve.maskNode = this.keepNode() as never;
      dissolve.maskShadowNode = bool(true) as never; // its shadow stays whole
      this.variants.push({ mesh: mesh as unknown as Mesh, solid, dissolve });
      this.group.add(mesh);
    }
  }

  /**
   * Which pixels of a fading building stay: the same fine dither as the palms'
   * near-camera fade, and everything at ground-floor level (its floor and the
   * furniture standing on it don't vanish under the people).
   */
  private keepNode() {
    const slot = int(attribute('aSlot', 'float').add(0.5));
    const amount = float(this.fade.element(slot) as never);
    const floor = float(this.fadeFloor.element(slot) as never);
    const p = screenCoordinate.xy;
    const ign = fract(float(52.9829189).mul(fract(dot(p, vec2(0.06711056, 0.00583715)))));
    return ign.greaterThanEqual(amount).or(positionWorld.y.lessThan(floor)).or(positionWorld.distance(cameraPosition).greaterThan(this.fadeReach));
  }

  private useDissolve(on: boolean) {
    this.dissolving = on;
    for (const v of this.variants) v.mesh.material = on ? v.dissolve : v.solid;
  }

  /**
   * Builds the dissolving materials' GPU pipelines ahead of the first fade: they
   * stay in place until `compile` is done (nothing is faded, so they draw exactly
   * like the normal ones), as three may only gather what to compile after a wait.
   */
  async warmDissolve(compile: () => Promise<unknown>) {
    this.warming = true;
    this.useDissolve(true);
    try {
      await compile();
    } catch {
      // A failed warm-up only means the first fade compiles on the spot.
    }
    this.warming = false;
  }

  /**
   * A building the lens is inside, or about to touch (2 m ahead, past the near
   * plane at 1 m), dissolves; the rest come back. In fast, so the lens never
   * shows the inside of a wall; out gently once the camera has left it.
   */
  private updateFades(camera: Camera, dt: number) {
    this.fadeHit.fill(0);
    camera.getWorldDirection(fadeDir);
    for (const ahead of [0, 1, 2]) {
      fadeAt.copy(camera.position).addScaledVector(fadeDir, ahead);
      // The building's solid parts only: a string of bulbs or a mast's lines
      // overhead made the lens "inside" a terrace and dissolved the plot.
      for (const p of this.plots.values()) if (this.surfaceAt(p, fadeAt.x, fadeAt.z) > fadeAt.y) this.fadeHit[p.slot] = 1;
    }
    const values = this.fade.array as number[];
    let any = false;
    for (let i = 0; i < SLOTS; i++) {
      const target = this.fadeHit[i];
      const cur = values[i];
      if (cur === target) {
        if (cur) any = true;
        continue;
      }
      let next = cur + (target - cur) * (1 - Math.exp(-dt * (target > cur ? 22 : 5)));
      if (Math.abs(next - target) < 0.01) next = target;
      values[i] = next;
      if (next) any = true;
    }
    if (any !== this.dissolving && !this.warming) this.useDissolve(any);
  }

  /**
   * The building a ray from the lens meets first (a click or the pointer on a
   * wall or a roof), or null. Walks the ray in quarter-cell steps through each
   * plot's fine height map, from the tallest roof down to the ground, testing
   * only plots whose area the ray crosses: a fraction of a millisecond, where
   * testing the 565k triangles took 80. A building the lens is inside has
   * faded away and doesn't count: the click goes to what you see through it.
   */
  buildingOn(ray: Ray): PlotKey | null {
    const o = ray.origin;
    const d = ray.direction;
    if (d.y > -1e-3) return null;
    const t0 = Math.max(0, (o.y - this.tallest) / -d.y);
    const t1 = o.y / -d.y;
    if (t1 <= t0) return null;
    const fade = this.fade.array as number[];
    const near: PlotRuntime[] = [];
    for (const p of this.plots.values()) {
      if (fade[p.slot] > 0.5) continue;
      const e = p.world.elements;
      // Does the segment cross the plot's 30 × 30 m square? (The grid fits inside it at any rotation.)
      const [ax, bx] = slab(o.x, d.x, e[12]);
      const [az, bz] = slab(o.z, d.z, e[14]);
      if (Math.max(t0, ax, az) <= Math.min(t1, bx, bz)) near.push(p);
    }
    if (!near.length) return null;
    // The last step lands exactly on the ground, so a terrace floor a few
    // centimetres up (thinner than a step) is still its plot's.
    for (let t = t0, last = false; !last; t += FINE / 2) {
      last = t >= t1;
      if (last) t = t1;
      const x = o.x + d.x * t;
      const y = o.y + d.y * t;
      const z = o.z + d.z * t;
      for (const p of near) if (this.surfaceAt(p, x, z) > y) return p.key;
    }
    return null;
  }

  /** Top of the building over this ground point by the fine map (world metres), or -Infinity. */
  private surfaceAt(p: PlotRuntime, x: number, z: number): number {
    const e = p.world.elements;
    if (Math.abs(x - e[12]) > 15 || Math.abs(z - e[14]) > 15) return -Infinity;
    fadeLocal.set(x, 0, z).applyMatrix4(p.inverse);
    const gx = Math.floor((fadeLocal.x + HALF_W) / FINE);
    const gz = Math.floor((fadeLocal.z + HALF_D) / FINE);
    if (gx < 0 || gz < 0 || gx >= FINE_W || gz >= FINE_D) return -Infinity;
    const grid = this.heights.get(p.type);
    return grid ? grid.fine[gz * FINE_W + gx] + e[13] : -Infinity;
  }

  /**
   * Is there room to stand here (where the feet go, at floor height `floor`)? No
   * chair, stool, lounger, counter or wall knee-high or more. Someone who'd
   * stand up into one stays seated instead.
   */
  roomToStand(key: PlotKey, x: number, z: number, floor: number): boolean {
    const p = this.plots.get(key);
    const grid = p && this.heights.get(p.type);
    if (!p || !grid) return true;
    for (const [dx, dz] of ROOM) if (this.lowAt(p, x + dx, z + dz) > floor + 0.2) return false;
    return true;
  }

  /**
   * A lounger's spot seats someone facing along it, but the seated pose is a
   * chair's: their shins went down through the cushion. They sit on its edge
   * instead, facing out with their feet on the ground, on a side with room;
   * with no room either side, they stand beside it.
   */
  private loungerSeat(p: PlotRuntime, s: Spot, index: number): Spot {
    const fwd = new Vector3(0, 0, 1).applyQuaternion(s.quaternion).setY(0).normalize();
    const first = ((typeof p.key === 'number' ? p.key : 7) + index) % 2 ? 1 : -1;
    for (const sign of [first, -first]) {
      const out = new Vector3(fwd.z, 0, -fwd.x).multiplyScalar(sign);
      const feet = s.position.clone().addScaledVector(out, LOUNGER_HALF_WIDTH + 0.35);
      if (!this.roomToStand(p.key, feet.x, feet.z, s.position.y)) continue;
      return {
        ...s,
        position: s.position.clone().addScaledVector(out, LOUNGER_HALF_WIDTH - 0.2),
        quaternion: new Quaternion().setFromAxisAngle(UP, Math.atan2(out.x, out.z)),
        seatH: LOUNGER_EDGE_SEAT,
      };
    }
    const beside = s.position.clone().addScaledVector(new Vector3(fwd.z, 0, -fwd.x), LOUNGER_HALF_WIDTH + 0.4);
    return { ...s, kind: 'standing', position: beside };
  }

  /** A laptop for someone's lap, or null until the desk laptops have loaded. Shares geometry and materials. */
  lapLaptop(): Object3D | null {
    return this.lapModel ? this.lapModel.clone() : null;
  }

  /** Shows or puts away the laptop in front of a seat (someone sat down, or left). */
  setDeskItem(key: PlotKey, spot: number, on: boolean) {
    const id = `${key}:${spot}`;
    const item = this.deskItems.get(id);
    const m = this.deskModels;
    if (!item || !m || on === item.slot >= 0) return;
    const list = m.inUse;
    if (on) {
      item.slot = list.length;
      list.push(id);
      m.laptop.set(item.slot, item.matrix);
    } else {
      // The last one in use moves into the freed slot.
      const last = list.pop()!;
      if (last !== id) {
        const moved = this.deskItems.get(last)!;
        moved.slot = item.slot;
        list[item.slot] = last;
        m.laptop.set(moved.slot, moved.matrix);
      }
      item.slot = -1;
    }
    m.laptop.setCount(list.length);
  }

  /**
   * Finds the table in front of each desk and bar seat (walking forward from
   * the seat over the floor map until it reaches the table's height) and puts
   * a laptop there, so whoever sits at a table works on a computer. A seat
   * whose table has no room for one gets nothing; seats that already have a
   * laptop from the building keep it.
   */
  private async placeDeskItems(buildingLaptops: Vector3[]) {
    const plan: { key: string; matrix: Matrix4 }[] = [];
    const fwd = new Vector3();
    const side = new Vector3();
    for (const p of this.plots.values()) {
      p.spots.forEach((s, i) => {
        if (!s || (s.kind !== 'desk' && s.kind !== 'stool')) return;
        fwd.set(0, 0, 1).applyQuaternion(s.quaternion).setY(0).normalize();
        side.set(fwd.z, 0, -fwd.x);
        const top = (d: number, l: number) => this.lowAt(p, s.position.x + fwd.x * d + side.x * l, s.position.z + fwd.z * d + side.z * l) - s.position.y;
        const onTable = (d: number, l: number) => Math.abs(top(d, l) - s.tableH) < 0.08;
        let edge = -1;
        for (let d = 0.2; d <= 0.9 && edge < 0; d += 0.05) if (onTable(d, 0)) edge = d;
        if (edge < 0) return;
        // Centre of an item this deep and wide, `gap` in from the edge, if all of it is on the table.
        const fits = (depth: number, width: number, gap: number) => {
          const c = edge + gap + depth / 2;
          for (const [d, l] of [[c, 0], [c - depth / 2, -width / 2], [c - depth / 2, width / 2], [c + depth / 2, -width / 2], [c + depth / 2, width / 2]]) if (!onTable(d, l)) return -1;
          return c;
        };
        // A laptop stands back from the edge: leaning on the table to rest, forearms land where it would be.
        const c = fits(0.24, 0.32, 0.2);
        if (c < 0) return;
        const at = s.position.clone().addScaledVector(fwd, c);
        at.y = s.position.y + top(c, 0) + 0.003;
        if (buildingLaptops.some((b) => b.distanceTo(at) < 0.7)) return;
        // A laptop's screen is on its -Z side: turn it to face the seat.
        const yaw = Math.atan2(fwd.x, fwd.z) + Math.PI;
        plan.push({ key: `${p.key}:${i}`, matrix: new Matrix4().compose(at, new Quaternion().setFromAxisAngle(UP, yaw), ONE) });
      });
    }
    if (!plan.length) return;
    let laptop: InstancedModel;
    try {
      const gltf = await loadGLTF('/assets/env/props/classic_laptop/classic_laptop.gltf');
      // The light version (4.5k triangles, not 14k): 30 cm across, it looks the same even from close by.
      const light = gltf.scene.clone(true);
      const drop: Object3D[] = [];
      light.traverse((o) => {
        if ((o as Mesh).isMesh && /lod0/i.test(o.name)) drop.push(o);
      });
      for (const o of drop) o.removeFromParent();
      laptop = new InstancedModel(light, plan.length);
      for (const mesh of laptop.meshes) {
        // Its own materials: the building laptops' screens glow by plot; these are on while someone sits there.
        mesh.material = (mesh.material as Material).clone();
        if ((mesh.material as Material).name !== 'screen') continue;
        (mesh.material as unknown as { emissive: Color }).emissive = new Color(0x8fb8ff);
        perInstanceEmission(mesh, this.screensLevel);
      }
      laptop.setCount(0);
      laptop.addTo(this.group);
      const lap = light.clone(true);
      lap.traverse((o) => {
        const mesh = o as Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = true;
        mesh.material = (mesh.material as Material).clone();
        if ((mesh.material as Material).name !== 'screen') return;
        (mesh.material as unknown as { emissive: Color }).emissive = new Color(0x8fb8ff);
        levelEmission(mesh, this.screensLevel);
      });
      this.lapModel = lap;
    } catch (err) {
      console.warn('Desk laptops failed to load', err);
      return;
    }
    for (const x of plan) this.deskItems.set(x.key, { slot: -1, matrix: x.matrix });
    this.deskModels = { laptop, inUse: [] };
  }

  /** Top of anything near the floor here (world metres), by the 0.25 m floor map, or -Infinity. */
  private lowAt(p: PlotRuntime, x: number, z: number): number {
    const e = p.world.elements;
    fadeLocal.set(x, 0, z).applyMatrix4(p.inverse);
    const gx = Math.floor((fadeLocal.x + HALF_W) / LOW);
    const gz = Math.floor((fadeLocal.z + HALF_D) / LOW);
    if (gx < 0 || gz < 0 || gx >= LOW_W || gz >= LOW_D) return -Infinity;
    const grid = this.heights.get(p.type);
    return grid ? grid.low[gz * LOW_W + gx] + e[13] : -Infinity;
  }

  /** Soft warm pools of light on the terraces at night: additive discs, no real lights. */
  private buildPools(spots: { m: Matrix4; color: Color; key: PlotKey }[]) {
    if (!spots.length) return;
    const geo = new PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    const colors = new InstancedBufferAttribute(new Float32Array(spots.length * 3), 3);
    const lit = new InstancedBufferAttribute(new Float32Array(spots.length), 1);
    spots.forEach((sp, i) => colors.setXYZ(i, sp.color.r, sp.color.g, sp.color.b));
    const mat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
    const d = uv().sub(vec2(0.5)).length().mul(2);
    const falloff = pow(float(1).sub(smoothstep(0, 1, d)), float(2.2));
    const c = instancedBufferAttribute(colors, 'vec3') as unknown as ReturnType<typeof vec2>;
    const l = instancedBufferAttribute(lit, 'float') as unknown as ReturnType<typeof float>;
    mat.colorNode = c.mul(falloff).mul(l).mul(this.lampsLevel).mul(0.42) as never;
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -2;
    const mesh = new InstancedMesh(geo, mat, spots.length);
    spots.forEach((sp, i) => mesh.setMatrixAt(i, sp.m));
    mesh.computeBoundingSphere();
    mesh.renderOrder = 3;
    mesh.name = 'light-pools';
    this.group.add(mesh);
    this.pools = { mesh, lit, owner: spots.map((sp) => sp.key) };
  }

  private async placeProps(placements: Map<string, { m: Matrix4; key: PlotKey }[]>) {
    const env = await loadJSON<{ assets?: Record<string, { files?: string[] }> }>('/assets/env/manifest.json').catch(() => ({ assets: {} as Record<string, { files?: string[] }> }));
    await Promise.all(
      [...placements].map(async ([id, mats]) => {
        const files = env.assets?.[id]?.files ?? [];
        // The manifest lists files relative to env/; without it, fall back to the conventional path.
        const file = files.find((f) => f.endsWith('.gltf')) ?? `props/${id}/${id}.gltf`;
        try {
          const gltf = await loadGLTF(`/assets/env/${file}`);
          // A file can hold several variants (a plant: several clumps); each placement gets one.
          const variants = propVariants(gltf.scene);
          variants.forEach((template, v) => {
            const mine = mats.filter((_, i) => i % variants.length === v);
            if (!mine.length) return;
            const model = new InstancedModel(template, mine.length);
            for (const { m } of mine) model.add(m);
            for (const mesh of model.meshes) {
              const mat = mesh.material as unknown as { name?: string; emissive?: Color };
              if (mat.name !== 'screen') continue;
              mat.emissive = new Color(0x8fb8ff);
              const attr = perInstanceEmission(mesh, this.screensLevel);
              attr.array.fill(0);
              attr.needsUpdate = true;
              this.screens.push({ attr, owner: mine.map((x) => x.key) });
            }
            model.addTo(this.group);
          });
        } catch (err) {
          console.warn(`Prop ${id} failed to load`, err);
        }
      }),
    );
  }


  /** Window and neon glow for one plot (0 = shuttered, 1 = lived in). */
  private setLit(key: PlotKey, value: number) {
    const p = this.plots.get(key);
    if (!p) return;
    // Terrace lights are on where someone lives, low on a dormant plot, off on a vacant one.
    const bulb = value >= 1 ? 1 : value >= 0.2 ? 0.25 : 0;
    (this.windowLit.array as number[])[p.slot] = value;
    (this.bulbLit.array as number[])[p.slot] = bulb;
    for (const sc of this.screens) {
      sc.owner.forEach((k, i) => {
        if (k === key) sc.attr.setX(i, value >= 1 ? 1 : 0);
      });
      sc.attr.needsUpdate = true;
    }
    if (this.pools) {
      this.pools.owner.forEach((k, i) => {
        if (k === key) this.pools!.lit.setX(i, bulb);
      });
      this.pools.lit.needsUpdate = true;
    }
  }

  /** Current light level per plot, and a pending dim (lights dim only once a change holds). */
  private readonly litNow = new Map<PlotKey, number>();
  private readonly dimLater = new Map<PlotKey, { value: number; at: number }>();

  /** Lights come on at once; they dim only if the change holds for a few seconds (no flicker on a blip). */
  private light(key: PlotKey, value: number) {
    const now = performance.now();
    const cur = this.litNow.get(key);
    if (cur === undefined || value >= cur) {
      this.dimLater.delete(key);
      if (cur !== value) {
        this.litNow.set(key, value);
        this.setLit(key, value);
      }
      return;
    }
    const pending = this.dimLater.get(key);
    if (!pending || pending.value !== value) this.dimLater.set(key, { value, at: now + 8000 });
  }

  private settleLights() {
    if (!this.dimLater.size) return;
    const now = performance.now();
    for (const [key, d] of this.dimLater) {
      if (now < d.at) continue;
      this.dimLater.delete(key);
      this.litNow.set(key, d.value);
      this.setLit(key, d.value);
    }
  }

  update(states: PlotState[]) {
    const seen = new Set<PlotKey>();
    for (const s of states) {
      const p = this.plots.get(s.key);
      if (!p) continue;
      seen.add(s.key);
      p.outline.group.visible = s.occupied;
      p.outline.setState(s.needs ? STATE_COLORS.needs : s.color, s.needs, s.dormant);
      p.beamFx.set(s.needs && !s.dormant);
      this.light(s.key, s.occupied ? (s.dormant ? 0.25 : 1) : 0.08);
    }
    for (const [key, p] of this.plots) {
      if (seen.has(key)) continue;
      p.outline.group.visible = false;
      p.beamFx.set(false);
      this.light(key, 0.08);
    }
  }

  /** `lookDistance`: from the lens to what it looks at (a faded building dissolves only short of it). */
  updateCamera(camera: Camera, dt: number, lookDistance = 1e6) {
    this.fadeReach.value = Math.max(0, lookDistance - 2.5);
    this.settleLights();
    const position = camera.position;
    for (const p of this.plots.values()) if (p.beamFx.group.visible) p.beamFx.updateCamera(position.x, position.z);
    this.updateFades(camera, dt);
  }

  setNeonLevel(level: number) {
    for (const p of this.plots.values()) p.outline.setLevel(level);
  }

  /** Highest building point near a ground position (metres), for keeping the camera out of buildings. */
  heightAt(x: number, z: number): number {
    let h = 0;
    const v = new Vector3();
    for (const p of this.plots.values()) {
      const e = p.world.elements;
      if (Math.abs(x - e[12]) > 15 || Math.abs(z - e[14]) > 15) continue;
      v.set(x, 0, z).applyMatrix4(p.inverse);
      const gx = Math.floor((v.x + GRID_W) / CELL);
      const gz = Math.floor((v.z + GRID_D) / CELL);
      if (gx < -1 || gz < -1 || gx > GRID_W || gz > GRID_D) continue;
      const grid = this.heights.get(p.type);
      if (!grid) continue;
      // One cell of slack all round.
      for (let dz = -1; dz <= 1; dz++)
        for (let dx = -1; dx <= 1; dx++) {
          const cx = gx + dx;
          const cz = gz + dz;
          if (cx < 0 || cz < 0 || cx >= GRID_W || cz >= GRID_D) continue;
          h = Math.max(h, grid.cells[cz * GRID_W + cx] + p.world.elements[13]);
        }
    }
    return h;
  }

  spot(key: PlotKey, index: number): Spot | null {
    return this.plots.get(key)?.spots[index] ?? null;
  }

  /** A towel place on a plot (world position, facing the plot's front), or null past the row. */
  towel(key: PlotKey, index: number): { position: Vector3; quaternion: Quaternion } | null {
    return this.towelRows.get(key)?.[index] ?? null;
  }

  /** How many towels fit in a plot's row. */
  towelCount(key: PlotKey): number {
    return this.towelRows.get(key)?.length ?? 0;
  }

  /**
   * Lays out a plot's towel row: the beach's own towels (0.85 x 1.7 m), long
   * side front to back, side by side. A place is clear when the floor under the
   * whole towel is flat (by the 0.25 m floor map), off the street's sidewalk,
   * nothing of the building is overhead, and it keeps a metre from every seat
   * and clear of the palms. On a
   * numbered plot the row runs along the front, just inside the neon outline, or
   * further in where a fence or a terrace leaves too little room there (the deco
   * hotel's); at the beach bar it runs along the sand in front of the deck, just
   * past the bar's neon outline. The
   * first candidate row with at least 80% of the most any row holds wins. Each
   * stretch of clear floor is filled from its middle, and the places are
   * numbered from the plot's centre outward.
   */
  private planTowels(p: PlotRuntime) {
    const grid = this.heights.get(p.type);
    if (!grid) return;
    const hangout = p.key === 'hangout';
    const local = (arr: Float32Array, step: number, w: number, d: number, x: number, z: number) => {
      const gx = Math.floor((x + HALF_W) / step);
      const gz = Math.floor((z + HALF_D) / step);
      return gx < 0 || gz < 0 || gx >= w || gz >= d ? -Infinity : arr[gz * w + gx];
    };
    const floorAt = (x: number, z: number) => {
      const h = local(grid.low, LOW, LOW_W, LOW_D, x, z);
      return h === -Infinity ? 0 : h;
    };
    const inPlot = (v: Vector3) => v.applyMatrix4(p.inverse);
    const seats = p.spots.filter(Boolean).map((s) => inPlot(s.position.clone()));
    const palms = this.palmSpots.map((s) => inPlot(s.position.clone())).filter((v) => Math.abs(v.x) < 15 && Math.abs(v.z) < 14);
    const toWorld = new Vector3();
    const apart = (v: Vector3, cx: number, cz: number) => Math.hypot(Math.max(0, Math.abs(v.x - cx) - TOWEL_W / 2), Math.max(0, Math.abs(v.z - cz) - TOWEL_D / 2));
    const clear = (cx: number, cz: number) => {
      const floor = floorAt(cx, cz);
      for (let i = 0; i <= 4; i++)
        for (let j = 0; j <= 4; j++) {
          const x = cx + (i / 4 - 0.5) * TOWEL_W;
          const z = cz + (j / 4 - 0.5) * TOWEL_D;
          if (Math.abs(floorAt(x, z) - floor) > 0.06) return false;
          if (local(grid.fine, FINE, FINE_W, FINE_D, x, z) > floor + 0.3) return false;
          // The street's sidewalk reaches into the front of some plots, 14 cm up: not in the floor map.
          toWorld.set(x, 0, z).applyMatrix4(p.world);
          if (onSidewalk(toWorld.x, toWorld.z, 0.1)) return false;
        }
      return seats.every((v) => apart(v, cx, cz) >= 1) && palms.every((v) => apart(v, cx, cz) >= 0.6);
    };
    const half = (hangout ? 11 : 9.55) - TOWEL_W / 2;
    const row = (cz: number) => {
      const xs: number[] = [];
      let start: number | null = null;
      const close = (end: number) => {
        if (start === null) return;
        const n = Math.floor((end - start) / (TOWEL_W + TOWEL_GAP) + 1e-6) + 1;
        const first = (start + end) / 2 - ((n - 1) * (TOWEL_W + TOWEL_GAP)) / 2;
        for (let k = 0; k < n; k++) xs.push(first + k * (TOWEL_W + TOWEL_GAP));
        start = null;
      };
      let last = -half;
      for (let x = -half; x <= half + 1e-6; x += 0.1) {
        if (clear(x, cz)) {
          start ??= x;
          last = x;
        } else close(last);
      }
      close(last);
      return xs;
    };
    // Front edges to try: a numbered plot from just inside its outline inward; the
    // beach bar from just outside its outline out onto the sand (between the deck
    // and the outline there's 1.2 m of sand, less than a towel).
    const fronts: number[] = [];
    if (hangout) for (let f = 7.9 + TOWEL_D; f <= 12; f += 0.25) fronts.push(f);
    else for (let f = 7.55; f >= 3.5; f -= 0.25) fronts.push(f);
    const rows = fronts.map((f) => ({ cz: f - TOWEL_D / 2, xs: row(f - TOWEL_D / 2) }));
    const most = Math.max(0, ...rows.map((r) => r.xs.length));
    const pick = rows.find((r) => r.xs.length > 0 && r.xs.length >= most * 0.8);
    if (!pick) return;
    const turn = new Quaternion().setFromRotationMatrix(p.world);
    const places = pick.xs
      .sort((a, b) => Math.abs(a) - Math.abs(b) || a - b)
      .map((x) => {
        const position = new Vector3(x, floorAt(x, pick.cz), pick.cz).applyMatrix4(p.world);
        if (hangout) position.y = beachHeight(position.z, position.x);
        return { position, quaternion: turn.clone() };
      });
    this.towelRows.set(p.key, places);
  }

  tagAnchor(key: PlotKey): Vector3 | null {
    return this.plots.get(key)?.tag ?? null;
  }

  center(key: PlotKey): Vector3 | null {
    const p = this.plots.get(key);
    return p ? new Vector3().setFromMatrixPosition(p.world) : null;
  }

  get keys() {
    return [...this.plots.keys()];
  }

  dispose() {
    this.scene.remove(this.group);
  }
}

/** For each `light_N` empty, the height of the floor below it (local space), found by a downward ray. */
function lightFloors(root: Object3D): Map<string, number> {
  const out = new Map<string, number>();
  root.updateMatrixWorld(true);
  const meshes: Object3D[] = [];
  root.traverse((o) => {
    if ((o as InstancedMesh).isMesh) meshes.push(o);
  });
  const ray = new Raycaster();
  const down = new Vector3(0, -1, 0);
  root.traverse((o) => {
    if (!/^light_\d+$/.test(o.name)) return;
    const from = new Vector3().setFromMatrixPosition(o.matrixWorld);
    ray.set(from, down);
    const hit = ray
      .intersectObjects(meshes, false)
      .find((h) => h.distance > 0.6 && (h.face?.normal.y ?? 0) > 0.7);
    out.set(o.name, hit ? hit.point.y : 0.05);
  });
  return out;
}

const fadeDir = new Vector3();
const fadeAt = new Vector3();
const fadeLocal = new Vector3();
/**
 * The building props that are shown: the potted plants, each in its light
 * version (about 1.2k triangles). The kit also places laptops, lamps, air-con
 * units, chairs and carts (365 in all, 3-5 million triangles, more than the
 * whole city); they stay off.
 */
const PROPS_SHOWN = new Set(['anthurium_botany_01', 'calathea_orbifolia_01']);

/**
 * One template per variant of a prop: the nodes that hold lod0/lod1 children
 * (a plant file lays several clumps side by side), each with only its light
 * version (lod1) where it has one. A prop without such nodes is one template.
 */
function propVariants(scene: Object3D): Object3D[] {
  const groups: Object3D[] = [];
  scene.traverse((o) => {
    if (o.children.some((c) => /^lod[01]$/.test(c.name))) groups.push(o);
  });
  if (!groups.length) return [meshOnly(scene, true)];
  return groups.map((g) => {
    const copy = g.clone(true);
    copy.position.set(0, 0, 0);
    const light = copy.children.some((c) => c.name === 'lod1');
    for (const c of [...copy.children]) if (c.name === (light ? 'lod0' : 'lod1')) c.removeFromParent();
    return copy;
  });
}
const UP = new Vector3(0, 1, 0);
/** Every lounger in the kit is the same: 0.36 m from its middle line (where its spot is) to either edge. */
const LOUNGER_HALF_WIDTH = 0.36;
/**
 * Sitting on a lounger's edge (0.34 m) with a chair's seated pose (0.435 m):
 * lowered all the way, the feet sank into the ground; halfway, neither shows.
 */
const LOUNGER_EDGE_SEAT = 0.385;
/** A towel place: the beach's own towel model (0.85 x 1.7 m), with this much floor between two. */
const TOWEL_W = 0.85;
const TOWEL_D = 1.7;
const TOWEL_GAP = 0.25;
const ONE = new Vector3(1, 1, 1);
/** The footprint of someone standing: the centre and a ring 0.2 m out (body and feet). When unsure, they stay seated. */
const ROOM = [[0, 0], [0.2, 0], [-0.2, 0], [0, 0.2], [0, -0.2], [0.14, 0.14], [-0.14, 0.14], [0.14, -0.14], [-0.14, -0.14]] as const;

/** The stretch of a ray (in its own distance) that lies within 15 m of c along one axis. */
const slabOut: [number, number] = [0, 0];
function slab(origin: number, dir: number, c: number): [number, number] {
  if (Math.abs(dir) < 1e-9) {
    const inside = Math.abs(origin - c) <= 15;
    slabOut[0] = inside ? -Infinity : Infinity;
    slabOut[1] = inside ? Infinity : -Infinity;
    return slabOut;
  }
  const a = (c - 15 - origin) / dir;
  const b = (c + 15 - origin) / dir;
  slabOut[0] = Math.min(a, b);
  slabOut[1] = Math.max(a, b);
  return slabOut;
}

function heightGrid(root: Object3D): HeightGrid {
  const cells = new Float32Array(GRID_W * GRID_D);
  const fine = new Float32Array(FINE_W * FINE_D).fill(-Infinity);
  const low = new Float32Array(LOW_W * LOW_D).fill(-Infinity);
  let top = 0;
  const v = new Vector3();
  const tri = [new Vector3(), new Vector3(), new Vector3()];
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    const mesh = o as InstancedMesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) return;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      top = Math.max(top, v.y);
      const gx = Math.floor((v.x + GRID_W) / CELL);
      const gz = Math.floor((v.z + GRID_D) / CELL);
      if (gx < 0 || gz < 0 || gx >= GRID_W || gz >= GRID_D) continue;
      const k = gz * GRID_W + gx;
      if (v.y > cells[k]) cells[k] = v.y;
    }
    // The fine maps, face by face. `fine`: only the building's body (a string
    // of bulbs or a mast's lines would stand as a solid column down to the
    // pavement under them). `low`: anything within reach of the floor.
    const material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as Material | undefined;
    const body = BODY.has(material?.name ?? '');
    const index = mesh.geometry.index;
    const faces = (index ? index.count : pos.count) / 3;
    for (let f = 0; f < faces; f++) {
      for (let c = 0; c < 3; c++) tri[c].fromBufferAttribute(pos, index ? index.getX(f * 3 + c) : f * 3 + c).applyMatrix4(mesh.matrixWorld);
      if (body) rasterize(fine, tri, FINE, FINE_W, FINE_D);
      if (Math.min(tri[0].y, tri[1].y, tri[2].y) < 1.6) rasterize(low, tri, LOW, LOW_W, LOW_D);
    }
  });
  return { cells, fine, top, low };
}

/**
 * Raises the 0.5 m cells a triangle covers to its height there: along each
 * edge (a wall's top runs between two corners), and across the face at the
 * centres of the cells it covers (a flat roof is mostly empty between its corners).
 */
function rasterize(grid: Float32Array, [a, b, c]: Vector3[], cell: number, w: number, d: number) {
  for (const [p, q] of [
    [a, b],
    [b, c],
    [c, a],
  ]) {
    const steps = Math.max(1, Math.ceil(Math.hypot(q.x - p.x, q.z - p.z) / (cell / 2)));
    for (let s = 0; s <= steps; s++) {
      const u = s / steps;
      const gx = Math.floor((p.x + (q.x - p.x) * u + HALF_W) / cell);
      const gz = Math.floor((p.z + (q.z - p.z) * u + HALF_D) / cell);
      if (gx < 0 || gz < 0 || gx >= w || gz >= d) continue;
      const y = p.y + (q.y - p.y) * u;
      const k = gz * w + gx;
      if (y > grid[k]) grid[k] = y;
    }
  }
  const area = (b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z);
  if (Math.abs(area) < 1e-6) return; // a wall seen from above: its edges did it
  const x0 = Math.max(0, Math.floor((Math.min(a.x, b.x, c.x) + HALF_W) / cell));
  const x1 = Math.min(w - 1, Math.floor((Math.max(a.x, b.x, c.x) + HALF_W) / cell));
  const z0 = Math.max(0, Math.floor((Math.min(a.z, b.z, c.z) + HALF_D) / cell));
  const z1 = Math.min(d - 1, Math.floor((Math.max(a.z, b.z, c.z) + HALF_D) / cell));
  for (let gz = z0; gz <= z1; gz++) {
    const pz = (gz + 0.5) * cell - HALF_D;
    for (let gx = x0; gx <= x1; gx++) {
      const px = (gx + 0.5) * cell - HALF_W;
      const wb = ((px - a.x) * (c.z - a.z) - (c.x - a.x) * (pz - a.z)) / area;
      const wc = ((b.x - a.x) * (pz - a.z) - (px - a.x) * (b.z - a.z)) / area;
      if (wb < 0 || wc < 0 || wb + wc > 1) continue;
      const y = a.y + (b.y - a.y) * wb + (c.y - a.y) * wc;
      const k = gz * w + gx;
      if (y > grid[k]) grid[k] = y;
    }
  }
}

/** A copy of the template keeping only meshes (empties are read separately). */
function meshOnly(root: Object3D, props = false): Object3D {
  const copy = root.clone(true);
  const drop: Object3D[] = [];
  copy.traverse((o) => {
    if (!(o as { isMesh?: boolean }).isMesh && o !== copy && o.children.length === 0) drop.push(o);
    if (props && (o as { isMesh?: boolean }).isMesh && /lod1/i.test(o.name)) drop.push(o);
  });
  for (const o of drop) o.removeFromParent();
  return copy;
}
