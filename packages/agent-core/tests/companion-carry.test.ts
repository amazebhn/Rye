import { describe, expect, test } from "bun:test";
import {
  BED_DIPS,
  BED_REST,
  bedSurface,
  bodyBox,
  CROUCH,
  dipPose,
  DRAG_PX,
  dropKind,
  easedApproach,
  fallPlan,
  hopPose,
  liftFromRest,
  nuzzleAt,
  NUZZLE_HZ,
  PET_EASE_IN_S,
  PET_EASE_OUT_S,
  PET_LIFT_RATE,
  PET_SETTLE_S,
  petReaction,
  REACH_PX,
  STRETCH,
  GRIP_TILT_MAX,
  gripTilt,
  heldTilt,
  HOLD_TILT_MAX,
  inBox,
  landingX,
  LOW_DROP,
  MAX_FALL_S,
  PET_DWELL_MS,
  petDwell,
  pressState,
  stepSwing,
  SWING,
  swingAt,
  TOUCH_HOLD_MS,
  TOUCH_SLOP,
  type DropKind,
  type Press,
} from "../../../apps/web/src/components/fun/carry";
import { TRAMP_W, trampolineArt } from "../../../apps/web/src/components/fun/trampoline";
import { capybara } from "../../../apps/web/src/components/fun/capybaraModel";
import { duck } from "../../../apps/web/src/components/fun/duckModel";

// Picking the companion up, carrying it and dropping it (apps/web/src/components/fun/carry.ts).

describe("the press", () => {
  test("the body box is round its feet and up its height, with a little to spare", () => {
    const b = bodyBox(300, 500, 40, 60);
    expect(inBox(b, 300, 470)).toBe(true);
    expect(inBox(b, 343, 500)).toBe(true);
    expect(inBox(b, 345, 500)).toBe(false);
    expect(inBox(b, 300, 437)).toBe(true);
    expect(inBox(b, 300, 435)).toBe(false);
    expect(inBox(b, 300, 505)).toBe(false);
  });

  test("a mouse picks it up once it has moved a few pixels, and a click that doesn't move never does", () => {
    const p: Press = { pointer: "mouse", x: 100, y: 100, at: 0 };
    expect(pressState(p, 5000, 100, 100)).toBe("wait");
    expect(pressState(p, 10, 102, 102)).toBe("wait");
    expect(pressState(p, 10, 100 + DRAG_PX, 100)).toBe("grab");
  });

  test("a finger must be held still first, so a tap or a scroll never picks it up", () => {
    const p: Press = { pointer: "touch", x: 100, y: 100, at: 0 };
    // A quick move: a scroll.
    expect(pressState(p, 100, 100, 100 + TOUCH_SLOP + 1)).toBe("cancel");
    // Small jitter before the hold is up: still waiting.
    expect(pressState(p, 200, 103, 104)).toBe("wait");
    // Held long enough: armed, and the next move picks it up.
    expect(pressState(p, TOUCH_HOLD_MS, 101, 101)).toBe("armed");
    const armed = { ...p, armed: { x: 101, y: 101 } };
    expect(pressState(armed, TOUCH_HOLD_MS + 50, 102, 102)).toBe("armed");
    expect(pressState(armed, TOUCH_HOLD_MS + 50, 101, 101 + DRAG_PX)).toBe("grab");
    // Once armed a long move is a grab, not a scroll.
    expect(pressState(armed, TOUCH_HOLD_MS + 50, 101, 200)).toBe("grab");
  });
});

describe("the swing", () => {
  const run = (hand: (t: number) => number, seconds: number, dt = 1 / 30) => {
    let s = swingAt(hand(0));
    const angles: number[] = [];
    for (let t = dt; t <= seconds + 1e-9; t += dt) {
      s = stepSwing(s, hand(t), dt);
      angles.push(s.angle);
    }
    return { s, angles };
  };

  test("a hand moving off to the right leaves the body swaying behind it (to the left) first", () => {
    const { angles } = run((t) => 400 + 600 * Math.min(t, 0.4), 0.2);
    expect(Math.min(...angles)).toBeLessThan(-0.01);
    expect(Math.max(...angles)).toBeLessThanOrEqual(1e-9);
  });

  test("a gentle sway, never an arc: slow, well damped, a few degrees at most", () => {
    // About 0.6 swings a second, 0.75 damped, at most about 5°.
    expect(SWING.omega / (2 * Math.PI)).toBeGreaterThan(0.5);
    expect(SWING.omega / (2 * Math.PI)).toBeLessThan(0.7);
    expect(SWING.damping).toBeGreaterThanOrEqual(0.7);
    expect(SWING.max).toBeLessThanOrEqual((5.5 * Math.PI) / 180);
    // An ordinary carry (150 px in 0.3 s) sways it about 2–4°, and it is still within two seconds of the hand stopping.
    const carried = run((t) => 400 + 150 * Math.min(1, t / 0.3), 2.3);
    const peak = Math.max(...carried.angles.map(Math.abs));
    expect(peak).toBeGreaterThan((1.5 * Math.PI) / 180);
    expect(peak).toBeLessThan((4 * Math.PI) / 180);
    expect(Math.abs(carried.s.angle)).toBeLessThan((0.3 * Math.PI) / 180);
    // As the hand stops it sways forward, less than it lagged, and then it is done: no swinging back and forth.
    const back = Math.max(...carried.angles);
    expect(back).toBeLessThan(peak);
    let turns = 0;
    for (let i = 2; i < carried.angles.length; i++) {
      const [a, b, c] = carried.angles.slice(i - 2, i + 1);
      if ((b - a) * (c - b) < 0 && Math.abs(b) > (0.2 * Math.PI) / 180) turns += 1;
    }
    expect(turns).toBeLessThanOrEqual(2);
  });

  test("it stays within its limit even when shaken hard, easing into it, and settles once the hand rests", () => {
    const shaken = run((t) => (t < 2 ? 400 + 300 * Math.sign(Math.sin(t * 20)) : 400), 2);
    for (const a of shaken.angles) expect(Math.abs(a)).toBeLessThanOrEqual(SWING.max + 1e-9);
    // Eased into, never held hard against the limit.
    for (const a of shaken.angles) expect(Math.abs(a)).toBeLessThan(SWING.max);
    let s = shaken.s;
    for (let i = 0; i < 30 * 3; i++) s = stepSwing(s, 400, 1 / 30);
    expect(Math.abs(s.angle)).toBeLessThan(0.01);
    expect(Math.abs(s.vel)).toBeLessThan(0.05);
  });

  test("a hand moving steadily leaves it hanging nearly straight (only changes of speed swing it)", () => {
    const { s } = run((t) => 100 + 200 * t, 4);
    expect(Math.abs(s.angle)).toBeLessThan(0.02);
  });

  test("uneven pointer events don't make it shake, and a step of no time changes nothing", () => {
    let s = swingAt(100);
    for (let i = 0; i < 60; i++) s = stepSwing(s, 100 + (i % 2 ? 1 : -1), i % 3 ? 1 / 60 : 1 / 30);
    expect(Math.abs(s.angle)).toBeLessThan(0.05);
    const same = stepSwing(s, 300, 0);
    expect(same.angle).toBe(s.angle);
    expect(same.hx).toBe(300);
  });
});

describe("held level", () => {
  test("both animals are held by the middle of their backs and hang within a few degrees of level", () => {
    for (const a of [capybara, duck]) {
      // The grip is over its middle (between its rump and its head), on top of its back.
      expect(Math.abs(a.grip[0] - a.core[0])).toBeLessThan(0.1);
      expect(a.grip[1]).toBeGreaterThan(a.core[1]);
      expect(Math.abs(a.holdTilt)).toBeLessThanOrEqual((2 * Math.PI) / 180);
    }
  });

  test("where it was grabbed tips it only a little: the rump comes up when grabbed by the rump", () => {
    expect(gripTilt(0, 0.7)).toBe(0);
    // Behind the middle (the rump): nose down; ahead (the shoulders): nose up; never past GRIP_TILT_MAX.
    expect(gripTilt(-0.5, 0.7)).toBeLessThan(0);
    expect(gripTilt(0.5, 0.7)).toBeGreaterThan(0);
    expect(Math.abs(gripTilt(-5, 0.7))).toBeCloseTo(GRIP_TILT_MAX, 12);
    expect(Math.abs(gripTilt(5, 0.7))).toBeCloseTo(GRIP_TILT_MAX, 12);
    expect(GRIP_TILT_MAX).toBeLessThanOrEqual((3 * Math.PI) / 180);
  });

  test("its sag, the grab and the sway together never pitch it more than a few degrees", () => {
    expect(HOLD_TILT_MAX).toBeLessThanOrEqual((6 * Math.PI) / 180);
    for (const a of [capybara, duck]) {
      for (const along of [-3, -0.6, -0.2, 0, 0.2, 0.6, 3]) {
        const grip = gripTilt(along, a.halfWidth);
        for (const swing of [-SWING.max, -0.05, 0, 0.03, SWING.max, 0.5, -0.5]) {
          const t = heldTilt(a.holdTilt, grip, swing);
          expect(Math.abs(t.tilt) + Math.abs(t.swing)).toBeLessThanOrEqual(HOLD_TILT_MAX + 1e-12);
          // The sway keeps its side, and within the room left it is untouched.
          if (swing !== 0 && t.swing !== 0) expect(Math.sign(t.swing)).toBe(Math.sign(swing));
        }
      }
    }
    expect(heldTilt(0.01, 0, 0.02)).toEqual({ tilt: 0.01, swing: 0.02 });
  });
});

describe("petting waits a moment", () => {
  test("a hand must rest on it for the dwell before it is petted", () => {
    // Shorter since the reaction eases in (the user: "the delay can be lowered a bit too"), but longer than a hand
    // passing over it takes.
    expect(PET_DWELL_MS).toBeGreaterThanOrEqual(350);
    expect(PET_DWELL_MS).toBeLessThanOrEqual(450);
    let s = petDwell(null, { under: true, pressed: false, now: 1000 });
    expect(s).toEqual({ since: 1000, petting: false });
    s = petDwell(s.since, { under: true, pressed: false, now: 1000 + PET_DWELL_MS - 1 });
    expect(s.petting).toBe(false);
    s = petDwell(s.since, { under: true, pressed: false, now: 1000 + PET_DWELL_MS });
    expect(s.petting).toBe(true);
    // It stays petted while the hand stays.
    expect(petDwell(s.since, { under: true, pressed: false, now: 9000 }).petting).toBe(true);
  });

  test("reaching for it and pressing to pick it up never pets it; the wait starts over after a press", () => {
    // Hover a moment, then press: no petting, and the wait is gone.
    let s = petDwell(null, { under: true, pressed: false, now: 0 });
    s = petDwell(s.since, { under: true, pressed: false, now: PET_DWELL_MS - 50 });
    expect(s.petting).toBe(false);
    s = petDwell(s.since, { under: true, pressed: true, now: PET_DWELL_MS - 30 });
    expect(s).toEqual({ since: null, petting: false });
    // Held down for a long while (a pick-up starting): still nothing.
    s = petDwell(s.since, { under: true, pressed: true, now: 5000 });
    expect(s.petting).toBe(false);
    // Released and still there: a fresh wait from the release.
    s = petDwell(s.since, { under: true, pressed: false, now: 5100 });
    expect(s).toEqual({ since: 5100, petting: false });
    expect(petDwell(s.since, { under: true, pressed: false, now: 5100 + PET_DWELL_MS }).petting).toBe(true);
    // A press while already petted ends it.
    expect(petDwell(0, { under: true, pressed: true, now: 9000 }).petting).toBe(false);
  });

  test("the hand leaving resets the wait", () => {
    let s = petDwell(null, { under: true, pressed: false, now: 0 });
    s = petDwell(s.since, { under: false, pressed: false, now: 500 });
    expect(s.since).toBeNull();
    s = petDwell(s.since, { under: true, pressed: false, now: 600 });
    expect(petDwell(s.since, { under: true, pressed: false, now: 600 + PET_DWELL_MS - 50 }).petting).toBe(false);
  });
});

describe("petting eases in and out", () => {
  const FRAME = 1 / 30;
  /** `easedApproach` run frame by frame from `from` toward `to` for `seconds`. */
  const run = (from: number, to: number, seconds: number, ease: number) => {
    const out = [from];
    for (let t = 0; t < seconds - 1e-9; t += FRAME) out.push(easedApproach(out[out.length - 1], to, ease, FRAME));
    return out;
  };

  test("into it over about a second, starting and ending slowly, never jumping", () => {
    expect(PET_EASE_IN_S).toBeGreaterThanOrEqual(0.8);
    expect(PET_EASE_IN_S).toBeLessThanOrEqual(1.2);
    expect(PET_SETTLE_S).toBeGreaterThanOrEqual(0.8);
    expect(PET_SETTLE_S).toBeLessThanOrEqual(1.2);
    const k = run(0, 1, PET_EASE_IN_S + 0.1, PET_EASE_IN_S);
    // Half way at half time, all the way by the end, and only rising.
    const half = Math.round(PET_EASE_IN_S / 2 / FRAME);
    expect(k[half]).toBeGreaterThan(0.4);
    expect(k[half]).toBeLessThan(0.6);
    expect(k[k.length - 1]).toBeCloseTo(1, 9);
    for (let i = 1; i < k.length; i++) expect(k[i]).toBeGreaterThanOrEqual(k[i - 1]);
    // Gentle at both ends: the first and last frames move less than one in the middle.
    const steps = k.slice(1).map((v, i) => v - k[i]);
    const most = Math.max(...steps);
    expect(steps[0]).toBeLessThan(most / 4);
    expect(most).toBeLessThan(0.06);
    // Not yet near done after a third of a second (it was nearly all the way in 0.25 s before).
    expect(k[Math.round(0.33 / FRAME)]).toBeLessThan(0.35);
  });

  test("out of it a little quicker, as smoothly, from wherever it had got to", () => {
    expect(PET_EASE_OUT_S).toBeLessThan(PET_EASE_IN_S);
    expect(PET_EASE_OUT_S).toBeGreaterThanOrEqual(0.5);
    for (const from of [1, 0.7, 0.3, 0.05]) {
      const k = run(from, 0, PET_EASE_OUT_S + 0.1, PET_EASE_OUT_S);
      expect(k[k.length - 1]).toBe(0);
      for (let i = 1; i < k.length; i++) {
        expect(k[i]).toBeLessThanOrEqual(k[i - 1]);
        expect(k[i - 1] - k[i]).toBeLessThan(0.08);
      }
    }
    // A hand coming back half way out picks up where it was, no jump.
    const back = easedApproach(0.4, 1, PET_EASE_IN_S, FRAME);
    expect(back).toBeGreaterThan(0.4);
    expect(back - 0.4).toBeLessThan(0.06);
  });

  test("its eyes close and its head leans in gradually, and it nuzzles only once settled into it", () => {
    let prev = petReaction(0);
    expect(prev).toEqual({ eyes: 1, lean: 0, relax: 0, nuzzle: 0 });
    for (let k = 0.01; k <= 1.0001; k += 0.01) {
      const r = petReaction(k);
      expect(r.eyes).toBeLessThanOrEqual(prev.eyes);
      expect(r.lean).toBeGreaterThanOrEqual(prev.lean);
      expect(r.nuzzle).toBeGreaterThanOrEqual(prev.nuzzle);
      // No step between two levels a hundredth apart is big.
      expect(prev.eyes - r.eyes).toBeLessThan(0.05);
      expect(r.lean - prev.lean).toBeLessThan(0.05);
      prev = r;
    }
    expect(petReaction(1)).toMatchObject({ eyes: 0, lean: 1, nuzzle: 1 });
    // Its eyes are still open a while into it, and it doesn't nuzzle until it has leaned in.
    expect(petReaction(0.2).eyes).toBe(1);
    expect(petReaction(0.5).nuzzle).toBe(0);
  });

  test("the nuzzle is a slow, small rub toward the hand's side", () => {
    expect(NUZZLE_HZ).toBeGreaterThanOrEqual(0.5);
    expect(NUZZLE_HZ).toBeLessThanOrEqual(1);
    let lo = Infinity;
    let hi = -Infinity;
    for (let t = 0; t < 4; t += 0.01) {
      const n = nuzzleAt(t, 1, 1);
      lo = Math.min(lo, n.yaw);
      hi = Math.max(hi, n.yaw);
      // Its head tips to the hand's side, never away from it.
      expect(n.tilt).toBeGreaterThanOrEqual(0);
      expect(nuzzleAt(t, 1, -1).tilt).toBeLessThanOrEqual(0);
      const none = nuzzleAt(t, 0, 1);
      expect(Math.abs(none.yaw) + Math.abs(none.tilt)).toBe(0);
    }
    // A rub big enough to move a drawn pixel at the end of its snout (about 0.03 rad), small enough to be gentle.
    expect(hi - lo).toBeGreaterThan(0.1);
    expect(hi - lo).toBeLessThan(0.4);
    // Leaning toward the hand on average.
    expect(hi + lo).toBeGreaterThan(0);
  });

  test("picked up at any point of easing in, it lifts from there: no jump, never left lying down", () => {
    const FRAME = 1 / 30;
    for (let into = 0; into <= PET_SETTLE_S + 0.3; into += FRAME) {
      // Petted for `into` seconds: settling down and easing into it.
      let sit = 0;
      let pet = 0;
      for (let t = 0; t < into - 1e-9; t += FRAME) {
        sit = easedApproach(sit, 1, PET_SETTLE_S, FRAME);
        pet = easedApproach(pet, 1, PET_EASE_IN_S, FRAME);
      }
      // Then picked up: every frame from there moves it by no more than the lift's rate, and it is up within a few.
      let frames = 0;
      while (sit > 0 || pet > 0) {
        const s = liftFromRest(sit, FRAME);
        const p = liftFromRest(pet, FRAME);
        expect(sit - s).toBeLessThanOrEqual(PET_LIFT_RATE * FRAME + 1e-9);
        expect(pet - p).toBeLessThanOrEqual(PET_LIFT_RATE * FRAME + 1e-9);
        expect(s).toBeLessThanOrEqual(sit);
        sit = s;
        pet = p;
        frames += 1;
        expect(frames).toBeLessThanOrEqual(Math.ceil(30 / PET_LIFT_RATE));
      }
      expect(sit).toBe(0);
      expect(pet).toBe(0);
    }
  });
});

describe("where and how it lands", () => {
  test("it lands at the release's x, clamped to where it can stand", () => {
    const span = { left: 200, right: 900, y: 600 };
    expect(landingX(500, span)).toBe(500);
    expect(landingX(50, span)).toBe(200);
    expect(landingX(2000, span)).toBe(900);
  });

  test("the kind of drop goes by height, how far to the side, and the animal", () => {
    const capy = { windowHeight: 900, glide: "parachute" as const, trampoline: true };
    const duck = { windowHeight: 900, glide: "flap" as const, trampoline: false };
    expect(dropKind({ ...capy, height: LOW_DROP, side: 0 })).toBe("low");
    expect(dropKind({ ...capy, height: -40, side: 0 })).toBe("low");
    expect(dropKind({ ...capy, height: LOW_DROP + 1, side: 0 })).toBe("parachute");
    expect(dropKind({ ...duck, height: LOW_DROP + 1, side: 0 })).toBe("flap");
    // Low but far off to the side: it glides over.
    expect(dropKind({ ...capy, height: 20, side: 200 })).toBe("parachute");
    expect(dropKind({ ...duck, height: 20, side: -200 })).toBe("flap");
    // Very high: the capybara bounces on a trampoline; the duck still flaps.
    expect(dropKind({ ...capy, height: 0.6 * 900 + 1, side: 0 })).toBe("trampoline");
    expect(dropKind({ ...duck, height: 0.6 * 900 + 1, side: 0 })).toBe("flap");
  });
});

describe("the fall", () => {
  const kinds: DropKind[] = ["low", "set", "flap", "parachute", "trampoline"];
  const starts: Array<[number, number]> = [
    [0, -10],
    [0, -50],
    [40, -60],
    [-300, -120],
    [0, -400],
    [250, -900],
    [0, -1600],
    [600, -30],
    [0, 25],
    [-120, 40],
    [0, 0],
  ];

  for (const kind of kinds) {
    test(`${kind}: ends exactly on the perch, never goes below it, within a few seconds`, () => {
      for (const [dx0, dy0] of starts) {
        const plan = fallPlan(kind, dx0, dy0);
        expect(plan.duration).toBeLessThanOrEqual(MAX_FALL_S);
        expect(plan.touchdown).toBeLessThanOrEqual(plan.duration);
        const first = plan.at(0);
        // It starts where it was let go (the flap's drift and bob start at nothing).
        expect(Math.abs(first.dx - dx0)).toBeLessThan(1e-6);
        expect(Math.abs(first.dy - dy0)).toBeLessThan(1e-6);
        const ceiling = Math.max(0, dy0);
        let prevT = 0;
        for (let t = 0; t <= plan.duration + 0.05; t += 1 / 120) {
          const f = plan.at(t);
          expect(f.dy).toBeLessThanOrEqual(ceiling + 1e-9);
          expect(Number.isFinite(f.dx) && Number.isFinite(f.dy)).toBe(true);
          if (t >= plan.touchdown) {
            expect(f.landed).toBe(true);
            expect(f.dx).toBe(0);
            expect(f.dy).toBe(0);
          }
          prevT = t;
        }
        expect(prevT).toBeGreaterThanOrEqual(plan.duration);
        const end = plan.at(plan.duration);
        expect(end).toMatchObject({ dx: 0, dy: 0, landed: true, chute: 0, flap: 0, squash: 0 });
        expect(end.tramp).toBe(0);
      }
    });
  }

  test("a trampoline asked for from too low is a plain low drop", () => {
    expect(fallPlan("trampoline", 0, -20).kind).toBe("low");
    expect(fallPlan("trampoline", 0, -600).kind).toBe("trampoline");
  });

  test("let go below where it stands, it comes straight up onto the perch, never lower", () => {
    for (const kind of kinds) {
      const plan = fallPlan(kind, 0, 30);
      for (let t = 0; t < plan.touchdown; t += 1 / 60) expect(plan.at(t).dy).toBeLessThanOrEqual(30);
    }
  });

  test("a low drop is short, a set-down calm, and both take time to come over sideways", () => {
    expect(fallPlan("low", 0, -10).duration).toBeLessThan(0.6);
    expect(fallPlan("set", 0, -300).touchdown).toBeGreaterThan(0.5);
    expect(fallPlan("low", 400, -10).touchdown).toBeGreaterThanOrEqual(0.6 - 1e-9);
  });

  test("the duck flaps the whole way down and stops flapping once landed", () => {
    const plan = fallPlan("flap", 50, -500);
    for (let t = 0; t < plan.touchdown; t += 0.05) expect(plan.at(t).flap).toBe(1);
    expect(plan.at(plan.duration - 0.01).flap).toBeLessThan(0.1);
    // It comes down gently: never faster than a gentle descent on average.
    expect(plan.touchdown).toBeGreaterThan(500 / 400);
  });

  test("the parachute pops after a short drop, sways gently, and folds once it is down", () => {
    const plan = fallPlan("parachute", 0, -500);
    expect(plan.at(0.02).chute).toBe(0);
    let peak = 0;
    let sway = 0;
    for (let t = 0; t < plan.touchdown; t += 1 / 60) {
      const f = plan.at(t);
      peak = Math.max(peak, f.chute);
      sway = Math.max(sway, Math.abs(f.sway));
    }
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(1.2);
    expect(sway).toBeGreaterThan(0.05);
    expect(sway).toBeLessThanOrEqual(0.16 + 1e-9);
    expect(plan.at(plan.touchdown + 0.01).chute).toBeGreaterThan(0.5);
    expect(plan.at(plan.duration - 0.01).chute).toBeLessThan(0.1);
    // Slower than falling freely: it floats.
    expect(plan.touchdown).toBeGreaterThan(Math.sqrt((2 * 500) / 2200) * 2);
  });

  test("the trampoline: it bounces twice and lands on it, then it folds down to the perch and goes", () => {
    const plan = fallPlan("trampoline", 0, -800);
    let impacts = 0;
    const tops: number[] = [];
    let prev = plan.at(0);
    let rising = false;
    for (let t = 0; t <= plan.duration; t += 1 / 240) {
      const f = plan.at(t);
      impacts = Math.max(impacts, f.impacts);
      if (f.impacts >= 1 && !f.contact && !f.landed) {
        if (f.dy < prev.dy) rising = true;
        else if (rising && f.dy > prev.dy) {
          tops.push(prev.dy);
          rising = false;
        }
      }
      prev = f;
    }
    expect(impacts).toBe(BED_DIPS.length);
    expect(tops.length).toBe(2);
    // The first bounce is the higher, and neither reaches near where it was dropped from.
    expect(-tops[0]).toBeGreaterThan(-tops[1]);
    expect(-tops[0]).toBeLessThanOrEqual(BED_REST + 80 + 1e-6);
    // The trampoline is up before it is first landed on, and gone at the end.
    expect(plan.at(0.3).tramp).toBe(1);
    expect(plan.at(plan.duration).tramp).toBe(0);
  });

  // One timeline for both (the user: the trampoline "doesn't bounce at same rate as animal").
  for (const [dx0, dy0] of [
    [0, -800],
    [180, -560],
    [0, -1600],
    [-40, -120],
  ] as Array<[number, number]>) {
    test(`the trampoline's bed and the animal move as one (from ${dx0}, ${dy0})`, () => {
      const plan = fallPlan("trampoline", dx0, dy0);
      expect(plan.duration).toBeLessThanOrEqual(MAX_FALL_S);
      const dt = 1 / 600;
      let prev = plan.at(0);
      let dips = 0;
      for (let t = dt; t <= plan.duration + dt; t += dt) {
        const f = plan.at(t);
        expect(f.bed).toBeGreaterThanOrEqual(0);
        expect(f.bed).toBeLessThanOrEqual(BED_DIPS[0].depth + 1e-9);
        if (f.contact) {
          // On the bed: its feet exactly where the bed is, so the two go down and up together.
          expect(f.dy).toBeCloseTo(bedSurface(f), 9);
          if (prev.contact) expect(f.dy - prev.dy).toBeCloseTo(bedSurface(f) - bedSurface(prev), 9);
        } else if (!f.landed) {
          // In the air: the bed rests and is still, and it is above it.
          expect(f.bed).toBe(0);
          expect(f.dy).toBeLessThanOrEqual(bedSurface(f) + 1e-9);
        }
        // The bed dips only under it, rebounds as it leaves, and rests between.
        if (f.bed > 0) expect(f.contact).toBe(true);
        if (f.contact && !prev.contact && f.tramp === 1) dips += 1;
        prev = f;
      }
      expect(dips).toBe(BED_DIPS.length);
    });
  }

  test("each dip lasts several frames at 30 a second, and the bed's deepest is under it", () => {
    for (const d of BED_DIPS) expect(d.time * 30).toBeGreaterThanOrEqual(5);
    const plan = fallPlan("trampoline", 0, -800);
    let deepest = { bed: 0, dy: -Infinity };
    for (let t = 0; t < plan.duration; t += 1 / 600) {
      const f = plan.at(t);
      if (f.bed > deepest.bed) deepest = { bed: f.bed, dy: f.dy };
    }
    expect(deepest.bed).toBeCloseTo(BED_DIPS[0].depth, 2);
    expect(deepest.dy).toBeCloseTo(-BED_REST + BED_DIPS[0].depth, 2);
  });
});

// The user: "pet doesn't bend their knee or react really to the trampoline".
describe("its body on the trampoline", () => {
  const drops: Array<[number, number]> = [
    [0, -800],
    [180, -560],
    [0, -1600],
    [-40, -120],
  ];

  test("in each dip its legs fold deepest when the bed is lowest, its hips further down than the bed", () => {
    for (let i = 0; i < BED_DIPS.length; i++) {
      let deepest = { u: 0, crouch: -Infinity };
      for (let u = 0; u <= 1.0001; u += 0.01) {
        const c = dipPose(i, u).crouch;
        if (c > deepest.crouch + 1e-12) deepest = { u, crouch: c };
      }
      // The bed is lowest half way through its dip (a half sine), and so is the crouch.
      expect(deepest.u).toBeCloseTo(0.5, 2);
      expect(deepest.crouch).toBeCloseTo(CROUCH[i], 6);
      // Its hips go down further than the bed (its body sinks more than the bed itself), by at least a drawn pixel.
      expect(deepest.crouch).toBeGreaterThan(2);
    }
    expect(CROUCH[0]).toBeGreaterThan(CROUCH[1]);
    // The landing it stays on is a proper crouch: deeper than the bed's last dip, and held.
    const last = BED_DIPS.length - 1;
    expect(CROUCH[last]).toBeGreaterThan(BED_DIPS[last].depth);
    expect(dipPose(last, 1).crouch).toBeCloseTo(CROUCH[last], 9);
  });

  test("leaving the bed its legs straighten and push, its body stretches, and its feet reach down as it goes", () => {
    for (let i = 0; i < BED_DIPS.length - 1; i++) {
      // Straight again as it leaves, and stretched.
      expect(dipPose(i, 1).crouch).toBeCloseTo(0, 9);
      expect(dipPose(i, 1).squash).toBeCloseTo(-STRETCH, 9);
      // Unfolding through the end of the dip.
      for (let u = 0.55; u < 1; u += 0.05) expect(dipPose(i, u + 0.05).crouch).toBeLessThan(dipPose(i, u).crouch);
      // Just off the bed its feet reach down (as far as the height it has risen allows), then come up into the air.
      const rise = (u: number) => 4 * 40 * u * (1 - u);
      const early = hopPose(i, 0.12, rise(0.12));
      expect(early.reach).toBeGreaterThan(REACH_PX * 0.8);
      expect(early.squash).toBeLessThan(0);
      expect(hopPose(i, 0.5, rise(0.5))).toMatchObject({ reach: 0 });
      expect(hopPose(i, 0.5, rise(0.5)).air).toBeGreaterThan(0.9);
    }
    // The biggest bounce is the happy one.
    expect(hopPose(0, 0.45, 50).joy).toBe(1);
    expect(hopPose(1, 0.45, 50).joy).toBe(0);
    // It looks up going up and down at the bed coming down.
    expect(hopPose(0, 0.1, 10).look).toBeGreaterThan(0.9);
    expect(hopPose(0, 0.95, 10).look).toBeLessThan(-0.9);
  });

  for (const [dx0, dy0] of drops) {
    test(`its feet stay on the bed through every contact and never go below it (from ${dx0}, ${dy0})`, () => {
      const plan = fallPlan("trampoline", dx0, dy0);
      for (let t = 0; t <= plan.duration + 1e-9; t += 1 / 600) {
        const f = plan.at(t);
        const b = f.bounce!;
        expect(b).toBeDefined();
        if (f.contact) {
          // On the bed: its feet where the bed is (their offset is the bed's, the legs not reaching), its hips down
          // into its legs, never up out of them.
          expect(f.dy).toBeCloseTo(bedSurface(f), 9);
          expect(b.reach).toBe(0);
          expect(b.crouch).toBeGreaterThanOrEqual(0);
        } else if (!f.landed) {
          // In the air: feet reaching down, never further than the bed under them.
          expect(f.dy + b.reach).toBeLessThanOrEqual(bedSurface(f) + 1e-9);
        } else {
          expect(b.reach).toBe(0);
        }
      }
    });

    test(`through each contact its hips are lower than standing, and nothing jumps between frames (from ${dx0}, ${dy0})`, () => {
      const plan = fallPlan("trampoline", dx0, dy0);
      const dt = 1 / 600;
      let prev = plan.at(0).bounce!;
      let contactFrames = 0;
      let lowered = 0;
      for (let t = dt; t <= plan.duration + dt; t += dt) {
        const f = plan.at(t);
        const b = f.bounce!;
        if (f.contact) {
          contactFrames += 1;
          if (b.crouch > 0.05) lowered += 1;
        }
        // Continuous: in a six-hundredth of a second nothing moves more than a fraction of a drawn pixel, or of its range.
        expect(Math.abs(b.crouch - prev.crouch)).toBeLessThan(0.25);
        expect(Math.abs(b.reach - prev.reach)).toBeLessThan(0.25);
        expect(Math.abs(b.squash - prev.squash)).toBeLessThan(0.01);
        for (const k of ["air", "look", "joy", "headDip", "flop"] as const) expect(Math.abs(b[k] - prev[k])).toBeLessThan(0.1);
        prev = b;
      }
      // Only the moments it lands on the bed and leaves it are at standing height: nearly every contact frame is lower.
      expect(lowered / contactFrames).toBeGreaterThan(0.85);
      // And it ends as it stands, the crouch let go.
      expect(plan.at(plan.duration).bounce).toMatchObject({ crouch: 0, squash: 0, reach: 0, air: 0, joy: 0 });
    });
  }

  test("its head dips a beat after its body, and its ears or tail flop after that", () => {
    const plan = fallPlan("trampoline", 0, -800);
    let body = { t: 0, v: -1 };
    let head = { t: 0, v: -1 };
    // The first dip: when each is deepest.
    for (let t = 0; t < plan.duration; t += 1 / 1200) {
      const f = plan.at(t);
      if (f.impacts !== 1) continue;
      const b = f.bounce!;
      if (b.crouch > body.v) body = { t, v: b.crouch };
      if (b.headDip > head.v) head = { t, v: b.headDip };
    }
    expect(head.t - body.t).toBeGreaterThan(0.05);
    expect(head.t - body.t).toBeLessThan(0.1);
    expect(head.v).toBeCloseTo(1, 2);
  });
});

describe("the trampoline's picture", () => {
  test("seen a little from above: its frame is a flat ellipse, the full width, with legs reaching the line", () => {
    const art = trampolineArt(9, 0);
    expect(art.back.length).toBe(art.front.length);
    for (const row of [...art.back, ...art.front]) expect(row.length).toBe(TRAMP_W);
    const rows = art.back.map((r, i) => [...r].map((c, j) => (art.front[i][j] !== "." ? art.front[i][j] : c)).join(""));
    const filled = rows.map((r, i) => ({ y: art.top + i, n: [...r].filter((c) => c !== ".").length }));
    // Its widest row is the frame's middle, at its rest height.
    const widest = filled.reduce((a, b) => (b.n > a.n ? b : a));
    expect(widest.n).toBe(TRAMP_W);
    expect(Math.abs(widest.y - -9)).toBeLessThanOrEqual(1);
    // Legs go down to (and a little past, the near ones) the line it stands on.
    const legRows = rows.filter((r, i) => art.top + i >= 0 && r.includes("L"));
    expect(legRows.length).toBeGreaterThan(0);
    // The bed is inside the frame, and the near side of the frame is in front.
    expect(art.back.join("")).toContain("B");
    expect(art.front.join("")).toContain("R");
    expect(art.front.join("")).not.toContain("B");
  });

  test("pressed, its middle darkens and its underside bulges below the frame, more the deeper", () => {
    const lowest = (lift: number, sag: number) => {
      const art = trampolineArt(lift, sag);
      let y = -Infinity;
      art.back.forEach((r, i) => {
        if (r.includes("B")) y = art.top + i;
      });
      return y;
    };
    expect(trampolineArt(9, 4).back.join("")).toContain("k");
    expect(trampolineArt(9, 0).back.join("")).not.toContain("k");
    expect(lowest(9, 5)).toBeGreaterThan(lowest(9, 2));
    expect(lowest(9, 2)).toBeGreaterThan(lowest(9, 0));
  });
});
