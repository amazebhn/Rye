/**
 * Picking the companion up, carrying it and dropping it (Companion.tsx; the user: "the pet should be able to be picked
 * up because it gets in the way and maybe if dropped from too high will either flap down or parachute or bounce on
 * trampoline"): plain functions, tested in packages/agent-core/tests/companion-carry.test.ts.
 *
 * - A press counts as a grab only once it moves: a few pixels with a mouse; with a finger, after a long press and then
 *   a move, so a tap or a scroll never picks it up (`pressState`).
 * - Held by the middle of its back, it hangs nearly level (`heldTilt`) and sways a few degrees behind the hand (`stepSwing`).
 * - Let go, it comes down onto its perch where it was dropped (`landingX`), in a way that depends on how high it was
 *   and how far it has to drift sideways (`dropKind`), along a path that ends exactly where it stands and never goes
 *   below that (`fallPlan`), within a few seconds.
 *
 * Every distance is in CSS pixels, y down, as the window has them.
 */

import type { Span } from "./perch";

/** How far a mouse press must move to pick it up (CSS px): less, and it is a click on it, which does nothing. */
export const DRAG_PX = 4;
/** A finger must stay down this long (ms), moving less than `TOUCH_SLOP`, before a move picks it up. */
export const TOUCH_HOLD_MS = 350;
export const TOUCH_SLOP = 10;
/** A drop from no higher than this above where it stands (CSS px) just lands. */
export const LOW_DROP = 60;
/** Released this far to the side of anywhere it can stand (CSS px), it glides over while it comes down. */
export const FAR_SIDE = 80;
/** The capybara from higher than this share of the window lands on a trampoline. */
export const TRAMPOLINE_SHARE = 0.6;
/** The trampoline's bed, when nothing is on it, is this far above the perch (CSS px). */
export const BED_REST = 14;
/**
 * Each time it comes down on the bed, the bed and it go down together this far (CSS px) and back up over this long
 * (s): two bounces, then the landing it stays on. Long enough to be seen at 30 frames a second, and no deeper than its
 * feet can sink behind the near side of the frame (trampoline.ts draws that side over the animal).
 */
export const BED_DIPS = [
  { depth: 7, time: 0.2 },
  { depth: 4.5, time: 0.17 },
  { depth: 3, time: 0.22 },
] as const;
/** Once it has stopped on it, the trampoline folds down to the perch with it aboard over this long (s). */
export const TRAMP_FOLD_S = 0.35;
/** How long a fall may take at most, landing and settling included (s). */
export const MAX_FALL_S = 4;

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Whether a point is in a box. */
export const inBox = (b: Box, x: number, y: number) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;

/**
 * The box a press on the animal must land in before its drawn picture is asked (Companion.tsx asks the renderer for
 * the pixel itself): its body, `halfWidth` either side of its middle and `height` up from its feet at (x, y), with a
 * little to spare.
 */
export function bodyBox(x: number, y: number, halfWidth: number, height: number, pad = 4): Box {
  return { left: x - halfWidth - pad, right: x + halfWidth + pad, top: y - height - pad, bottom: y + pad };
}

/** A press that started on the animal. `armed`: a finger that has been held long enough, and where it was then. */
export interface Press {
  pointer: "mouse" | "touch";
  x: number;
  y: number;
  at: number;
  armed?: { x: number; y: number } | null;
}

/**
 * What a press has become, with the pointer now at (x, y) at time `now` (ms):
 * - "wait": nothing yet (a mouse that hasn't moved far enough, a finger not held long enough);
 * - "armed": a finger held long enough without moving: the next move picks it up;
 * - "grab": pick it up;
 * - "cancel": a finger that moved before it was held long enough: a scroll or a swipe, not a grab.
 */
export function pressState(press: Press, now: number, x: number, y: number): "wait" | "armed" | "grab" | "cancel" {
  const moved = Math.hypot(x - press.x, y - press.y);
  if (press.pointer === "mouse") return moved >= DRAG_PX ? "grab" : "wait";
  if (press.armed) return Math.hypot(x - press.armed.x, y - press.armed.y) >= DRAG_PX ? "grab" : "armed";
  if (moved > TOUCH_SLOP) return "cancel";
  return now - press.at >= TOUCH_HOLD_MS ? "armed" : "wait";
}

/**
 * The sway of its body under the hand: `angle` in radians as drawn (positive: its feet swing to the right), `phi` the
 * pendulum's own angle (which `angle` follows, softly limited), `vel` its rate, and the hand as last seen (`hx`, CSS
 * px) with its smoothed speed (`hv`, px/s).
 */
export interface Swing {
  angle: number;
  phi: number;
  vel: number;
  hx: number;
  hv: number;
}
/**
 * A gentle sway, never an arc (the user: "pets swing is too much"): about 0.6 swings a second (`omega`), 0.75 of
 * critical damping, so it comes back with at most a small overshoot once the hand rests; `length` sets how much the
 * hand's changes of speed sway it (longer: less; a hand sweeping 150 px in 0.3 s sways it about 2°), and what is drawn
 * eases into `max` (about 5°) rather than stopping at it (`max · tanh(phi / max)`).
 */
export const SWING = { omega: 3.8, damping: 0.75, length: 900, max: 0.09 };

export const swingAt = (hx: number): Swing => ({ angle: 0, phi: 0, vel: 0, hx, hv: 0 });

/**
 * One step of the sway, the hand now at `hx` (dt seconds after the last): the body lags behind the hand as it speeds
 * up (`-accel / length`) and sways back the other way as it slows, under gravity and damping.
 */
export function stepSwing(s: Swing, hx: number, dt: number): Swing {
  if (dt <= 0) return { ...s, hx };
  const raw = (hx - s.hx) / dt;
  // The hand's speed is smoothed, or the pointer's uneven events would make it shake.
  const hv = s.hv + (raw - s.hv) * (1 - Math.exp(-dt * 8));
  const accel = (hv - s.hv) / dt;
  const { omega, damping, length, max } = SWING;
  const n = Math.max(1, Math.ceil(dt / 0.008));
  const h = dt / n;
  let { phi, vel } = s;
  for (let i = 0; i < n; i++) {
    const a = -omega * omega * Math.sin(phi) - 2 * damping * omega * vel - (accel / length) * Math.cos(phi);
    vel += a * h;
    phi += vel * h;
    // Never far past what can be drawn, so a hard shake doesn't store up a swing.
    if (Math.abs(phi) > 2.5 * max) {
      phi = Math.sign(phi) * 2.5 * max;
      if (vel * phi > 0) vel = 0;
    }
  }
  return { angle: max * Math.tanh(phi / max), phi, vel, hx, hv };
}

/**
 * Held, it stays close to level whatever part of it was grabbed (the user: "keep the capy a little flatter on pickup
 * partly cause looks weird if I grab by rear and front lifts"): it is held by the middle of its back (`Animal.grip`),
 * and the end nearer where the hand took it rises a little (`gripTilt`), at most `GRIP_TILT_MAX`; with the sway, its
 * body never pitches more than `HOLD_TILT_MAX` from level (`heldTilt`). Radians.
 */
export const GRIP_TILT_MAX = 0.04;
export const HOLD_TILT_MAX = 0.1;

/**
 * The pitch (radians, + nose up) of being taken `along` model units ahead of the middle of its back (behind: < 0) on an
 * animal `halfLength` long either side: grabbed near its rump, the rump comes up a little and its nose dips.
 */
export const gripTilt = (along: number, halfLength: number) =>
  GRIP_TILT_MAX * Math.max(-1, Math.min(1, halfLength > 0 ? along / halfLength : 0));

/**
 * Its pitch and sway as drawn while held: the animal's own hang (`base`, a held animal's slight sag) plus where it was
 * grabbed, then the sway, together never more than `HOLD_TILT_MAX` from level.
 */
export function heldTilt(base: number, grip: number, swing: number): { tilt: number; swing: number } {
  const tilt = Math.max(-HOLD_TILT_MAX, Math.min(HOLD_TILT_MAX, base + grip));
  const room = HOLD_TILT_MAX - Math.abs(tilt);
  return { tilt, swing: Math.max(-room, Math.min(room, swing)) };
}

/**
 * Petting waits for the hand to stay on it a moment (the user: "delay the time for petting to register so I can pick
 * up without it registering and laying down", then "the delay can be lowered a bit too" once the reaction eased in).
 * 400 ms: a hand passing over it (crossing its 30–50 px body at an ordinary speed takes well under 300 ms) never pets
 * it, and a resting hand gets its welcome within half a second. A pick-up that starts later than that costs nothing:
 * the reaction only begins to ease in (`PET_EASE_IN_S`), and a press lifts it from wherever it is (`liftFromRest`).
 * The open hand shows at once, so it reads as ready, not ignored.
 */
export const PET_DWELL_MS = 400;

/**
 * Being petted eases in and out (the user: "the petting reaction animation could be slower like it settles into it a
 * bit or nuzzles idk very snappy rn"): settling down, its eyes closing and its head leaning into the hand take about a
 * second; when the hand leaves it comes out of it a little quicker. `easedApproach` moves along a smoothstep, so every
 * change starts and ends at rest, from wherever it was.
 */
export const PET_EASE_IN_S = 1;
export const PET_EASE_OUT_S = 0.75;
/** Settling down under a hand (from its feet to a loaf, or onto its haunches): as slow as the rest of the ease-in. */
export const PET_SETTLE_S = 1.1;
/** Picked up, whatever petting or settling had begun goes this fast (per second, linear): a few frames, no jump. */
export const PET_LIFT_RATE = 8;
/** The nuzzle: a slow rub of its head against the hand's side, this often (per second) and this far (radians). */
export const NUZZLE_HZ = 0.7;
export const NUZZLE_YAW = 0.16;
export const NUZZLE_TILT = 0.12;

const invSmoothstep = (y: number) => 0.5 - Math.sin(Math.asin(1 - 2 * Math.min(1, Math.max(0, y))) / 3);

/**
 * One step of `value` (0–1) toward `target` (0 or 1) along a smoothstep that takes `seconds` end to end: from wherever
 * it is, it carries on along the curve, so it starts slowly, eases out at the end, and never jumps.
 */
export function easedApproach(value: number, target: number, seconds: number, dt: number): number {
  const p = invSmoothstep(value);
  const to = target >= 0.5 ? 1 : 0;
  const q = to > p ? Math.min(to, p + dt / seconds) : Math.max(to, p - dt / seconds);
  return smoothstep(q);
}

/** Picked up: a settled body or a petting pose goes at `PET_LIFT_RATE`, never at once and never left behind. */
export const liftFromRest = (value: number, dt: number) => Math.max(0, value - PET_LIFT_RATE * dt);

/**
 * What a petting level `k` (0–1, eased) shows: its eyes (1 open, 0 shut: they close once it is well into it), how far
 * its head leans into the hand (0–1), how relaxed its ears or tail are (0–1), and how much it nuzzles (0–1, only once
 * it has settled into it).
 */
export function petReaction(k: number): { eyes: number; lean: number; relax: number; nuzzle: number } {
  const v = Math.min(1, Math.max(0, k));
  return {
    eyes: 1 - smoothstep((v - 0.25) / 0.6),
    lean: smoothstep(v / 0.7),
    relax: smoothstep((v - 0.1) / 0.8),
    nuzzle: smoothstep((v - 0.55) / 0.45),
  };
}

/**
 * The nuzzle at time `t` (s), its strength `nuzzle` (0–1) and the hand's side `side` (-1 left of its head … 1 right):
 * its head rubs slowly back and forth against that side, turning and tipping a little. Radians.
 */
export function nuzzleAt(t: number, nuzzle: number, side: number): { yaw: number; tilt: number } {
  const s = Math.sin(t * Math.PI * 2 * NUZZLE_HZ);
  const lean = Math.max(-1, Math.min(1, side));
  return { yaw: nuzzle * (NUZZLE_YAW * s + 0.08 * lean), tilt: nuzzle * (NUZZLE_TILT * (0.5 + 0.5 * s) * (lean >= 0 ? 1 : -1)) };
}

/**
 * Whether the hand on it pets it, and since when it has rested there (`since`, ms, null when it isn't on it). A press
 * (a pick-up starting, or a click on it) cancels it and the wait starts over once the press ends; the hand leaving does
 * too.
 */
export function petDwell(since: number | null, o: { under: boolean; pressed: boolean; now: number }): { since: number | null; petting: boolean } {
  if (!o.under || o.pressed) return { since: null, petting: false };
  const from = since ?? o.now;
  return { since: from, petting: o.now - from >= PET_DWELL_MS };
}

/** Where it lands along its perch, released over window x `x`: the nearest place it can stand. */
export const landingX = (x: number, span: Span) => Math.min(span.right, Math.max(span.left, x));

/**
 * How it comes down: "low" just lands (a small settle); "flap" (the duck) flutters down; "parachute" (the capybara)
 * floats down under a parachute; "trampoline" (the capybara, from very high) bounces on one; "set": put down gently
 * by the hand (Escape).
 */
export type DropKind = "low" | "set" | "flap" | "parachute" | "trampoline";

/**
 * The kind of drop: `height` is how far above where it will stand it was let go (CSS px; below it is negative),
 * `side` how far it has to come sideways, `windowHeight` the window's. `glide` is how this animal comes down from
 * higher than a low drop, and `trampoline` whether it can land on one from very high.
 */
export function dropKind(o: { height: number; side: number; windowHeight: number; glide: "flap" | "parachute"; trampoline: boolean }): DropKind {
  if (o.trampoline && o.height > TRAMPOLINE_SHARE * o.windowHeight) return "trampoline";
  if (o.height > LOW_DROP || Math.abs(o.side) > FAR_SIDE) return o.glide;
  return "low";
}

/**
 * Where it is in a fall: offsets (CSS px) of the middle of its body from where that is when it stands at the landing
 * place (dy below 0 is above), and what to draw: `chute` the parachute's opening (0–1, a little over as it pops,
 * back to 0 as it folds), `tramp` the trampoline (0 folded flat on the perch, 1 standing: its bed then rests
 * `BED_REST` above it), `bed` how far its bed is pressed below that rest (px), `contact` whether it is standing on the
 * bed (its feet exactly at `bedSurface`), `sway` its swing under the parachute (radians), `flap` its wings beating
 * (0–1), `squash` a settle as it lands (0–1), `landed` once it has touched down, `impacts` how many times it has come
 * down on the bed.
 */
export interface FallFrame {
  dx: number;
  dy: number;
  chute: number;
  tramp: number;
  bed: number;
  contact: boolean;
  sway: number;
  flap: number;
  squash: number;
  landed: boolean;
  impacts: number;
  /** On a trampoline, how its body moves with the bounce (`dipPose`, `hopPose`); none for any other drop. */
  bounce?: Bounce;
}

/**
 * Its body on the trampoline (the user: "pet doesn't bend their knee or react really to the trampoline"), in the same
 * timeline as the bed:
 * - `crouch`: how far its hips are lowered below where they ride standing (CSS px). Its feet stay on the bed, so its
 *   legs fold; deepest when the bed is.
 * - `squash`: its body shorter and wider (+), or stretched taller (-), a share of its height.
 * - `reach`: how far its feet reach down below where they stand (CSS px): only off the bed, never below it.
 * - `air`: legs tucked and splayed, the duck's wings out (0–1), in the middle of a hop.
 * - `look`: up (+1) as it goes up, down at the bed (-1) as it comes down.
 * - `joy`: a happy squint (0–1), on the biggest bounce.
 * - `headDip`: its head dipping, a beat after its body (0–1), and `flop` its ears or tail flopping down a beat after
 *   that (0–1; below 0, perked up in the air).
 */
export interface Bounce {
  crouch: number;
  squash: number;
  reach: number;
  air: number;
  look: number;
  joy: number;
  headDip: number;
  flop: number;
}

/**
 * How far its hips go down in each dip (CSS px), on top of the bed's own dip, so its legs fold. The last is its
 * landing. Not more: its feet are already behind the frame's near rim on the bed, and a deeper crouch hid its legs
 * under its body altogether (checked 2026-12-14 at 6 px: it read as lying on the bed, not crouching).
 */
export const CROUCH = [4, 3, 4] as const;
/** How much its body squashes in each dip, and stretches as it leaves the bed (a share of its height). */
export const SQUASH = [0.08, 0.06, 0.07] as const;
export const STRETCH = 0.06;
/** How far its feet reach down as it leaves the bed and as it comes back to it (CSS px), at most. */
export const REACH_PX = 2.5;
/** Its head dips this long after its body (s), and its ears or tail flop this long after (s). */
export const HEAD_LAG = 0.07;
export const FLOP_LAG = 0.05;

const NO_BOUNCE: Bounce = { crouch: 0, squash: 0, reach: 0, air: 0, look: 0, joy: 0, headDip: 0, flop: 0 };

/**
 * Its body in dip `i` (of `BED_DIPS`), `u` (0–1) of the way through it, its feet on the bed throughout: its hips go
 * down with the bed and further (`CROUCH`), deepest when the bed is, its body squashing; then its legs straighten and
 * push, and its body stretches as it leaves. It looks down as it lands and up as it goes. The last dip is its landing:
 * it goes down into a crouch and stays there.
 */
export function dipPose(i: number, u: number): Pick<Bounce, "crouch" | "squash" | "look"> {
  const v = Math.min(1, Math.max(0, u));
  const last = i >= BED_DIPS.length - 1;
  const k = Math.min(BED_DIPS.length - 1, Math.max(0, i));
  if (last) {
    const down = Math.sin(Math.PI * Math.min(v, 0.5));
    return { crouch: CROUCH[k] * down, squash: SQUASH[k] * down, look: -(1 - smoothstep((v - 0.3) / 0.7)) };
  }
  return {
    crouch: CROUCH[k] * Math.sin(Math.PI * v),
    squash: SQUASH[k] * Math.sin(Math.PI * v) - STRETCH * smoothstep((v - 0.65) / 0.35),
    look: -Math.cos(Math.PI * smoothstep((v - 0.35) / 0.65)),
  };
}

/**
 * Its body in hop `i`, `u` (0–1) of the way through it, `rise` (CSS px) how high above the bed its feet are now: its
 * legs reach down as it leaves (stretched, the stretch easing off), tuck and splay happily at the top, and reach down
 * for the bed again as it comes down, never further than the bed. It looks up, then down at the bed. The first hop,
 * the biggest, is the happiest.
 */
export function hopPose(i: number, u: number, rise: number): Omit<Bounce, "crouch" | "headDip" | "flop"> {
  const v = Math.min(1, Math.max(0, u));
  const legs = smoothstep(v / 0.14) * (1 - smoothstep((v - 0.24) / 0.2)) + smoothstep((v - 0.6) / 0.2) * (1 - smoothstep((v - 0.8) / 0.2));
  return {
    squash: -STRETCH * (1 - smoothstep(v / 0.35)),
    reach: Math.max(0, Math.min(REACH_PX * legs, 0.7 * rise)),
    air: smoothstep((v - 0.15) / 0.2) * (1 - smoothstep((v - 0.62) / 0.2)),
    look: Math.cos(Math.PI * smoothstep((v - 0.2) / 0.6)),
    joy: i === 0 ? smoothstep((v - 0.12) / 0.2) * (1 - smoothstep((v - 0.7) / 0.2)) : 0,
  };
}

/**
 * Where the trampoline's bed is in a frame, as an offset like `dy` (CSS px below where it stands on the perch): the
 * renderer draws the bed here, and while `contact` the animal's `dy` is exactly this, so the two move as one.
 */
export const bedSurface = (f: Pick<FallFrame, "tramp" | "bed">) => -BED_REST * f.tramp + f.bed;

export interface FallPlan {
  kind: DropKind;
  /** Seconds, settling included. */
  duration: number;
  /** When it touches down (s). */
  touchdown: number;
  at(t: number): FallFrame;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smoothstep = (v: number) => {
  const t = clamp01(v);
  return t * t * (3 - 2 * t);
};
const frame = (dx: number, dy: number, more: Partial<FallFrame> = {}): FallFrame => ({
  dx,
  dy,
  chute: 0,
  tramp: 0,
  bed: 0,
  contact: false,
  sway: 0,
  flap: 0,
  squash: 0,
  landed: false,
  impacts: 0,
  ...more,
});

/** Gravity for a plain drop and for the trampoline (CSS px/s²): gentler than a real one, so nothing looks sudden. */
const G_DROP = 2200;
const G_TRAMP = 1800;
/** The settle once down, by kind (s). */
const SETTLE: Record<DropKind, number> = { low: 0.28, set: 0.22, flap: 0.35, parachute: 0.5, trampoline: 0.45 };

/**
 * The path of a fall of the given kind from offsets (dx0, dy0) to (0, 0). It ends exactly there, never goes below
 * the perch (dy never over 0, or over dy0 when let go below it, from where it rises straight up), and takes at most
 * `MAX_FALL_S`.
 */
export function fallPlan(kind: DropKind, dx0: number, dy0: number): FallPlan {
  const h = Math.max(0, -dy0);
  const settle = SETTLE[kind];
  /** Sideways, it eases over across the first `until` seconds. */
  const side = (t: number, until: number) => dx0 * (1 - smoothstep(until > 0 ? t / until : 1));
  const ceiling = Math.max(0, dy0);
  const below = (dy: number) => Math.min(ceiling, dy);

  if (kind === "low" || kind === "set") {
    const eased = dy0 > 0 || kind === "set";
    // Let go below where it stands (over the composer itself), it pops straight up onto it; put down by the hand, it
    // is eased all the way, no faster than a calm lowering; else a short fall under gravity, at least a moment long,
    // so a drop from right above it still reads as one. Any of them takes long enough to come over sideways calmly.
    const own = dy0 > 0 ? 0.18 : kind === "set" ? Math.min(1.2, Math.max(0.45, h / 300)) : Math.max(0.1, Math.sqrt((2 * h) / G_DROP));
    const touchdown = Math.max(own, Math.min(0.6, Math.abs(dx0) / 500));
    const g = (2 * h) / (touchdown * touchdown);
    const path = (t: number) => (eased ? dy0 * (1 - smoothstep(t / touchdown)) : Math.min(0, dy0 + 0.5 * g * t * t));
    const duration = touchdown + settle;
    return {
      kind,
      duration,
      touchdown,
      at(t) {
        if (t >= duration) return frame(0, 0, { landed: true });
        if (t < touchdown) return frame(side(t, touchdown), below(path(t)));
        const k = (t - touchdown) / settle;
        return frame(0, 0, { landed: true, squash: Math.sin(Math.PI * k) * (kind === "set" ? 0.5 : 1) });
      },
    };
  }

  if (kind === "flap") {
    // Flutters down at a gentle pace, beating its wings, drifting a little, bobbing up a touch with each beat.
    const descent = Math.min(3, Math.max(0.8, Math.max(h, Math.abs(dx0)) / 170));
    const duration = descent + settle;
    return {
      kind,
      duration,
      touchdown: descent,
      at(t) {
        if (t >= duration) return frame(0, 0, { landed: true });
        if (t < descent) {
          const s = t / descent;
          // Mostly steady, a little quicker at first (it was let go) and slower at the end (it brakes).
          const f = s - 0.07 * Math.sin(Math.PI * 2 * s);
          const env = Math.sin(Math.PI * s);
          const bob = -2.5 * Math.max(0, Math.sin(Math.PI * 2 * 3.2 * t)) * env;
          const drift = 7 * Math.sin(Math.PI * 2 * 0.6 * t) * env;
          return frame(side(t, descent) + drift, below(dy0 * (1 - f) + bob), { flap: 1 });
        }
        const k = (t - descent) / settle;
        return frame(0, 0, { landed: true, flap: 1 - smoothstep(k * 1.6), squash: Math.sin(Math.PI * k) * 0.6 });
      },
    };
  }

  if (kind === "parachute") {
    // A short drop, then the parachute pops open (overshooting a little) and it floats down beneath it, swaying,
    // slowing to a soft touchdown; on the ground the parachute folds away.
    const g = 1600;
    const pop = Math.min(0.32, Math.sqrt((2 * 0.3 * h) / g));
    const dyPop = dy0 > 0 ? dy0 : Math.min(0, dy0 + 0.5 * g * pop * pop);
    const glide = Math.min(2.6, Math.max(0.9, Math.max(-dyPop, Math.abs(dx0)) / 110));
    const touchdown = pop + glide;
    const duration = touchdown + settle;
    return {
      kind,
      duration,
      touchdown,
      at(t) {
        if (t >= duration) return frame(0, 0, { landed: true });
        const opened = t < pop ? 0 : Math.min(1, (t - pop) / 0.32);
        // Popping: up past open and back.
        const chute = t < pop ? 0 : opened < 1 ? smoothstep(opened) + 0.14 * Math.sin(Math.PI * opened) : 1;
        if (t < pop) return frame(side(t, touchdown), below(dy0 + 0.5 * g * t * t));
        if (t < touchdown) {
          const s = (t - pop) / glide;
          const f = 1 - Math.pow(1 - s, 1.6);
          const sway = 0.16 * Math.sin(Math.PI * 2 * 0.55 * (t - pop)) * smoothstep(s * 4) * Math.pow(1 - s, 0.7);
          return frame(side(t, touchdown), below(dyPop * (1 - f)), { chute, sway });
        }
        const k = (t - touchdown) / settle;
        return frame(0, 0, { landed: true, chute: 1 - smoothstep(k * 1.15), squash: Math.sin(Math.PI * Math.min(1, k * 2)) * 0.5 });
      },
    };
  }

  // The trampoline (the user: it "doesn't bounce at same rate as animal"): one timeline for both. It stands up on the
  // perch while the animal falls; each time the animal comes down on the bed they go down together and back up
  // (`BED_DIPS`: a half sine), the bed exactly under its feet (`bedSurface`); in the air between, the bed rests and is
  // still. Two bounces, a landing it stays on, then the trampoline folds down to the perch with it aboard and is gone.
  // From too low for a bounce worth the name (never chosen so, but asked for), it is a low drop.
  if (h < 40) return fallPlan("low", dx0, dy0);
  const R = BED_REST;
  const b1 = Math.min(80, 0.18 * h);
  const hops = [b1, b1 * 0.35].map((b) => ({ b, time: 2 * Math.sqrt((2 * b) / G_TRAMP) }));
  const after = BED_DIPS.reduce((s, d) => s + d.time, 0) + hops.reduce((s, a) => s + a.time, 0) + TRAMP_FOLD_S + settle;
  // Down to the bed under gravity, quicker from very high so the whole thing stays within `MAX_FALL_S`.
  let fall = Math.sqrt((2 * (h - R)) / G_TRAMP);
  if (fall + after > MAX_FALL_S - 0.01) fall = MAX_FALL_S - 0.01 - after;
  const gFall = (2 * (h - R)) / (fall * fall);
  // When each part starts: fall, dip, hop, dip, hop, dip, fold.
  const parts: Array<{ kind: "dip" | "hop"; i: number; start: number; time: number }> = [];
  let at = fall;
  for (let i = 0; i < BED_DIPS.length; i++) {
    parts.push({ kind: "dip", i, start: at, time: BED_DIPS[i].time });
    at += BED_DIPS[i].time;
    if (i < hops.length) {
      parts.push({ kind: "hop", i, start: at, time: hops[i].time });
      at += hops[i].time;
    }
  }
  const foldAt = at;
  const touchdown = foldAt + TRAMP_FOLD_S;
  const duration = touchdown + settle;
  // It stands up quickly, and always before it is landed on.
  const stand = (t: number) => smoothstep(t / Math.min(0.25, fall * 0.8));
  const lastDip = BED_DIPS.length - 1;
  /** Its body at time t, all but what lags behind (`headDip`, `flop`, worked out from this a moment earlier). */
  const body = (t: number): Bounce => {
    if (t <= 0) return NO_BOUNCE;
    if (t >= touchdown) {
      // Down on the perch: up out of its landing crouch.
      const k = Math.max(0, 1 - smoothstep((t - touchdown) / (settle * 0.85)));
      return { ...NO_BOUNCE, crouch: CROUCH[lastDip] * k, squash: SQUASH[lastDip] * k };
    }
    // Falling onto the bed: looking down at it.
    if (t < fall) return { ...NO_BOUNCE, look: -smoothstep(t / fall) };
    // Folding down with it aboard: still in its landing crouch.
    if (t >= foldAt) return { ...NO_BOUNCE, crouch: CROUCH[lastDip], squash: SQUASH[lastDip] };
    let p = parts[0];
    for (const q of parts) if (t >= q.start) p = q;
    const u = (t - p.start) / p.time;
    if (p.kind === "dip") return { ...NO_BOUNCE, ...dipPose(p.i, u) };
    return { ...NO_BOUNCE, ...hopPose(p.i, u, 4 * hops[p.i].b * u * (1 - u)) };
  };
  /** Its body as `body` has it, with its head and ears (or tail) following a beat behind. */
  const bounce = (t: number): Bounce => {
    const b = body(t);
    const lagged = (lag: number) => Math.min(1, Math.max(0, body(t - lag).crouch / CROUCH[0]));
    return { ...b, headDip: lagged(HEAD_LAG), flop: lagged(FLOP_LAG) - 0.6 * b.air };
  };
  return {
    kind,
    duration,
    touchdown,
    at(t) {
      if (t >= duration) return frame(0, 0, { landed: true, bounce: NO_BOUNCE });
      if (t >= touchdown) return frame(0, 0, { landed: true, impacts: BED_DIPS.length, bounce: bounce(t) });
      if (t < fall) {
        // Never below the bed it is falling onto.
        const dy = Math.min(-R * stand(t), below(dy0 + 0.5 * gFall * t * t));
        return frame(side(t, fall), dy, { tramp: stand(t), bounce: bounce(t) });
      }
      if (t >= foldAt) {
        const lift = 1 - smoothstep((t - foldAt) / TRAMP_FOLD_S);
        return frame(0, -R * lift, { tramp: lift, contact: true, impacts: BED_DIPS.length, bounce: bounce(t) });
      }
      let p = parts[0];
      for (const q of parts) if (t >= q.start) p = q;
      const u = (t - p.start) / p.time;
      if (p.kind === "dip") {
        const bed = BED_DIPS[p.i].depth * Math.sin(Math.PI * u);
        return frame(0, -R + bed, { tramp: 1, bed, contact: true, impacts: p.i + 1, bounce: bounce(t) });
      }
      return frame(0, -R - 4 * hops[p.i].b * u * (1 - u), { tramp: 1, impacts: p.i + 1, bounce: bounce(t) });
    },
  };
}
