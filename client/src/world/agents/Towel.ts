import { type Camera, type Color, Group, type Material, type Mesh, MeshStandardNodeMaterial, type Object3D, type Quaternion, type Vector3 } from 'three/webgpu';
import { loadGLTF } from '../engine/assets';
import { CANVAS } from '../life/dressing';
import type { Mood } from './Person';

// An agent past its plot's seats: its laptop on a beach towel, in the row along
// the plot's front (District.towel). In People it stands in for a Person: the
// same badge, name, tool-call pops, pick, beam, edge arrow and card, without a
// body. The towel is the beach's own model, tinted from the beach's colours. The
// laptop's screen is on while the agent works, waits on you or has finished, and
// off once it has gone stale.

/** The beach's colours, for the towels. */
export const TOWEL_TINTS = CANVAS.length;

let model: Promise<Object3D> | null = null;
const towelModel = () => (model ??= loadGLTF('/assets/street/towel.gltf').then((g) => g.scene));

/** A dark screen (the shared lit one glows with the time of day). */
const screenOff = new MeshStandardNodeMaterial({ color: 0x14161c, roughness: 0.35, metalness: 0 });

export class Towel {
  readonly root = new Group();
  /** Towels have no avatar (People keeps avatars unique among the people). */
  readonly avatarId = '';
  readonly transitioning = false;
  reducedMotion = false;
  /** Where its laptop comes from (People sets it); null until the desk laptops have loaded. */
  laptopOf: (() => Object3D | null) | null = null;
  private laptop: Object3D | null = null;
  private screen: { mesh: Mesh; lit: Material } | null = null;
  private mood: Mood | null = null;

  constructor(
    readonly id: string,
    at: { position: Vector3; quaternion: Quaternion },
    /** Index into the beach's colours. */
    readonly tint: number,
  ) {
    this.root.name = `towel:${id}`;
    this.root.position.copy(at.position);
    this.root.quaternion.copy(at.quaternion);
    towelModel()
      .then((scene) => {
        const towel = scene.clone(true);
        towel.traverse((o) => {
          const mesh = o as Mesh;
          if (!mesh.isMesh) return;
          const mat = (mesh.material as Material).clone() as Material & { color: Color };
          mat.color.multiply(CANVAS[this.tint % CANVAS.length]);
          mesh.material = mat;
          mesh.receiveShadow = true;
        });
        this.root.add(towel);
      })
      .catch((err) => console.warn('Towel failed to load', err));
  }

  setMood(mood: Mood) {
    this.mood = mood;
    this.paintScreen();
  }

  update(_dt: number, _camera: Camera, inView = true) {
    if (this.root.visible !== inView) this.root.visible = inView;
    if (this.laptop || !this.laptopOf) return;
    const laptop = this.laptopOf();
    if (!laptop) return;
    // On the towel's back half, its screen facing the plot's front (where the
    // camera usually looks from), so a lit or dark screen reads from the street.
    laptop.position.set(0, 0.02, -0.25);
    this.root.add(laptop);
    laptop.traverse((o) => {
      const mesh = o as Mesh;
      if (mesh.isMesh && (mesh.material as Material).name === 'screen') this.screen = { mesh, lit: mesh.material as Material };
    });
    this.laptop = laptop;
    this.paintScreen();
  }

  private paintScreen() {
    if (this.screen) this.screen.mesh.material = this.mood === 'doze' ? screenOff : this.screen.lit;
  }

  /** Where the badge and the tool-call icons float: just above the laptop. */
  headPosition(out: Vector3): Vector3 {
    return this.root.localToWorld(out.set(0, 0.5, 0));
  }

  dispose() {
    this.root.removeFromParent();
  }
}
