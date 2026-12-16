/**
 * The capybara's little parachute (Companion.tsx, carry.ts): dropped from high up, it pops one open and floats down
 * beneath it. Built like the hats (hats.ts) from lofted rings, so it has the same toon shade and dark outline and is
 * drawn at the same pixel size: a low dome of eight panels in two colours, a button on top, and four lines down to a
 * hook on the animal's back. Its colours are its own, like the animals'.
 *
 * Built in its own space with the hook at the origin and the canopy above it (+y); the model emits it at the hook's
 * place in its world, standing upright and swinging with the fall (`emitChute`).
 */

import { chain, hex, loft, place, rotateY, rotateZ, scale, translate, type Frame, type Mesh, type Rgb, type Vec3 } from "./toon";

const RED = hex("#e5574b");
const CREAM = hex("#fbf2e2");
const LINE = hex("#7c2a22");
const CORD = hex("#5a3a30");

/** How high the canopy's rim is above the hook, and its radius (the model's units). */
const RIM = 0.52;
const RADIUS = 0.36;

/** Every triangle coloured as one, by its middle: so the panels have crisp edges rather than blending into each other. */
function paintFaces(mesh: Mesh, color: (mid: Vec3) => Rgb): Mesh {
  const col = mesh.col.slice();
  for (let i = 0; i < mesh.pos.length; i += 3) {
    const [a, b, c] = [mesh.pos[i], mesh.pos[i + 1], mesh.pos[i + 2]];
    const c0 = color([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3]);
    col[i] = col[i + 1] = col[i + 2] = c0;
  }
  return { ...mesh, col };
}

// The canopy: a low dome (built along +x, then stood up), its panels alternating round it. The flat underside, which
// is what shows from below, has the same panels.
const CANOPY = place(
  paintFaces(
    loft(
      [
        { x: 0, y: 0, ry: RADIUS, rz: RADIUS },
        { x: 0.06, y: 0, ry: RADIUS * 1.04, rz: RADIUS * 1.04 },
        { x: 0.14, y: 0, ry: RADIUS * 0.9, rz: RADIUS * 0.9 },
        { x: 0.2, y: 0, ry: RADIUS * 0.62, rz: RADIUS * 0.62 },
        { x: 0.235, y: 0, ry: RADIUS * 0.25, rz: RADIUS * 0.25 },
      ],
      8,
      () => RED,
      LINE,
      0,
    ),
    // The ring's corners are at whole eighths of a turn, so a panel's triangles all fall in one eighth.
    (m) => (Math.floor(((Math.atan2(m[2], m[1]) + Math.PI) / (Math.PI * 2)) * 8 + 8) % 2 ? CREAM : RED),
  ),
  chain(translate(0, RIM, 0), rotateZ(Math.PI / 2)),
);
// The button on top.
const BUTTON = place(
  loft(
    [
      { x: 0, y: 0, ry: 0.035, rz: 0.035 },
      { x: 0.03, y: 0, ry: 0.04, rz: 0.04 },
      { x: 0.055, y: 0, ry: 0.02, rz: 0.02 },
    ],
    6,
    () => CREAM,
    LINE,
  ),
  chain(translate(0, RIM + 0.22, 0), rotateZ(Math.PI / 2)),
);

/** A thin cord from `a` to `b`, a drawn pixel thick, with no outline. */
function cord(a: Vec3, b: Vec3): Mesh {
  const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const len = Math.hypot(d[0], d[1], d[2]);
  const flat = Math.hypot(d[0], d[2]);
  const tube = loft(
    [
      { x: 0, y: 0, ry: 0.011, rz: 0.011 },
      { x: len, y: 0, ry: 0.011, rz: 0.011 },
    ],
    4,
    () => CORD,
    null,
  );
  return place(tube, chain(translate(a[0], a[1], a[2]), rotateY(Math.atan2(-d[2], d[0])), rotateZ(Math.atan2(d[1], flat))));
}
// Four lines from round the rim down to a point just above the hook.
const CORDS = [0.25, 0.75, 1.25, 1.75].map((k) =>
  cord([Math.cos(k * Math.PI) * RADIUS * 0.96, RIM + 0.01, Math.sin(k * Math.PI) * RADIUS * 0.96], [0, 0.05, 0]),
);

/**
 * Draws the parachute hooked at `hook` (a point in the model's world), swung by `swing` (radians, in the picture's
 * plane, as the fall swings the animal under it) and `open`: 0 nothing, 1 open (a little over 1 as it pops); folding
 * back to 0, it closes down onto the hook.
 */
export function emitChute(frame: Frame, hook: Vec3, swing: number, open: number): void {
  const o = Math.max(0, open);
  const wide = 0.2 + 0.8 * Math.min(1.15, o);
  const m = chain(translate(hook[0], hook[1], hook[2]), rotateZ(swing), scale(wide, o, wide));
  frame.emit(CANOPY, m);
  frame.emit(BUTTON, m);
  for (const c of CORDS) frame.emit(c, m);
}
