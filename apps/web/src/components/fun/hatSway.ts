/**
 * The seasonal hat's soft top (the user: "pet hat could move a little"): a point a little above the hat's foot is
 * followed by a weight on a slow, damped spring, and how far the weight lags behind it, seen from the hat, is how the
 * top bends (hats.ts). So the top swings behind whatever the head does: a turn, a nod, each step's bob and the start
 * and end of a walk, then eases back. Slow and well damped on purpose (the user found the seasonal lights "too
 * jittery"): by default a little over one swing a second, half damped, following the head's path smoothed so each
 * step's quick bob doesn't flick it. Each animal scales it for how its head moves (`emitHat`'s `give`) and may move it
 * like cloth instead (`Animal.hatFeel`, `CLOTH`).
 */

import type { HatFeel, HatSway, Mat4, Vec3 } from "./toon";

/** How high above the hat's foot the followed point is, in hat units (hats.ts: the tops are about 0.2–0.3 up). */
const REACH = 0.22;
/**
 * The default: a soft spring, a little over one swing a second and half damped, with half of each step's bob coming
 * back as a bounce. The capybara's, whose head rides steady, so its hat only swings after a turn or a nod.
 */
export const SPRING: HatFeel = { swings: 1.2, damping: 0.5, bounce: 0.5, drag: 0, ease: 0.08 };
/**
 * Cloth (the user, of the duck's Santa hat: "not so springy as it is cloth"): slower, damped past critical so it never
 * swings back past where it rests, no bounce with each step, and half of the damping against the air, so the top trails
 * a little behind while the head moves and eases back when it stops. The duck's, whose waddle rocks its head about as
 * often as the spring swings: as a spring its hat wagged.
 */
export const CLOTH: HatFeel = { swings: 0.8, damping: 1.15, bounce: 0, drag: 0.5, ease: 0.3 };
/** How much of the lag shows as bend. */
const GAIN = 1.4;
/**
 * Less of it to the side: the duck's waddle rocks its head side to side about as often as the spring swings, and at
 * full gain the hat waved like a flag.
 */
const SIDE_GAIN = 0.6;
/**
 * The spring follows the head's path smoothed (a critically damped follower at this rate, rad/s), so each step's quick
 * bob doesn't make the top flick back and forth; only the feel's `bounce` of the bob (the part the smoothing leaves
 * out, up and down only) comes back, as a small bounce with each step.
 */
const SMOOTH = 2 * Math.PI * 0.9;
/** The most the top bends, radians, reached softly (`tanh`), so a sudden move never flips it. */
const MAX_BEND = 0.45;
/** A hand's push on the top while petting (model units per CSS pixel of the hand's move), and how far it leans it. */
const NUDGE = 0.003;
const LEAN = 0.1;

const apply = (m: Mat4, p: Vec3): Vec3 => [
  m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
  m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
  m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
];

export class HatSpring {
  private tip: Vec3 | null = null;
  private vel: Vec3 = [0, 0, 0];
  private path: Vec3 = [0, 0, 0];
  private pathVel: Vec3 = [0, 0, 0];
  private push: Vec3 = [0, 0, 0];
  readonly sway: HatSway = { back: 0, side: 0, up: 0, droop: 0 };

  constructor(private readonly feel: HatFeel = SPRING) {}

  /** A hand moving over it while it is petted (CSS pixels along the screen): the top gets a small push that way. */
  nudge(dx: number, dy: number): void {
    this.push[0] += dx * NUDGE;
    this.push[1] -= dy * NUDGE;
  }

  /** Starts it over, still (a hat put on, or after a pause). */
  reset(): void {
    this.tip = null;
    this.vel = [0, 0, 0];
    this.sway.back = this.sway.side = this.sway.up = 0;
  }

  /**
   * One frame: `base` is the hat's foot as the model drew it (pose.hatBase), `travel` how far the animal is along the
   * screen (model units, since the canvas moves and not the model), `lean` (-1…1) a hand's side while it is petted,
   * `droop` (0–1) how asleep it is.
   */
  update(base: Mat4, travel: number, dt: number, lean: number, droop: number): HatSway {
    const foot = apply(base, [0, 0, 0]);
    const top = apply(base, [0, REACH, 0]);
    top[0] += travel + lean * LEAN;
    foot[0] += travel;
    if (!this.tip || dt <= 0) {
      this.tip = [...top] as Vec3;
      this.vel = [0, 0, 0];
      this.path = [...top] as Vec3;
      this.pathVel = [0, 0, 0];
      this.sway.droop = droop;
      return this.sway;
    }
    // Semi-implicit steps, a few per frame, so it stays smooth at 30 fps: the smoothed path follows the point, and the
    // weight follows the smoothed path, damped against the path's motion and, by the feel's `drag`, against the air.
    const { swings, damping, bounce, drag } = this.feel;
    const omega = 2 * Math.PI * swings;
    const steps = 3;
    const h = dt / steps;
    for (let s = 0; s < steps; s++) {
      for (let k = 0; k < 3; k++) {
        this.pathVel[k] += (SMOOTH * SMOOTH * (top[k] - this.path[k]) - 2 * SMOOTH * this.pathVel[k]) * h;
        this.path[k] += this.pathVel[k] * h;
        const acc = omega * omega * (this.path[k] - this.tip[k]) + 2 * damping * omega * ((1 - drag) * this.pathVel[k] - this.vel[k]);
        this.vel[k] += acc * h;
        this.tip[k] += this.vel[k] * h;
      }
    }
    for (let k = 0; k < 3; k++) {
      this.tip[k] += this.push[k];
      this.push[k] = 0;
    }
    // The lag in the hat's own axes: forward (its +x, the nose), up (+y) and to the side (+z).
    const length = Math.hypot(top[0] - foot[0], top[1] - foot[1], top[2] - foot[2]) || 1;
    const axis = (k: number): Vec3 => {
      const v: Vec3 = [base[k * 4], base[k * 4 + 1], base[k * 4 + 2]];
      const n = Math.hypot(v[0], v[1], v[2]) || 1;
      return [v[0] / n, v[1] / n, v[2] / n];
    };
    // The weight's lag behind the smoothed path, and a share of the path's lag behind the head, up and down only.
    const d: Vec3 = [this.tip[0] - this.path[0], this.tip[1] - this.path[1] + (this.path[1] - top[1]) * bounce, this.tip[2] - this.path[2]];
    const along = (v: Vec3) => (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / length;
    const soft = (a: number) => MAX_BEND * Math.tanh(a / MAX_BEND);
    const ease = Math.min(1, dt / this.feel.ease);
    this.sway.back += (soft(-along(axis(0)) * GAIN) - this.sway.back) * ease;
    this.sway.side += (soft(along(axis(2)) * GAIN * SIDE_GAIN) - this.sway.side) * ease;
    this.sway.up += (Math.max(-1, Math.min(1, along(axis(1)) * GAIN)) - this.sway.up) * ease;
    this.sway.droop += (droop - this.sway.droop) * Math.min(1, dt * 1.5);
    return this.sway;
  }
}
