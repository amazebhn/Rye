/**
 * Seasonal hats for the companion (the user: "worth trying pet hats"): a Santa hat at Christmas, a witch's hat at
 * Halloween, a striped party hat at New Year. Built from lofted rings like the animals (toon.ts), so each has the toon
 * shading and the dark outline, is drawn at the same pixel size, and turns and nods with the head it sits on: each
 * model emits it from its own head (`emitHat`), at a spot and size of its own. Their colours are their own, like the
 * animals'.
 *
 * Built standing up from the origin (the top of the head): +y up, and leaning toward -x, the animal's tail, as a
 * Santa hat flops back. Everything meant to be seen is at least two drawn pixels at either animal's size.
 */

import { chain, hex, loft, place, project, rotateZ, scale, solid, translate, type Frame, type HatKind, type Mat4, type Mesh, type Pose, type Ring, type Rgb, type Vec3 } from "./toon";

const SANTA_RED = hex("#d9333f");
const SANTA_LINE = hex("#7c1820");
const SANTA_WHITE = hex("#fbf6ee");
const SANTA_WHITE_LINE = hex("#8b7f73");
const WITCH = hex("#4b3672");
const WITCH_BRIM = hex("#3b2a5c");
const WITCH_BAND = hex("#f28c28");
const WITCH_LINE = hex("#170f26");
const PARTY_STRIPES: Rgb[] = [hex("#ff5d9e"), hex("#ffd23f"), hex("#2ec4b6")];
const PARTY_LINE = hex("#4b2a5e");
const PARTY_PUFF = hex("#ffd23f");

/** Rings are built along +x; this stands the result up (+x becomes up, a ring's +y becomes toward the tail). */
const standUp = (mesh: Mesh) => place(mesh, rotateZ(Math.PI / 2));
/** A round ring of radius `r` at height `x`, leaning back by `lean`. */
const ring = (x: number, r: number, lean = 0): Ring => ({ x, y: lean, ry: r, rz: r });
/** A ball of radius `r` with its middle at height `x`, leaning back by `lean`. */
const ball = (x: number, lean: number, r: number, color: Rgb, line: Rgb): Mesh =>
  standUp(loft([ring(x - r, r * 0.35, lean), ring(x - r * 0.6, r * 0.85, lean), ring(x, r, lean), ring(x + r * 0.6, r * 0.85, lean), ring(x + r, r * 0.35, lean)], 8, solid(color), line));

/**
 * A piece of a hat. A soft piece bends with the sway, more the higher it goes; a `rigid` one (a pompom, a puff) moves
 * as a whole with the bend at its middle (`at`), so it stays round; `bob` is how far it rides the sway's `up` (hat units).
 */
interface Part {
  mesh: Mesh;
  rigid?: { at: number };
  bob?: number;
}

/**
 * How a hat moves (the user: "pet hat could move a little"): its top swings behind the head on a slow spring
 * (hatSway.ts), bending from `from` up to `to` (hat units), by `amount` of the sway; a `stiff` hat (the party hat's
 * card) doesn't bend at all but rocks a little on its foot. `droop` is how far (radians at the top) a soft one sags while
 * it sleeps; `back` limits the bend toward the tail and the nose (forward bends raise a top already leaning back).
 */
interface Hat {
  parts: Part[];
  from: number;
  to: number;
  amount: number;
  stiff?: boolean;
  droop: number;
  /** How much a top dropping behind the head (the sway's `up` below 0, as each step lifts it) bends it back: a floppy one sags. */
  sag: number;
  back: [number, number];
}

// Santa: a red cone that bends back toward the tail, a thick white band round its foot, a white pompom at its tip. The
// softest: its tip and pompom swing behind the head, bounce with each step and sag while it sleeps.
const SANTA: Hat = {
  parts: [
    { mesh: standUp(loft([ring(0.02, 0.1), ring(0.085, 0.08, 0.012), ring(0.145, 0.058, 0.045), ring(0.19, 0.036, 0.1), ring(0.205, 0.018, 0.16)], 8, solid(SANTA_RED), SANTA_LINE)) },
    { mesh: standUp(loft([ring(-0.015, 0.104), ring(0, 0.12), ring(0.035, 0.12), ring(0.05, 0.105)], 10, solid(SANTA_WHITE), SANTA_WHITE_LINE)) },
    { mesh: ball(0.215, 0.19, 0.04, SANTA_WHITE, SANTA_WHITE_LINE), rigid: { at: 0.215 } },
  ],
  from: 0.05,
  to: 0.215,
  amount: 1,
  droop: 0.35,
  sag: 0.6,
  back: [-0.12, 0.6],
};

// The witch: a wide flat brim, and on it a tall cone that bends back a little at the top, with an orange band. Stiffer
// cloth: only its tip bends, a little.
const WITCH_HAT: Hat = {
  parts: [
    { mesh: standUp(loft([ring(0, 0.17), ring(0.028, 0.17)], 12, solid(WITCH_BRIM), WITCH_LINE)) },
    {
      mesh: standUp(
        loft([ring(0.02, 0.09), ring(0.075, 0.075), ring(0.15, 0.055, 0.01), ring(0.23, 0.032, 0.04), ring(0.29, 0.01, 0.09)], 8, (p) => (p[0] < 0.075 ? WITCH_BAND : WITCH), WITCH_LINE),
      ),
    },
  ],
  from: 0.12,
  to: 0.29,
  amount: 0.8,
  droop: 0.15,
  sag: 0.2,
  back: [-0.2, 0.45],
};

// The party hat: a straight cone in bands of bright colour, each band a good few drawn pixels tall, with a puff on top.
// Card doesn't bend: the cone wobbles on its foot, and the puff bobs on its top.
const PARTY: Hat = {
  parts: [
    {
      mesh: standUp(
        loft(
          [ring(0, 0.085), ring(0.07, 0.064), ring(0.14, 0.043), ring(0.21, 0.022), ring(0.25, 0.008)],
          8,
          (p) => PARTY_STRIPES[Math.min(2, Math.max(0, Math.floor(p[0] / 0.075)))],
          PARTY_LINE,
        ),
      ),
    },
    { mesh: ball(0.265, 0, 0.032, PARTY_PUFF, PARTY_LINE), rigid: { at: 0.265 }, bob: 0.12 },
  ],
  from: 0,
  to: 0.265,
  amount: 0.4,
  stiff: true,
  droop: 0,
  sag: 0,
  back: [-0.3, 0.3],
};

const HATS: Record<HatKind, Hat> = { santa: SANTA, witch: WITCH_HAT, party: PARTY };
/** The most any top bends to the side (radians). */
const SIDE_LIMIT = 0.3;

/** Per piece, the bent copy written each frame (kept, so a frame allocates nothing). */
const bentCopies = new Map<Mesh, Mesh>();

/**
 * The piece bent by the sway: each vertex turned about the bend's foot (`from`, on the hat's axis) by the bend at its
 * height (growing from nothing at `from` to the whole at `to`), toward the tail by `back` and to the side by `side`.
 */
function bend(part: Part, hat: Hat, back: number, side: number, up: number): Mesh {
  let out = bentCopies.get(part.mesh);
  if (!out) {
    out = { ...part.mesh, pos: part.mesh.pos.map(() => [0, 0, 0] as Vec3), nrm: part.mesh.nrm.map(() => [0, 0, 0] as Vec3) };
    bentCopies.set(part.mesh, out);
  }
  const span = hat.to - hat.from;
  const share = (h: number) => (hat.stiff ? 1 : Math.pow(Math.max(0, Math.min(1, (h - hat.from) / span)), 1.4));
  const lift = (part.bob ?? 0) * up;
  for (let i = 0; i < part.mesh.pos.length; i++) {
    const p = part.mesh.pos[i];
    const n = part.mesh.nrm[i];
    const k = share(part.rigid ? part.rigid.at : p[1]);
    const cb = Math.cos(back * k);
    const sb = Math.sin(back * k);
    const cs = Math.cos(side * k);
    const ss = Math.sin(side * k);
    // About z (toward the tail, -x), then about x (to the side, +z), around the bend's foot.
    const y0 = p[1] + lift - hat.from;
    const x1 = p[0] * cb - y0 * sb;
    const y1 = p[0] * sb + y0 * cb;
    const q = out.pos[i];
    q[0] = x1;
    q[1] = y1 * cs - p[2] * ss + hat.from;
    q[2] = y1 * ss + p[2] * cs;
    const nx = n[0] * cb - n[1] * sb;
    const ny = n[0] * sb + n[1] * cb;
    const m = out.nrm[i];
    m[0] = nx;
    m[1] = ny * cs - n[2] * ss;
    m[2] = ny * ss + n[2] * cs;
  }
  return out;
}

/** Development only: each hat's top as built (its rigid piece's middle, else its highest point), for measuring the sway. */
const tops = new Map<Hat, { part: Part; at: Vec3 }>();
function topOf(hat: Hat): { part: Part; at: Vec3 } {
  let top = tops.get(hat);
  if (!top) {
    const rigid = hat.parts.find((p) => p.rigid);
    if (rigid) {
      const n = rigid.mesh.pos.length;
      const at = rigid.mesh.pos.reduce<Vec3>((s, p) => [s[0] + p[0] / n, s[1] + p[1] / n, s[2] + p[2] / n], [0, 0, 0]);
      top = { part: rigid, at };
    } else {
      const all = hat.parts.flatMap((part) => part.mesh.pos.map((p) => ({ part, at: p })));
      top = all.reduce((a, b) => (b.at[1] > a.at[1] ? b : a));
    }
    tops.set(hat, top);
  }
  return top;
}

/**
 * Draws the pose's hat on a head: `head` is the head's own matrix, and the hat's foot sits at `at` (in the head's
 * space), tipped back toward the tail by `tilt` radians and sized by `size`. Its top swings by `pose.hatSway` times
 * `give`, which each animal sets for how its head moves (the capybara's head rides steady, so its hat needs more to
 * show; the duck's waddle rocks its head about, so less, or the hat wags), and the foot's matrix goes back in
 * `pose.hatBase` for the sway to follow (hatSway.ts).
 */
export function emitHat(frame: Frame, pose: Pose, head: Mat4, at: [number, number, number], tilt: number, size: number, give: number): void {
  if (!pose.hat) return;
  const hat = HATS[pose.hat];
  const m = chain(head, translate(at[0], at[1], at[2]), rotateZ(tilt), scale(size, size, size));
  pose.hatBase = m;
  const sway = pose.hatSway;
  if (!sway) {
    for (const part of hat.parts) frame.emit(part.mesh, m);
    return;
  }
  const g = give * hat.amount;
  const back = Math.max(hat.back[0], Math.min(hat.back[1], sway.back * g + sway.droop * hat.droop - Math.min(0, sway.up) * give * hat.sag));
  const side = Math.max(-SIDE_LIMIT, Math.min(SIDE_LIMIT, sway.side * g));
  // A puff rides at most a few drawn pixels up or down, so it never leaves the canvas.
  const up = Math.max(-0.4, Math.min(0.4, sway.up * give));
  for (const part of hat.parts) frame.emit(bend(part, hat, back, side, up), m);
  if (import.meta.env.DEV) {
    // The top (a pompom or puff's middle, else the highest point), bent the way `bend` bends it, and as built.
    const top = topOf(hat);
    const lift = (top.part.bob ?? 0) * up;
    const k = hat.stiff ? 1 : Math.pow(Math.max(0, Math.min(1, (top.at[1] - hat.from) / (hat.to - hat.from))), 1.4);
    const y0 = top.at[1] + lift - hat.from;
    const x1 = top.at[0] * Math.cos(back * k) - y0 * Math.sin(back * k);
    const y1 = top.at[0] * Math.sin(back * k) + y0 * Math.cos(back * k);
    const world = (p: Vec3): Vec3 => project(m, p).slice(0, 3) as Vec3;
    pose.hatTop = [world([x1, y1 * Math.cos(side * k) + hat.from, y1 * Math.sin(side * k)]), world(top.at)];
  }
}
