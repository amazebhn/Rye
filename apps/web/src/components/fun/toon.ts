/**
 * What the companions (capybaraModel.ts, duckModel.ts) are built from: matrices, lofted low-poly meshes, a two-part leg
 * solved from where its foot should be, a walk cycle, and the frame of vertices the renderer (toonRenderer.ts) draws.
 * No asset files: a model is rings joined into tubes, placed with matrices.
 *
 * A model faces +x and stands on y = 0; the camera looks from +z. Every triangle is wound counter-clockwise seen from
 * outside, so the renderer can cull: the fill draws front faces, and the outline draws the back faces of the same mesh
 * pushed out along its smoothed normals (the inverted hull).
 */

export type Vec3 = [number, number, number];
export type Mat4 = Float32Array;
export type Rgb = [number, number, number];

// ---------------------------------------------------------------------------------------------------------------
// Matrices (column-major, as WebGL expects)
// ---------------------------------------------------------------------------------------------------------------

export function identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function multiply(a: Mat4, b: Mat4): Mat4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
  }
  return o;
}

/** a × b × c × … */
export const chain = (...ms: Mat4[]) => ms.reduce((acc, m) => multiply(acc, m));

export function translate(x: number, y: number, z: number): Mat4 {
  const m = identity();
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
}

export function scale(x: number, y: number, z: number): Mat4 {
  const m = identity();
  m[0] = x;
  m[5] = y;
  m[10] = z;
  return m;
}

/** About y: positive turns +x toward -z. */
export function rotateY(a: number): Mat4 {
  const m = identity();
  const c = Math.cos(a);
  const s = Math.sin(a);
  m[0] = c;
  m[2] = -s;
  m[8] = s;
  m[10] = c;
  return m;
}

/** About z: positive turns +x toward +y (nose up). */
export function rotateZ(a: number): Mat4 {
  const m = identity();
  const c = Math.cos(a);
  const s = Math.sin(a);
  m[0] = c;
  m[1] = s;
  m[4] = -s;
  m[5] = c;
  return m;
}

/** About x: positive turns +y toward +z. */
export function rotateX(a: number): Mat4 {
  const m = identity();
  const c = Math.cos(a);
  const s = Math.sin(a);
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  return m;
}

export function perspective(fovY: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovY / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

export function lookAt(eye: Vec3, target: Vec3, up: Vec3 = [0, 1, 0]): Mat4 {
  const z = normalize(sub(eye, target));
  const x = normalize(cross(up, z));
  const y = cross(z, x);
  const m = identity();
  m[0] = x[0]; m[4] = x[1]; m[8] = x[2];
  m[1] = y[0]; m[5] = y[1]; m[9] = y[2];
  m[2] = z[0]; m[6] = z[1]; m[10] = z[2];
  m[12] = -dot(x, eye);
  m[13] = -dot(y, eye);
  m[14] = -dot(z, eye);
  return m;
}

export function transformPoint(m: Mat4, p: Vec3): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

/**
 * How much a direction in `m`'s own space (an eye's outward normal) faces the camera, which looks from +z: 1 straight
 * at it, 0 side-on, below 0 turned away. An eye turned well away is left out: it sits proud of the head, so seen from
 * behind it poked out past the head's outline as a black sliver on the far side.
 */
export function towardCamera(m: Mat4, dir: Vec3): number {
  const x = m[0] * dir[0] + m[4] * dir[1] + m[8] * dir[2];
  const y = m[1] * dir[0] + m[5] * dir[1] + m[9] * dir[2];
  const z = m[2] * dir[0] + m[6] * dir[1] + m[10] * dir[2];
  return z / (Math.hypot(x, y, z) || 1);
}
/** An eye facing further from the camera than this (`towardCamera`) isn't drawn. */
export const EYE_HIDDEN_BELOW = -0.25;

/** Clip-space position (x, y, z, w) of a point. */
export function project(m: Mat4, p: Vec3): [number, number, number, number] {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
    m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15],
  ];
}

function transformDir(m: Mat4, d: Vec3): Vec3 {
  return normalize([m[0] * d[0] + m[4] * d[1] + m[8] * d[2], m[1] * d[0] + m[5] * d[1] + m[9] * d[2], m[2] * d[0] + m[6] * d[1] + m[10] * d[2]]);
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export function normalize(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
export const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
export const mix = (a: Rgb, b: Rgb, t: number): Rgb => {
  const k = clamp01(t);
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
};
export const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------------------------------------------------------
// Meshes
// ---------------------------------------------------------------------------------------------------------------

export const hex = (h: string): Rgb => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];

export interface Mesh {
  /** Per vertex, three per triangle. */
  pos: Vec3[];
  nrm: Vec3[];
  col: Rgb[];
  /** The outline's colour, or null for no outline (an eye, a nose). */
  line: Rgb | null;
}

export interface Ring {
  x: number;
  y: number;
  ry: number;
  rz: number;
}

/**
 * Rings along x joined into a closed, faceted tube with capped ends, wound outward, coloured per vertex by `color`
 * (given the vertex's position). Normals are smoothed over shared positions, for the outline.
 */
export function loft(rings: Ring[], sides: number, color: (p: Vec3) => Rgb, line: Rgb | null, offset = Math.PI / sides): Mesh {
  const ring = (r: Ring): Vec3[] =>
    Array.from({ length: sides }, (_, k) => {
      const a = offset + (k / sides) * Math.PI * 2;
      return [r.x, r.y + r.ry * Math.sin(a), r.rz * Math.cos(a)] as Vec3;
    });
  const pts = rings.map(ring);
  const centre = (i: number): Vec3 => [rings[i].x, rings[i].y, 0];
  const tris: Array<[Vec3, Vec3, Vec3]> = [];
  const push = (a: Vec3, b: Vec3, c: Vec3, inside: Vec3) => {
    const n = cross(sub(b, a), sub(c, a));
    const mid: Vec3 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    tris.push(dot(n, sub(mid, inside)) >= 0 ? [a, b, c] : [a, c, b]);
  };
  for (let i = 0; i < rings.length - 1; i++) {
    const inside: Vec3 = [(rings[i].x + rings[i + 1].x) / 2, (rings[i].y + rings[i + 1].y) / 2, 0];
    for (let k = 0; k < sides; k++) {
      const a = pts[i][k];
      const b = pts[i][(k + 1) % sides];
      const c = pts[i + 1][(k + 1) % sides];
      const d = pts[i + 1][k];
      push(a, b, c, inside);
      push(a, c, d, inside);
    }
  }
  const last = rings.length - 1;
  for (const [i, toward] of [[0, 1], [last, last - 1]] as const) {
    const c = centre(i);
    const inside = add(c, sub(centre(toward), c).map((v) => v * 0.5) as Vec3);
    for (let k = 0; k < sides; k++) push(c, pts[i][k], pts[i][(k + 1) % sides], inside);
  }
  return finish(tris, color, line);
}

function finish(tris: Array<[Vec3, Vec3, Vec3]>, color: (p: Vec3) => Rgb, line: Rgb | null): Mesh {
  const key = (p: Vec3) => `${p[0].toFixed(4)},${p[1].toFixed(4)},${p[2].toFixed(4)}`;
  const sums = new Map<string, Vec3>();
  for (const [a, b, c] of tris) {
    const n = normalize(cross(sub(b, a), sub(c, a)));
    for (const p of [a, b, c]) sums.set(key(p), add(sums.get(key(p)) ?? [0, 0, 0], n));
  }
  const pos = tris.flat();
  return { pos, nrm: pos.map((p) => normalize(sums.get(key(p))!)), col: pos.map(color), line };
}

/** A mesh moved into place once, at build time. */
export function place(mesh: Mesh, m: Mat4): Mesh {
  return { ...mesh, pos: mesh.pos.map((p) => transformPoint(m, p)), nrm: mesh.nrm.map((n) => transformDir(m, n)) };
}

/** The same mesh coloured again, by where each vertex ended up. */
export function paint(mesh: Mesh, color: (p: Vec3) => Rgb): Mesh {
  return { ...mesh, col: mesh.pos.map(color) };
}

export const solid = (c: Rgb) => () => c;

/** A tube built along +x, then turned to hang down -y from the origin (a leg's part). */
export function hanging(rings: Ring[], sides: number, color: (p: Vec3) => Rgb, line: Rgb | null): Mesh {
  return paint(place(loft(rings, sides, solid([0, 0, 0]), line), rotateZ(-Math.PI / 2)), color);
}

/** A flat round patch facing +x, without an outline: an eye, a nose, a nostril, placed with a matrix. */
export const disc = (rz: number, ry: number, depth: number, color: Rgb, sides = 10) =>
  loft(
    [
      { x: 0, y: 0, ry: ry * 0.85, rz: rz * 0.85 },
      { x: depth * 0.5, y: 0, ry, rz },
      { x: depth, y: 0, ry: ry * 0.8, rz: rz * 0.8 },
    ],
    sides,
    solid(color),
    null,
  );

/** Meshes put together into one (they keep their own colours; the first one's outline is used). */
export const merge = (...meshes: Mesh[]): Mesh => ({
  pos: meshes.flatMap((m) => m.pos),
  nrm: meshes.flatMap((m) => m.nrm),
  col: meshes.flatMap((m) => m.col),
  line: meshes[0].line,
});

/**
 * A happy squint, "^": two short bars meeting at the top, a flat patch facing +x like `disc` (y up, z across), `width`
 * across and each bar `thick` thick, so it reads as a caret at the drawn pixels' size.
 */
export function caretEye(width: number, thick: number, depth: number, color: Rgb): Mesh {
  const a = 0.7;
  const half = width / 2 / Math.cos(a) / 2;
  const bar = disc(half, thick / 2, depth, color, 6);
  // Each bar's middle is level with the caret's: its inner end at the peak, its outer end as far below.
  return merge(
    place(bar, chain(translate(0, 0, half * Math.cos(a)), rotateX(a))),
    place(bar, chain(translate(0, 0, -half * Math.cos(a)), rotateX(-a))),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The frame: posed vertices for the renderer
// ---------------------------------------------------------------------------------------------------------------

/** Floats per vertex: position 3, normal 3, colour 3, outline colour 3 + outline weight 1. */
export const VERTEX_FLOATS = 13;

/** One frame's vertices, written into a buffer that is kept between frames. */
export class Frame {
  private data = new Float32Array(VERTEX_FLOATS * 3 * 1024);
  private used = 0;

  begin(): void {
    this.used = 0;
  }

  /**
   * Adds a mesh, placed by `m`. With `floor`, whatever would be below that height is pressed flat onto it: a body
   * settled on the ground rests on a flat belly instead of sinking through.
   */
  emit(mesh: Mesh, m: Mat4, floor = -Infinity): void {
    const need = this.used + mesh.pos.length * VERTEX_FLOATS;
    if (need > this.data.length) {
      const grown = new Float32Array(Math.max(need, this.data.length * 2));
      grown.set(this.data.subarray(0, this.used));
      this.data = grown;
    }
    const out = this.data;
    const line = mesh.line;
    let o = this.used;
    for (let i = 0; i < mesh.pos.length; i++) {
      const p = mesh.pos[i];
      const n = mesh.nrm[i];
      const c = mesh.col[i];
      const nx = m[0] * n[0] + m[4] * n[1] + m[8] * n[2];
      const ny = m[1] * n[0] + m[5] * n[1] + m[9] * n[2];
      const nz = m[2] * n[0] + m[6] * n[1] + m[10] * n[2];
      const nl = Math.hypot(nx, ny, nz) || 1;
      out[o++] = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
      out[o++] = Math.max(floor, m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]);
      out[o++] = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
      out[o++] = nx / nl;
      out[o++] = ny / nl;
      out[o++] = nz / nl;
      out[o++] = c[0];
      out[o++] = c[1];
      out[o++] = c[2];
      out[o++] = line ? line[0] : 0;
      out[o++] = line ? line[1] : 0;
      out[o++] = line ? line[2] : 0;
      out[o++] = line ? 1 : 0;
    }
    this.used = o;
  }

  /** The vertices emitted since `begin` (a view of the kept buffer: use it before the next frame). */
  end(): Float32Array {
    return this.data.subarray(0, this.used);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Legs and walking
// ---------------------------------------------------------------------------------------------------------------

/**
 * One leg's place in a walk cycle. `u` is the cycle (whole numbers are touch-downs); for the first `duty` of it the
 * foot is planted and moves steadily from front (x = 1) to back (x = -1), which is what keeps it still on the ground
 * while the body moves on; for the rest it lifts (lift 0 → 1 → 0) and swings forward again.
 */
export function footStep(u: number, duty: number): { x: number; lift: number } {
  const t = u - Math.floor(u);
  if (t < duty) return { x: 1 - (2 * t) / duty, lift: 0 };
  const s = (t - duty) / (1 - duty);
  return { x: -Math.cos(Math.PI * s), lift: Math.sin(Math.PI * s) };
}

export interface LegAngles {
  /** The whole leg's lean sideways (about x), so the foot can stay put under a rolling body. */
  lean: number;
  /** The upper part's swing from straight down (about z, forward positive). */
  upper: number;
  /** The lower part's bend at the knee, from straight. */
  knee: number;
}

/**
 * The angles that put a two-part leg's end (the ankle) at `foot`, hanging from `hip`. `bend` is which way the knee
 * points: 1 forward (the foot folds back as it lifts), -1 backward (a bird's leg). A foot out of reach is reached for.
 */
export function solveLeg(hip: Vec3, foot: Vec3, upper: number, lower: number, bend: 1 | -1): LegAngles {
  const dx = foot[0] - hip[0];
  const dy = foot[1] - hip[1];
  const dz = foot[2] - hip[2];
  const down = Math.hypot(dy, dz);
  const reach = Math.min(upper + lower - 1e-4, Math.max(Math.abs(upper - lower) + 1e-4, Math.hypot(dx, down)));
  const toward = Math.atan2(dx, down);
  const a = Math.acos(Math.max(-1, Math.min(1, (upper * upper + reach * reach - lower * lower) / (2 * upper * reach))));
  const g = Math.acos(Math.max(-1, Math.min(1, (upper * upper + lower * lower - reach * reach) / (2 * upper * lower))));
  return { lean: Math.atan2(-dz, -dy), upper: toward + bend * a, knee: -bend * (Math.PI - g) };
}

/**
 * The matrices of a solved leg's three parts (upper from the hip, lower from the knee, the foot kept level).
 * `footYaw` turns the foot about the upright: a foot planted while the body turns over it keeps pointing where it did.
 */
export function legMatrices(root: Mat4, hip: Vec3, angles: LegAngles, upper: number, lower: number, footPitch = 0, footYaw = 0): { upper: Mat4; lower: Mat4; foot: Mat4 } {
  const up = chain(root, translate(hip[0], hip[1], hip[2]), rotateX(angles.lean), rotateZ(angles.upper));
  const low = chain(up, translate(0, -upper, 0), rotateZ(angles.knee));
  const foot = chain(low, translate(0, -lower, 0), rotateZ(-angles.upper - angles.knee), rotateX(-angles.lean), rotateY(footYaw), rotateZ(footPitch));
  return { upper: up, lower: low, foot };
}

/**
 * Where a foot goes when the body is turning as it steps: the place the walk gives it, swung about the upright
 * through `pivotX` (the point the model turns about). A planted foot (`step.x` going from 1 to -1) is swung against
 * the turn by exactly what the body turns in that time, so it stays where it is on the ground while the body comes
 * round over it; lifted, it swings on round to its next place. `turn` is radians of turn per walk cycle.
 */
export function turnedFoot(foot: Vec3, pivotX: number, stepX: number, turn: number, duty: number): { foot: Vec3; yaw: number } {
  const yaw = (stepX * turn * duty) / 2;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const x = foot[0] - pivotX;
  return { foot: [pivotX + c * x + s * foot[2], foot[1], -s * x + c * foot[2]], yaw };
}

// ---------------------------------------------------------------------------------------------------------------
// What a companion is
// ---------------------------------------------------------------------------------------------------------------

export interface Pose {
  /** Facing: 0 = to the right (+x), π = to the left; -π/2 = toward the camera. */
  yaw: number;
  /** Walk cycle phase (radians) and how much of it shows (0 standing, 1 walking, a little over when it hurries). */
  phase: number;
  walk: number;
  /** How fast it is turning, radians of yaw per walk cycle: its feet step round by this (see `turnedFoot`). */
  turn: number;
  /** 0 standing, 1 settled down on the ground (lying, legs folded under). */
  sit: number;
  /** 0 standing, 1 sitting up on its haunches: rump down, front legs straight (the capybara; the duck has no such pose). */
  haunch: number;
  /** Head down to eat off the ground, 0–1. */
  eat: number;
  /** Asleep, 0–1 (only ever while settled). */
  doze: number;
  /** Head turn and nod. */
  headYaw: number;
  headPitch: number;
  /** 1 open, 0 shut. */
  eyes: number;
  /** A twitch, 0–1: the capybara's ear, the duck's tail. */
  twitch: number;
  /** Being petted, 0–1. */
  pet: number;
  /** Mouth open, 0–1 (the duck's quack). */
  call: number;
  /** The thing on its head, 0 (none) to 1 (there): the capybara's yuzu. */
  prop: number;
  /** Seconds, for breathing while it stands about. */
  time: number;
  // The small things it does now and then (Companion.tsx's acts). Each is 0 when it isn't doing it.
  /** A yawn, 0–1: head up, eyes shut (the duck opens its bill; the capybara has no mouth). */
  yawn: number;
  /** A stretch, 0–1: the capybara bows (front down, front feet forward, head up); the duck stretches its wings and neck. */
  stretch: number;
  /** The head tipped to one side, radians (a curious tilt). */
  tilt: number;
  /** A shake, radians of roll, swinging quickly either way. */
  shake: number;
  /** Off the ground, in the model's units: a little hop. */
  hop: number;
  /** The duck preening: head turned back to its wing, nibbling, 0–1. */
  preen: number;
  /** The duck flapping its wings once, 0–1. */
  flap: number;
  /** A seasonal hat on its head (hats.ts), or none. */
  hat?: HatKind | null;
  /** How the hat's soft top is swinging (hatSway.ts), or none: still. */
  hatSway?: HatSway | null;
  /**
   * Written by the model as it draws a hat (the one thing a build writes): the hat's foot in the model's world, with
   * its size, so the sway can follow how the head moves. Null when no hat was drawn.
   */
  hatBase?: Mat4 | null;
  /**
   * Development builds only: where the hat's top was drawn in the model's world, bent and as built, so the development
   * tools can measure how far the sway moves it on screen (`__ryeCompanion.state().top`).
   */
  hatTop?: [Vec3, Vec3] | null;
  /** Off the ground: held by its back, or falling (carry.ts). Null on its feet. */
  hold?: Hold | null;
  /** How far its legs hang loose, 0 (on the ground) to 1 (dangling), and how much they paddle while they do, 0–1. */
  dangle?: number;
  paddle?: number;
  /** The capybara's parachute, 0 (none) to 1 (open); folding, it shrinks back to nothing. */
  chute?: number;
  /** Bouncing on the trampoline (carry.ts `Bounce`, its distances in the model's units), or none. */
  bounce?: PoseBounce | null;
}

/**
 * Its body on the trampoline (carry.ts `dipPose`, `hopPose`): `crouch` lowers its hips (model units; its feet stay
 * where they are, so its legs fold), `squash` makes its body shorter and wider (+) or taller (-), `reach` puts its
 * feet that far below where they stand (model units, off the bed only), `air` tucks and splays its legs (the duck
 * spreads its wings), `headDip` dips its head and `flop` its ears or tail (below 0: perked up), `joy` a happy squint
 * (over a half: its eyes are "^").
 */
export interface PoseBounce {
  crouch: number;
  squash: number;
  reach: number;
  air: number;
  headDip: number;
  flop: number;
  joy: number;
}

/** No bounce: what the models use when `pose.bounce` is unset. */
export const NO_POSE_BOUNCE: PoseBounce = { crouch: 0, squash: 0, reach: 0, air: 0, headDip: 0, flop: 0, joy: 0 };

/**
 * Where the whole model is while it is off the ground (picked up, or falling): its own point `point` (model units) is
 * put at `at` in the model's world, its body pitched nose-up about that point by `tilt`, turned by its yaw, and the
 * lot swung in the picture's plane by `swing` about a pivot `pivot` above `at` (a hand on its back: 0; a parachute's
 * canopy: higher), with a little `twist` about the upright. The canvas is placed so that `at` is under the hand, or on
 * the path of the fall (Companion.tsx).
 */
export interface Hold {
  at: Vec3;
  point: Vec3;
  tilt: number;
  swing: number;
  pivot: number;
  twist: number;
}

/**
 * The model's placement: on the ground (a hop lifts it), else by `pose.hold`. `middle` is the x the model turns about
 * on the ground (its feet step round it).
 */
export function rootOf(pose: Pose, middle = 0): Mat4 {
  const h = pose.hold;
  if (!h) return chain(translate(0, pose.hop, 0), rotateY(pose.yaw), translate(-middle, 0, 0));
  return chain(
    translate(h.at[0], h.at[1] + h.pivot, h.at[2]),
    rotateZ(h.swing),
    translate(0, -h.pivot, 0),
    rotateY(pose.yaw + h.twist),
    rotateZ(h.tilt),
    translate(-h.point[0], -h.point[1] + pose.hop, -h.point[2]),
  );
}

/** Below this the ground presses a part flat: never while it is off the ground, where nothing is below it. */
export const floorOf = (pose: Pose) => (pose.hold ? -Infinity : 0);

/**
 * Where a foot hangs when it is off the ground, in the model's own space: straight down under its hip as the world
 * sees it (the body is pitched by `tilt`, so that is back and down in the model's terms), the leg nearly straight, and
 * paddling slowly and loosely, each leg on its own beat (`beat`, 0–1), forward and back and a little up. Not panicked:
 * well under a stride a second.
 */
export function hangingFoot(hip: Vec3, reach: number, tilt: number, time: number, beat: number, paddle: number): Vec3 {
  const a = time * Math.PI * 2 * 0.55 + beat * Math.PI * 2;
  const along = Math.sin(a) * 0.05 * paddle;
  const up = (0.5 + 0.5 * Math.cos(a)) * 0.03 * paddle;
  const len = reach - up;
  // Straight down in the world, in the model's terms: back and down when it is pitched nose-up.
  const dx = -Math.sin(tilt) * len + Math.cos(tilt) * along;
  const dy = -Math.cos(tilt) * len - Math.sin(tilt) * along;
  return [hip[0] + dx + 0.03, hip[1] + dy, hip[2] * 1.05];
}

/** `a` and `b` mixed by `k` (0 all `a`). */
export const mixVec = (a: Vec3, b: Vec3, k: number): Vec3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/**
 * The hat's top swinging behind the head: `back` bends it toward the tail and `side` toward the animal's left (+z),
 * both radians at the top; `up` is how far the top lags along the hat (a fraction of its height: + stretched, - squashed);
 * `droop` (0–1) lets a soft top sag, asleep.
 */
export interface HatSway {
  back: number;
  side: number;
  up: number;
  droop: number;
}

/**
 * How a hat's top moves on one animal (hatSway.ts): the spring's swings a second and how damped it is (1: it settles
 * without swinging back), how much of each step's bob comes back as a bounce, and how much of the damping is against
 * the air rather than the head (`drag`, 0–1), which makes the top trail behind while the head moves and ease back after,
 * as cloth does; and over how long (seconds) the bend eases toward what the spring says, which smooths out anything
 * quicker than that.
 */
export interface HatFeel {
  swings: number;
  damping: number;
  bounce: number;
  drag: number;
  ease: number;
}

/** The seasonal hats (hats.ts): Christmas, Halloween, New Year. */
export type HatKind = "santa" | "witch" | "party";

/** The small things a companion does now and then while it rests (see `Pose`). */
export type ActKind = "yawn" | "stretch" | "tilt" | "shake" | "hop" | "preen" | "flap";

/**
 * Something small that comes up out of the edge for it to walk over and eat, as pixel art: one or two frames (it
 * sways or wriggles between them), each rows of characters, a "." for nothing and any other for a colour in `colors`.
 */
export interface Treat {
  frames: string[][];
  colors: Record<string, string>;
}

export interface Animal {
  /** Poses the model and writes its vertices. */
  build(pose: Pose, frame: Frame): void;
  /** What it eats, and how far ahead of its middle its mouth is when its head is down to eat (the model's units). */
  treat: Treat;
  mouth: number;
  /**
   * How far ahead of its middle the middle of its drawn body is, three-quarters toward you, in each resting posture
   * (the model's units; measured from screenshots, the drawn pixels' centre of mass): where it stops under a hand.
   */
  centre: { stand: number; sit: number; loaf: number };
  /** Chance that a stop is a nap. */
  napChance: number;
  /** Ground covered by one walk cycle, in the model's units: the planted feet move back by exactly this. */
  stride: number;
  /** Walk cycles a second. */
  cadence: number;
  /**
   * How far it is turned toward the camera while walking, and while facing you (radians from side-on); and how far
   * away from the camera when it turns its back to look up at the chat.
   */
  walkYaw: number;
  frontYaw: number;
  awayYaw: number;
  /**
   * The most it turns in one walk cycle, radians: as much as its feet can step round. Turning is always stepped (the
   * user: "they shouldn't just rotate, they need to step to turn"), so a bigger turn takes more steps.
   */
  turn: number;
  /**
   * How quickly its head follows where it looks: the head is a spring that eases in and out (critically damped, this
   * many radians a second), so a new look never snaps; and how far it turns to look.
   */
  headSpeed: number;
  headRange: number;
  /**
   * Chance that a stop is spent settled down on the ground, or sitting up on its haunches (the rest are spent
   * standing, or asleep: `napChance`), and that it then has its prop.
   */
  settleChance: number;
  sitChance: number;
  propChance: number;
  /** Seconds between twitches while idle, and how long one lasts. */
  twitchEvery: [number, number];
  twitchFor: number;
  /** What petting hits: half its width and its height, in the model's units. */
  halfWidth: number;
  height: number;
  /** A word floated beside it when petting starts, if any. */
  call?: string;
  /** The small things it does now and then, and how likely each is against the others. */
  acts: Partial<Record<ActKind, number>>;
  /** How a seasonal hat's top moves on it, if not the default spring (hatSway.ts). */
  hatFeel?: HatFeel;
  /**
   * Picked up (carry.ts): the point it is held by (the middle of its back), in the model's units, and how far its body
   * then hangs nose-up from level (radians, a few degrees at most: `heldTilt`); and the middle of its body, which a fall
   * carries.
   */
  grip: Vec3;
  holdTilt: number;
  core: Vec3;
}
