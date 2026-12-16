import React, { useEffect, useRef } from "react";
import type { CompanionKind } from "../../utils/companionPrefs";
import { capybara } from "./capybaraModel";
import { duck } from "./duckModel";
import { rootOf, rotateY, smooth, transformPoint, type ActKind, type Animal, type HatKind, type Pose, type Treat, type Vec3 } from "./toon";
import { HatSpring } from "./hatSway";
import { useSeason, useSeasonalOn } from "../seasonal/prefs";
import type { SeasonId } from "../seasonal/seasons";
import { createRenderer, CSS_W, GROUND_Y, pixelSize, PX_PER_UNIT, screenPoint } from "./toonRenderer";
import { carry, carryTreat, treatSpan, treatSpot, treatTarget, type Span } from "./perch";
import { TRAMP_COLORS, TRAMP_W, trampolineArt } from "./trampoline";
import {
  BED_REST,
  bedSurface,
  bodyBox,
  dropKind,
  easedApproach,
  fallPlan,
  gripTilt,
  heldTilt,
  inBox,
  landingX,
  liftFromRest,
  nuzzleAt,
  PET_EASE_IN_S,
  PET_EASE_OUT_S,
  PET_SETTLE_S,
  petDwell,
  petReaction,
  pressState,
  stepSwing,
  swingAt,
  TOUCH_HOLD_MS,
  type DropKind,
  type FallPlan,
  type Press,
  type Swing,
} from "./carry";

/**
 * A small low-poly animal that lives on the top edge of the chat composer (or the foot of the window when there is
 * none), for morale: a capybara or a duck (Settings → Advanced → Companion). Toon-shaded and a little pixelated
 * (toonRenderer.ts); the two differ only in their models and a few numbers (capybaraModel.ts, duckModel.ts), and
 * everything here is shared.
 *
 * What it does: mostly rests (stands and looks about, sits up, settles down, naps), facing along the edge, toward you,
 * away to look up at the chat, or with its back to you, now and then glancing over the messages on screen or at a reply
 * as it comes in, and
 * doing some small thing (a yawn, a stretch, a shake, a head tilt; the duck preens and flaps); watches the pointer for
 * a while when it moves nearby, and once in a while comes over to it; begs when a hand hovers just above it; and
 * between rests walks a short way, at an amble, a walk or a hurry, three-quarters toward you or away, looking about as
 * it goes, often to one of the sprouts or worms that come up out of the edge, to eat it. Every turn is stepped and goes
 * the short way round; only a half turn picks a side (through facing you or its back). In season it wears a hat
 * (hats.ts). Its layer never takes a click
 * (pointer-events: none): only a press on its drawn picture is caught, from the document. Hovering over it is petting: it settles, shuts its eyes, leans its head to your hand and
 * floats hearts from it (the duck quacks). How busy it is drifts by itself with its mood (livelier and lazier spells,
 * a brisk trot or a zoomie now and then). Paused while the tab is hidden; still (settled, facing you) under reduced
 * motion.
 *
 * It can be picked up and moved out of the way (carry.ts): a press on it that moves (a long press then a move with a
 * finger) lifts it by the middle of its back, nearly level, and it hangs from the hand, swaying a little behind its
 * movements, legs paddling
 * slowly, looking about. Let go, it comes down onto its perch below: a low drop just lands; from higher the duck
 * flutters down and the capybara floats down under a little parachute, or, from very high, bounces on a trampoline.
 * Escape sets it down gently; the window losing focus drops it.
 */

const ANIMALS: Record<CompanionKind, Animal> = { capybara, duck };
/** The hat for each season's decorations (hats.ts; the user: "worth trying pet hats"). */
const HAT_FOR: Record<SeasonId, HatKind> = { christmas: "santa", halloween: "witch", newyear: "party" };

const FPS = 30;
/**
 * How far above the line it walks on the ground under its middle is drawn, CSS pixels: seen from a little above, the
 * feet nearer you then reach just over the line and the far ones stop just short of it.
 */
const RAISE = 3;
/**
 * Its interest in the pointer (CSS pixels, ms). A look starts when the pointer moves within `WATCH_WITHIN`, and lasts
 * while it stays within `WATCH_LEAVE` and keeps moving now and then, and at least `LOOK_HOLD` (the user: "its look
 * range could be further so its not snapping to look and look away").
 */
const WATCH_WITHIN = 500;
const WATCH_LEAVE = 650;
const WATCH_RECENT = 2500;
const WATCH_STALE = 5000;
const LOOK_HOLD = 1600;
/** Coming over to the pointer: at most once in this long (ms), and the chances it does (the user: "doesn't always need to follow cursor"). */
const FOLLOW_GAP: [number, number] = [30000, 60000];
const FOLLOW_STANDING = 0.45;
const FOLLOW_RESTING = 0.2;
/** A hand this far above its top (CSS pixels), too high to pet, is begged from; one still this long is given up on (ms). */
const BEG_ABOVE = 150;
const BEG_STALE = 9000;
/** How many treats can be out at once, and how long one is left before it goes again (ms). */
const TREATS = 3;
const TREAT_LASTS = 300000;
/** The head's quickest turn, radians a second (it eases in and out as well: `Animal.headSpeed`). */
const HEAD_MAX = 4;
/** How long each small act lasts (ms), and how long before the same one again. */
const ACT_LENGTH: Record<ActKind, [number, number]> = {
  yawn: [2000, 2600],
  stretch: [2300, 3000],
  tilt: [1300, 2200],
  shake: [650, 850],
  hop: [380, 420],
  preen: [2600, 4200],
  flap: [800, 1100],
};
const ACT_AGAIN = 45000;
/** Acts that need it standing on its feet. */
const AFOOT_ACTS = new Set<ActKind>(["stretch", "shake", "hop", "flap"]);

/**
 * How busy it is just now, from its mood (-1 lazy … 1 lively), which drifts by itself over minutes: there is no
 * setting (the user: "I don't need pace setting it can be dynamic"). In a livelier spell it walks a little quicker,
 * rests less, does small things more often, turns its head quicker and comes over to the pointer more; in a lazier
 * one, the other way.
 */
interface Tempo {
  /** Times its walking pace. */
  pace: number;
  /** Times how long it rests. */
  rest: number;
  /** Times how quickly its head turns. */
  head: number;
  /** Times the gaps between its small acts. */
  acts: number;
  /** Times its chance of coming over to the pointer. */
  follow: number;
  /** Its chance of getting up off the ground to beg. */
  beg: number;
}
const tempoFor = (mood: number): Tempo => ({
  pace: 1 + 0.15 * mood,
  rest: 1 - 0.3 * mood,
  head: 1 + 0.25 * mood,
  acts: 1 - 0.35 * mood,
  follow: 1 + 0.4 * mood,
  beg: 0.55 + 0.2 * mood,
});
/** A mood lasts a few minutes before it drifts toward another (ms); it eases there over about this long (s). */
const MOOD_SPELL: [number, number] = [90000, 240000];
const MOOD_EASE = 40;
/** A burst of speed (a zoomie): its pace, and at most one in this long (ms). */
const ZOOM_PACE: [number, number] = [1.75, 2.05];
const ZOOM_GAP = 180000;

/**
 * Where it can walk: the top edge of the main composer, else the foot of the content area. Never a floating
 * composer (Quick chat, ⌘K's Tab compose, which is the dock's size and so would win on width) or a message's
 * edit box: it stays on the chat's own composer while those are open. Nor a board's floating chat panel (the
 * user: "keep the pet on the floor for board not ai chat"): on a board it walks the board's foot.
 */
function perchBox(): HTMLElement | null {
  const boxes = [...document.querySelectorAll<HTMLElement>(".input-box")].filter(
    (el) => !el.closest(".quick-chat, .chat-search-overlay, .user-edit, .board-chat") && el.getClientRects().length > 0,
  );
  return boxes.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] ?? null;
}
interface PerchEdge extends Span {
  y: number;
}
/** The perch on `box` (from `perchBox`), else the foot of the content area. */
function perchOn(box: HTMLElement | null): PerchEdge {
  if (box?.isConnected) {
    const r = box.getBoundingClientRect();
    if (r.width > 160) return { y: r.top + 1, left: r.left + 44, right: r.right - 44 };
  }
  const main = document.querySelector<HTMLElement>(".main")?.getBoundingClientRect();
  const left = (main?.left ?? 0) + 60;
  const right = Math.min(window.innerWidth, main?.right ?? window.innerWidth) - 60;
  return { y: window.innerHeight, left, right: Math.max(left + 40, right) };
}
const findPerch = () => perchOn(perchBox());
/** How often the composer is looked for again (ms); in between, the one found is read every frame. */
const PERCH_SEARCH_MS = 250;

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Development only: how far a bent hat's top is drawn from where it sits as built, in drawn pixels (right, up). */
function topOffset([bent, rest]: [Vec3, Vec3]): [number, number] {
  const dpr = window.devicePixelRatio || 1;
  const drawn = pixelSize(dpr) / dpr;
  const a = screenPoint(bent);
  const b = screenPoint(rest);
  return [+((a[0] - b[0]) / drawn).toFixed(2), +((b[1] - a[1]) / drawn).toFixed(2)];
}
const approach = (from: number, to: number, step: number) => (Math.abs(to - from) <= step ? to : from + Math.sign(to - from) * step);
/** Moves `from` toward `to`, quickly at first and gently at the end. */
const ease = (from: number, to: number, rate: number, dt: number) => from + (to - from) * (1 - Math.exp(-rate * dt));
/**
 * One step of a critically damped spring (`w` radians a second, speed capped at `max`): it eases out of where it was
 * and into where it is going, so a head never snaps from one look to the next.
 */
function spring(pos: number, vel: number, target: number, w: number, max: number, dt: number): [number, number] {
  const n = Math.max(1, Math.ceil((w * dt) / 0.25));
  const h = dt / n;
  for (let i = 0; i < n; i++) {
    vel = clamp(vel + (w * w * (target - pos) - 2 * w * vel) * h, -max, max);
    pos += vel * h;
  }
  return [pos, vel];
}

/**
 * Facing, as a yaw: `toward` radians round from side-on toward the camera (or, negative, away from it), looking right
 * or left. Only where it ends up: which way round it turns to get there is `turnWay`'s choice, in `Companion`.
 */
const facing = (right: boolean, toward: number) => (right ? -toward : -(Math.PI - toward));
/** An angle brought into -π…π. */
const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
/**
 * Every turn goes the short way round (the user: facing the chat, it "would turn 270d instead of just turning 90d").
 * Only a turn within this much (radians, about 20°) of a half turn, where both ways are about as long, picks a side:
 * through facing you or through its back.
 */
const HALF_TURN_BAND = 0.35;
/** The most a turn may sweep in one direction without a stop (radians, about 200°): checked in development. */
const MAX_SWEEP = Math.PI + HALF_TURN_BAND;
/** Walking three-quarters away: this much further round than its usual walk, the other side of side-on. */
const AWAY_WALK = 0.14;
/** Resting with its back turned: this much further round than when it looks up at the chat. */
const BACK_REST = 0.15;

/** A treat on the edge, by its distance along the perch. */
interface TreatItem {
  offset: number;
  el: HTMLElement;
  born: number;
}

/** How it rests: on its feet, sitting up on its haunches, or settled down on the ground. */
type Posture = "stand" | "sit" | "loaf";
/**
 * Which way it faces while it rests: along the edge, toward you, three-quarters away looking up at the chat, or with
 * its back turned, looking about at whatever is off in the scene.
 */
type View = "side" | "you" | "chat" | "back";

/** A walk over to the pointer: given up when this time comes, or when the pointer has gone this much further off than `gap`. */
interface Follow {
  giveUpAt: number;
  gap: number;
  /** The way it set off (1 right, -1 left), which is the way it faces when it gets there. */
  dir: number;
  /** Whether it will sit up to beg when it gets there (decided now, so it can aim for where it will sit). */
  sit: boolean;
}

type Mode =
  /**
   * Walking to `target` (or to `treat`, to eat it), `pace` times its usual speed. `follow`: walking over to the
   * pointer, which it keeps heading for (its middle under it) while the pointer stays about. `zoom`: a dash, with
   * this many dashes back still to go. `away`: it walks three-quarters away from you, its back partly turned.
   */
  | { kind: "walk"; target: number; pace: number; treat: TreatItem | null; follow?: Follow | null; zoom?: number; away?: boolean }
  | { kind: "idle"; until: number; posture: Posture; prop: boolean; view: View }
  /** Asleep: it yawns as it settles (`drowsy`), sleeps, then wakes slowly, eyes half open (`waking`). */
  | { kind: "nap"; until: number; zAt: number; stage: "drowsy" | "asleep" | "waking"; stageUntil: number; away: boolean }
  | { kind: "eat"; treat: TreatItem; biteAt: number; bites: number; away: boolean }
  /**
   * Petted, in the posture it was found in (on its feet, it settles down). `rise`: found down with its back to you,
   * it gets up, steps round to face you, and goes down again.
   */
  | { kind: "pet"; posture: Posture; rise: boolean }
  /**
   * Begging a hand that hovers above it, too high to pet: standing (the capybara may sit up), it looks up at the hand,
   * then at you, and back; hops, nods, or quacks. `awayAt`: when the hand left. `rise` as for petting.
   */
  | { kind: "beg"; posture: "stand" | "sit"; atYou: boolean; switchAt: number; awayAt: number | null; until: number; rise: boolean };

/**
 * Off the ground (carry.ts). `held`: under the hand, which it hangs from, `slide` (CSS px) easing out what lay between
 * the hand and its grip when it was picked up, `grip` the pitch from where it was taken (`gripTilt`), `swing` its sway,
 * and when the duck next gives a small flap. `fall`: let go, on its way down to `landX` (a window x on the perch,
 * carried with it), `plan` saying where it is when.
 */
type Air =
  | { kind: "held"; slide: { x: number; y: number }; grip: number; swing: Swing; flapAt: number; flapUntil: number }
  | { kind: "fall"; plan: FallPlan; start: number; landX: number; impacts: number; tramp: Trampoline | null };

/**
 * The trampoline (pixel art, trampoline.ts): its back layer, under the animal, and its front one (the near side of the
 * frame and the near legs), over it; and the rows it was last drawn with (its height, its bed's dip, its top row).
 */
interface Trampoline {
  back: HTMLElement;
  front: HTMLElement;
  lift: number;
  sag: number;
  top: number;
}

/**
 * Where it is held in its own world while picked up: its grip a little above where that is when it stands, so its
 * dangling legs have room below and its head above.
 */
const heldAt = (a: Animal): Vec3 => [0, a.grip[1] + 0.1, 0];
/** Held, it turns three-quarters toward you (radians from side-on). */
const HELD_FACE = 0.5;
/** Under the parachute, the pivot it swings about is this far above the middle of its body (the canopy). */
const CHUTE_PIVOT = 1;
/**
 * Under the parachute it is drawn this much lower in its canvas, and a little to the left (it faces right or left,
 * and its canopy swings), so the canopy above it fits.
 */
const CHUTE_ROOM = 0.27;

/** A message on screen it can look at. */
interface ChatRow {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Pixel art as an SVG: one path per colour, `px` CSS pixels to each of its pixels (the animal's own pixel size). */
function pixelSvg(rows: string[], colors: Record<string, string>, px: number): string {
  const paths = Object.entries(colors)
    .map(([mark, fill]) => {
      const d = rows.flatMap((row, y) => [...row].map((c, x) => (c === mark ? `M${x} ${y}h1v1h-1z` : ""))).join("");
      return d ? `<path fill="${fill}" d="${d}"/>` : "";
    })
    .join("");
  const w = Math.max(...rows.map((r) => r.length));
  return `<svg viewBox="0 0 ${w} ${rows.length}" width="${w * px}" height="${rows.length * px}" shape-rendering="crispEdges" aria-hidden="true">${paths}</svg>`;
}

// A pixel heart: X the outline, O the fill.
const HEART = [".XX.XX.", "XOOXOOX", "XOOOOOX", ".XOOOX.", "..XOX..", "...X..."];
const HEART_COLORS = { X: "var(--companion-line)", O: "currentColor" };
/** A treat's frames, stacked; the stylesheet shows them in turn. */
const treatHtml = (treat: Treat, px: number) => `<div>${treat.frames.map((rows) => pixelSvg(rows, treat.colors, px)).join("")}</div>`;


export default function Companion({ kind }: { kind: CompanionKind }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const groundRef = useRef<HTMLDivElement>(null);
  const floatsRef = useRef<HTMLDivElement>(null);
  // A seasonal hat while the season's decorations are on (Settings → Advanced → Seasonal decorations): read
  // through a ref, so a hat coming or going never starts the animal over.
  const season = useSeason();
  const seasonalOn = useSeasonalOn();
  const hat = seasonalOn && season ? HAT_FOR[season.id] : null;
  const hatRef = useRef<HatKind | null>(hat);
  useEffect(() => {
    hatRef.current = hat;
  }, [hat]);

  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const animal = ANIMALS[kind];
    /** Its mood, -1 lazy … 1 lively, easing toward one that changes every few minutes, mostly near the middle. */
    let mood = rand(-0.4, 0.3);
    let moodTo = mood;
    let moodAt = performance.now() + rand(MOOD_SPELL[0], MOOD_SPELL[1]);
    const tempo = () => tempoFor(mood);
    // A canvas of its own per mount: cleanup loses the WebGL context, and a canvas whose context was lost hands back
    // that same dead context (React's development double mount hit exactly that). It goes over the treats and under
    // the hearts.
    const canvas = document.createElement("canvas");
    canvas.className = "companion";
    layer.insertBefore(canvas, floatsRef.current);
    const dpr = window.devicePixelRatio || 1;
    const renderer = createRenderer(canvas, dpr);
    if (!renderer) {
      canvas.remove();
      return;
    }
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    /** One drawn pixel, in CSS pixels: hearts and treats are drawn with the same. */
    const px = pixelSize(dpr) / dpr;
    /** Ground covered by one walk cycle at its usual stride, CSS pixels along its own length. */
    const stridePx = animal.stride * PX_PER_UNIT;
    const halfWidth = animal.halfWidth * PX_PER_UNIT;
    const height = animal.height * PX_PER_UNIT;
    /** How far ahead of its middle its mouth is on screen when it eats. */
    const mouthPx = animal.mouth * PX_PER_UNIT * Math.cos(animal.walkYaw * 0.6);
    const treatSize = { w: Math.max(...animal.treat.frames[0].map((r) => r.length)) * px, h: animal.treat.frames[0].length * px };
    /** Its usual walking speed, CSS pixels a second, near enough. */
    const speed = stridePx * animal.cadence * Math.cos(animal.walkYaw);

    /** The composer it stands on (looked for again every `PERCH_SEARCH_MS`), and its perch as last read. */
    let perchEl = perchBox();
    let perchSought = performance.now();
    let perch = perchOn(perchEl);
    // It starts on its perch, somewhere in the right half, already settled: it doesn't need to walk the moment the
    // page opens (the user's call). It gets up after a while like any rest.
    let x = still ? perch.right - 20 : clamp(perch.right - rand(20, (perch.right - perch.left) / 2), perch.left, perch.right);
    let y = perch.y;
    // It starts settled down or (an animal that can, the capybara) sitting up on its haunches, with the same odds as any
    // rest (the user: "capy can start sitting too, not just settled").
    const sitShare = animal.sitChance / Math.max(0.01, animal.sitChance + animal.settleChance);
    const startUp = !still && Math.random() < sitShare;
    const pose: Pose = {
      yaw: facing(true, animal.frontYaw),
      phase: 0,
      walk: 0,
      turn: 0,
      sit: startUp ? 0 : 1,
      haunch: startUp ? 1 : 0,
      eat: 0,
      doze: 0,
      headYaw: 0,
      headPitch: 0,
      eyes: 1,
      twitch: 0,
      pet: 0,
      call: 0,
      prop: 0,
      time: 0,
      yawn: 0,
      stretch: 0,
      tilt: 0,
      shake: 0,
      hop: 0,
      preen: 0,
      flap: 0,
      hat: hatRef.current,
    };
    const hatSpring = new HatSpring(animal.hatFeel);
    /** Development only (`__ryeCompanion.hat`): a hat to wear whatever the season (null: none), or undefined to follow it. */
    let forceHat: HatKind | null | undefined;
    let mode: Mode = still
      ? { kind: "idle", until: Infinity, posture: "loaf", prop: false, view: "you" }
      : { kind: "idle", until: performance.now() + rand(8000, 20000), posture: startUp ? "sit" : "loaf", prop: false, view: "you" };
    /** Which way it faces when it isn't walking somewhere. */
    let faceRight = true;
    let now = performance.now();
    let blinkAt = now + rand(2000, 5000);
    let twitchAt = now + rand(animal.twitchEvery[0], animal.twitchEvery[1]) * 1000;
    let twitchUntil = 0;
    let heartAt = 0;
    let callAt = 0;
    let callUntil = 0;
    /** The head's turn and nod speeds (it is a spring: see `spring`). */
    let headYawVel = 0;
    let headPitchVel = 0;
    /** Where it is looking when nothing has its attention: a glance, held for a while. */
    let glance = { yaw: 0, pitch: 0, until: 0 };
    /** Its interest in the pointer: a look held at least a moment, then, after a while, enough for a while. */
    let look = { on: false, since: 0, holdUntil: 0, span: 0, boredUntil: 0 };
    /** The pointer where it may be seen and may pet (see `resolvePointer`), or null. */
    let pointer: { x: number; y: number } | null = null;
    /** The pointer as it last moved, before that check; whether it moved since, and when it was last checked. */
    let raw: { x: number; y: number; time: number } | null = null;
    let rawMoved = false;
    let rawCheckedAt = -1e9;
    /** Where the pointer was last seen, to finish a look at after it has gone. */
    let lastPointer = { x: 0, y: 0 };
    let pointerAt = -1e9;
    /** Whether the page shows the open hand (the pointer is on it). */
    let grabbing = false;
    /** Whether it has decided, this time it is watching the pointer, to come over to it or not; and not before when. */
    let decided = false;
    let followAfter = 0;
    /** Since when a hand has hovered above it; whether it has decided, this time, to get up and beg; not before when. */
    let aboveSince = 0;
    let begDecided = false;
    let begAfter = 0;
    /** How fast the pointer is moving, CSS pixels a second, smoothed: stroking. */
    let stroke = 0;
    /** The sprouts or worms out on the edge, and the one that has just come up and caught its eye. */
    let treats: TreatItem[] = [];
    let treatAt = now + rand(12000, 25000);
    let spotted: { treat: TreatItem; from: number; until: number } | null = null;
    /** The small thing it is doing, if any, the one it will do once it can, and when it may do another. */
    let act: { kind: ActKind; start: number; end: number; side: number } | null = null;
    let queuedAct: ActKind | null = null;
    let lastActKind: ActKind | null = null;
    const lastAct: Partial<Record<ActKind, number>> = {};
    let actAt = now + rand(9000, 20000);
    /** The messages on screen (read every so often, never every frame), and the last one, to notice a new reply. */
    let rows: ChatRow[] = [];
    let rowsAt = 0;
    let lastRow: { el: Element; h: number } | null = null;
    let newsAt = 0;
    let newsAfter = 0;
    /** A look over the chat: points held in turn (along a line, or from one message to another). */
    let gaze: { points: Array<{ x: number; y: number; ms: number }>; i: number; nextAt: number } | null = null;
    /** No zoomie before when; and until when its next walk is brisk (just after it wakes). */
    let zoomAfter = now + rand(30000, 90000);
    let perkyUntil = 0;
    /** Which way round it is coming for a half turn: toward `to`, turning this way (+1 or -1), through its back or not. */
    let via: { to: number; dir: number; back: boolean } | null = null;
    /** How far it has turned one way since it last stood still or turned the other way (radians), for the check. */
    let sweep = 0;
    /** Development only (`__ryeCompanion.walk`, below): which way round the next wide turn goes, instead of chance. */
    let forceVia: boolean | null = null;
    /** Counts, for checking it in a browser (development only, below). */
    const stats = {
      decisions: { standing: [0, 0], resting: [0, 0] },
      arrivals: [] as number[],
      begs: 0,
      acts: {} as Record<string, number>,
      chatLooks: 0,
      news: 0,
      zooms: 0,
      /** Half turns, by the side they came round; and the widest sweep one way (radians) and how many went past `MAX_SWEEP`. */
      turns: { back: 0, you: 0 },
      maxSweep: 0,
      overSweeps: 0,
      walks: { away: 0, toward: 0 },
      views: {} as Record<string, number>,
      /** Picked up, dropped (by how it came down) and landed. */
      carry: { pickups: 0, drops: {} as Record<string, number>, landings: 0 },
    };

    /** Off the ground: held or falling (carry.ts), else null. */
    let air: Air | null = null;
    /** Where the hand holding it is (window px), as the pointer last moved. */
    let hand = { x: 0, y: 0 };
    /** A press on it that hasn't become a grab yet, and the timer that arms a long press of a finger. */
    let press: (Press & { id: number }) | null = null;
    let armTimer = 0;
    /** The pointer holding it (a finger among several). */
    let heldBy = -1;
    /** The click that follows a mouse press on it is swallowed: nothing under it is clicked. */
    let swallowClick = false;
    /** Just landed under the hand that dropped it: it isn't petted until the hand has been off it. */
    let petBlocked = false;
    /** Since when the hand has rested on it, unpressed (petting waits `PET_DWELL_MS`: `petDwell`). */
    let petSince: number | null = null;
    /** Reduced motion: whether a hand has moved it, so a resize carries it instead of putting it back at the end. */
    let movedByHand = false;
    /** Where it looks while off the ground, held for a while. */
    let airLook = { yaw: 0, pitch: 0, until: 0 };
    /** The canvas's top left on the page (window px), as last placed: the hit test needs it. */
    let canvasLeft = 0;
    let canvasTop = 0;

    // Whole device pixels, so the picture's own pixels stay sharp.
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    /** Where the middle of its body is in its world when it stands (its yaw as now). */
    const coreStanding = (): Vec3 => transformPoint(rotateY(pose.yaw), animal.core);
    /** Where the middle of its body is on the page when it stands on the perch at window x `lx`. */
    const landingCore = (lx: number) => {
      const s = screenPoint(coreStanding());
      return { x: lx + s[0] - CSS_W / 2, y: perch.y - RAISE + s[1] - GROUND_Y };
    };
    /** A point of its world on the page, as the canvas is placed now. */
    const onPage = (p: Vec3) => {
      const s = screenPoint(p);
      return { x: canvasLeft + s[0], y: canvasTop + s[1] };
    };
    /** The hand, kept inside the area its perch is in: it is drawn wherever the pointer goes there. */
    const handIn = () => {
      const main = (perchEl?.closest(".main") ?? document.querySelector(".main"))?.getBoundingClientRect();
      if (!main) return hand;
      return { x: clamp(hand.x, main.left, main.right), y: clamp(hand.y, main.top, main.bottom) };
    };
    /** Development builds only (`__ryeCompanion.seek`): a fall held at this many seconds in, for screenshots. */
    let fallSeek: number | null = null;
    const fallTime = (f: { start: number }) => fallSeek ?? Math.max(0, (now - f.start) / 1000);
    /** Where its hold point (`pose.hold.at`) goes on the page: under the hand, or along the fall's path. */
    const airAnchor = (a: Air) => {
      if (a.kind === "held") {
        const h = handIn();
        return { x: h.x + a.slide.x, y: h.y + a.slide.y };
      }
      const f = a.plan.at(fallTime(a));
      const end = landingCore(a.landX);
      return { x: end.x + f.dx, y: end.y + f.dy };
    };
    const place = () => {
      let left = x - CSS_W / 2;
      let top = y - GROUND_Y - RAISE;
      if (air && pose.hold) {
        const a = airAnchor(air);
        const s = screenPoint(pose.hold.at);
        left = a.x - s[0];
        top = a.y - s[1];
        if (air.kind === "fall" && air.tramp) placeTramp(air.tramp, air.landX);
      }
      canvasLeft = snap(left);
      canvasTop = snap(top);
      canvas.style.transform = `translate3d(${canvasLeft}px, ${canvasTop}px, 0)`;
    };
    /**
     * Draws the trampoline for a frame of the fall and puts it under the landing place: standing `tramp` of the way,
     * its bed at `bedSurface` (carry.ts), the same offset the animal's feet are at while on it, counted from the line
     * it stands on (`perch.y - RAISE`), in whole drawn pixels.
     */
    const placeTramp = (tr: Trampoline, lx: number, f?: { tramp: number; bed: number }) => {
      if (f) {
        const lift = Math.round((BED_REST * f.tramp) / px);
        // The bed's middle on the row nearest the animal's feet (the frame rests at row -lift).
        const sag = Math.max(0, Math.round(bedSurface(f) / px) + lift);
        if (lift !== tr.lift || sag !== tr.sag) {
          const art = trampolineArt(lift, sag);
          tr.back.innerHTML = pixelSvg(art.back, TRAMP_COLORS, px);
          tr.front.innerHTML = pixelSvg(art.front, TRAMP_COLORS, px);
          tr.lift = lift;
          tr.sag = sag;
          tr.top = art.top;
        }
        const shown = String(Math.min(1, f.tramp * 4));
        tr.back.style.opacity = shown;
        tr.front.style.opacity = shown;
      }
      const t = `translate3d(${snap(lx - (TRAMP_W * px) / 2)}px, ${snap(perch.y - RAISE + tr.top * px)}px, 0)`;
      tr.back.style.transform = t;
      tr.front.style.transform = t;
    };

    const float = (className: string, html: string, left: number, top: number) => {
      const host = floatsRef.current;
      if (!host) return;
      const el = document.createElement("span");
      el.className = className;
      el.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
      el.innerHTML = html;
      host.appendChild(el);
      window.setTimeout(() => el.remove(), 1500);
    };
    const heart = pixelSvg(HEART, HEART_COLORS, px);
    const spawnHeart = (left: number, top: number) => float("companion-heart", heart, left - 3.5 * px, top);
    /** Where its head is on screen, near enough. */
    const headAt = () => ({ x: x + Math.cos(pose.yaw) * halfWidth * 0.6, y: y - height * (0.72 - 0.26 * pose.sit) });
    const say = (word: string, className = "companion-word") => {
      const head = headAt();
      float(className, `<span>${word}</span>`, head.x + Math.sign(Math.cos(pose.yaw)) * 10 - 8, head.y - 16);
    };
    const quack = () => {
      if (!animal.call) return;
      say(animal.call);
      callUntil = now + 320;
    };

    /**
     * The head turn and nod that look at a point on screen, taken as `depth` pixels nearer you than it is (negative:
     * into the screen, as the chat is). Its head only turns so far; `past` is how much further it would have to.
     */
    const aimAt = (px: number, py: number, depth: number) => {
      const head = headAt();
      const dx = px - head.x;
      const wanted = wrap(-Math.atan2(depth, dx) - pose.yaw);
      const reach = animal.headRange * 1.25;
      const yaw = clamp(wanted, -reach, reach);
      return { yaw, pitch: clamp(Math.atan2(head.y - py, Math.hypot(dx, depth)), -0.4, 0.5), past: Math.abs(wanted - yaw) };
    };
    /**
     * A head turn of `a` radians round toward you (negative: away from you, into the scene), whichever way it faces:
     * the same turn of the head is toward you facing right and away facing left.
     */
    const towardYou = (a: number) => (Math.cos(pose.yaw) >= 0 ? -a : a);
    /** Down (sitting up or settled) with its back to you. */
    const downAway = () => (pose.sit > 0.05 || pose.haunch > 0.05) && Math.sin(pose.yaw) > 0.2;

    /**
     * Where it turns to, as a yaw it can step to from where it is: always the short way round (the user: facing the
     * chat, it "would turn 270d instead of just turning 90d"), which shows its back whenever that is the short way.
     * Only a half turn (within `HALF_TURN_BAND` of 180°), where both ways are about as long, picks a side, once:
     * mostly through its back when its back is already turned or it is turning to face away, about a third of the time
     * otherwise (the user: "pets can turn around away from screen"). It keeps to that side until it gets there.
     */
    const turnWay = (canon: number) => {
      const d = wrap(canon - pose.yaw);
      if (via && Math.abs(wrap(via.to - canon)) > 0.3) via = null;
      if (!via && Math.abs(d) < Math.PI - HALF_TURN_BAND) return pose.yaw + d;
      if (!via) {
        const alt = d - Math.sign(d) * 2 * Math.PI;
        // The way whose middle faces further from you is the way through its back.
        const dIsBack = Math.sin(pose.yaw + d / 2) > Math.sin(pose.yaw + alt / 2);
        const back = forceVia ?? Math.random() < (Math.sin(pose.yaw) > 0.15 ? 0.8 : Math.sin(canon) > 0.15 ? 0.65 : 0.35);
        forceVia = null;
        via = { to: canon, dir: Math.sign(back === dIsBack ? d : alt) || 1, back };
        stats.turns[back ? "back" : "you"] += 1;
      }
      const along = Math.sign(d) === via.dir ? d : d - Math.sign(d) * 2 * Math.PI;
      // There (or, should it ever be, further than a half turn and a bit that way): the short way, and the side is done.
      if (Math.abs(d) < 0.05 || Math.abs(along) > MAX_SWEEP) {
        via = null;
        return pose.yaw + d;
      }
      return pose.yaw + along;
    };

    const removeTreat = (treat: TreatItem, eaten: boolean) => {
      treats = treats.filter((t) => t !== treat);
      if (spotted?.treat === treat) spotted = null;
      const el = treat.el;
      if (eaten) el.remove();
      else {
        el.classList.add("is-leaving");
        window.setTimeout(() => el.remove(), 320);
      }
    };

    /** A hand hovering just above it: too high to pet, near enough to beg from. */
    const handAbove = () => {
      if (!pointer || now - pointerAt > BEG_STALE) return false;
      const top = y - height;
      return Math.abs(pointer.x - x) < halfWidth * 1.3 && pointer.y <= top && pointer.y > top - BEG_ABOVE;
    };

    // It rests more than it walks (the user: "they can rest more than they need to walk"): walks are short and to
    // somewhere, rests are long, and nothing cuts a rest short but your hand. Left alone it spends about four fifths
    // of its time standing about, sitting, settled or asleep (measured; keep it over two thirds).
    /**
     * Sets off somewhere: more often than not to a treat, if any are out (the nearest, at its own pace: it doesn't
     * drop a rest for one, but one that has only just come up is worth a brisk trot when it does set off); now and
     * then, more in a lively spell, a zoomie (a dash a good way along and back); else mostly a short way, sometimes
     * further, mostly unhurried, sometimes brisk (more so in a lively spell, and just after it wakes).
     */
    const roam = (p: { left: number; right: number }) => {
      const lively = Math.max(0, mood);
      // About a third of its walks go three-quarters away from you, back partly turned, rather than always toward you;
      // more often when its back is turned already.
      const away = Math.random() < (Math.sin(pose.yaw) > 0.2 ? 0.55 : 0.3);
      stats.walks[away ? "away" : "toward"] += 1;
      if (treats.length && Math.random() < 0.6) {
        const nearest = [...treats].sort((a, b) => Math.abs(p.left + a.offset - x) - Math.abs(p.left + b.offset - x))[0];
        const fresh = now - nearest.born < 60000;
        mode = { kind: "walk", target: x, pace: fresh ? rand(1.3, 1.55) : rand(1, 1.3), treat: nearest, away };
        return;
      }
      const roomRight = p.right - x;
      const roomLeft = x - p.left;
      let dir = Math.random() < roomRight / Math.max(1, roomRight + roomLeft) ? 1 : -1;
      if ((dir > 0 ? roomRight : roomLeft) < 50) dir = -dir;
      if (now > zoomAfter && p.right - p.left > 300 && Math.random() < 0.05 + 0.12 * lively) {
        zoomAfter = now + ZOOM_GAP;
        perkyUntil = 0;
        dir = roomRight > roomLeft ? 1 : -1;
        mode = { kind: "walk", target: clamp(x + dir * rand(160, 260), p.left, p.right), pace: rand(ZOOM_PACE[0], ZOOM_PACE[1]), treat: null, zoom: Math.random() < 0.6 ? 1 : 0, away };
        stats.zooms += 1;
        return;
      }
      const far = Math.random() < 0.2;
      const brisk = now < perkyUntil || Math.random() < 0.12 + 0.18 * lively;
      const amble = !brisk && Math.random() < 0.45 + 0.25 * Math.max(0, -mood);
      perkyUntil = 0;
      mode = {
        kind: "walk",
        target: clamp(x + dir * (far ? rand(110, 220) : rand(30, 90)), p.left, p.right),
        pace: brisk ? rand(1.3, 1.55) : amble ? rand(0.68, 0.85) : rand(0.95, 1.1),
        treat: null,
        away,
      };
    };
    /**
     * Which way a rest faces: along the edge, toward you, away looking up at the chat, or with its back turned. Its
     * back is turned in four rests of ten (the user: it looked awkward always facing you).
     */
    const view = (): View => {
      const r = Math.random();
      const v: View = r < 0.22 ? "chat" : r < 0.4 ? "back" : r < 0.62 ? "you" : "side";
      stats.views[v] = (stats.views[v] ?? 0) + 1;
      return v;
    };
    /**
     * Sits up or settles down where it is for a good while, sometimes with its prop. Not down on the ground while a
     * hand hovers above it (the user: "shouldn't lay down if the cursor is too high for pets"): it sits up, if it
     * can, or stays on its feet.
     */
    const settle = () => {
      const above = handAbove();
      const up = above ? animal.sitChance > 0 : Math.random() < sitShare;
      const long = tempo().rest;
      if (above && !up) mode = { kind: "idle", until: now + rand(6000, 14000) * long, posture: "stand", prop: false, view: "you" };
      else mode = { kind: "idle", until: now + (up ? rand(13000, 30000) : rand(15000, 34000)) * long, posture: up ? "sit" : "loaf", prop: Math.random() < animal.propChance, view: view() };
    };
    /** Stops for a while: asleep, settled down, sitting up, or standing and looking about. */
    const rest = () => {
      const r = Math.random();
      const long = tempo().rest;
      if (r < animal.napChance && !handAbove()) {
        // A nap is long (the user: "sleeping could be longer"), with a yawn as it settles.
        // Now and then it curls up with its back to you.
        mode = { kind: "nap", until: now + rand(60000, 150000) * long, zAt: 0, stage: "drowsy", stageUntil: now + 2800, away: Math.random() < 0.3 };
        startAct("yawn");
      } else if (r < animal.napChance + animal.settleChance + animal.sitChance) settle();
      else mode = { kind: "idle", until: now + rand(6000, 14000) * long, posture: "stand", prop: false, view: view() };
    };
    const beg = (posture: "stand" | "sit") => {
      mode = { kind: "beg", posture, atYou: false, switchAt: now + rand(900, 1500), awayAt: null, until: now + rand(9000, 18000), rise: downAway() };
      stats.begs += 1;
      look.on = false;
      gaze = null;
    };
    /**
     * Where its middle (`x`) must stop for the middle of its drawn body, in the pose it will take there facing `dir`,
     * to be under a hand at `hand` (the user: "walk a little further so they're center mass when they sit down"):
     * its head is ahead of its middle standing, and sitting up tips its body back about its shoulders.
     */
    const underHand = (hand: number, dir: number, posture: Posture) => hand - dir * animal.centre[posture] * PX_PER_UNIT;
    /** Comes over to the pointer, which it then follows while it stays about; now and then it gives up on the way. */
    const follow = (target: number, pace: number) => {
      const gap = Math.abs(target - x);
      const bored = Math.random() < 0.3;
      const giveUpAt = bored ? now + (gap / (speed * pace * tempo().pace)) * rand(300, 700) : Infinity;
      const dir = Math.sign(target - x) || (faceRight ? 1 : -1);
      const sit = animal.sitChance > 0 && Math.random() < sitShare * 0.6;
      mode = { kind: "walk", target: underHand(target, dir, sit ? "sit" : "stand"), pace, treat: null, follow: { giveUpAt, gap, dir, sit } };
    };

    const startAct = (k: ActKind) => {
      const [a, b] = ACT_LENGTH[k];
      act = { kind: k, start: now, end: now + rand(a, b), side: Math.random() < 0.5 ? -1 : 1 };
      lastAct[k] = now;
      lastActKind = k;
      stats.acts[k] = (stats.acts[k] ?? 0) + 1;
    };
    /** One of its small acts, at random among those that fit how it is (none twice running, none too often). */
    const pickAct = (afoot: boolean, watching: boolean): ActKind | null => {
      const options = (Object.entries(animal.acts) as Array<[ActKind, number]>).filter(
        ([k]) =>
          k !== lastActKind &&
          now - (lastAct[k] ?? -1e9) > ACT_AGAIN * tempo().acts &&
          (!AFOOT_ACTS.has(k) || afoot) &&
          (!watching || k === "tilt"),
      );
      let r = Math.random() * options.reduce((s, [, w]) => s + w, 0);
      for (const [k, w] of options) {
        r -= w;
        if (r <= 0) return k;
      }
      return null;
    };

    /**
     * The messages on screen, read at most every 1.2 s: what it looks at when it looks around the chat. A last
     * message that is new or has grown since (a reply coming in) is news, and draws a look.
     */
    const readChat = () => {
      rowsAt = now;
      const list = document.querySelector<HTMLElement>(".message-list");
      if (!list) {
        rows = [];
        lastRow = null;
        return;
      }
      const lr = list.getBoundingClientRect();
      const els = list.querySelectorAll<HTMLElement>(".message-row");
      const out: ChatRow[] = [];
      for (let i = Math.max(0, els.length - 14); i < els.length; i++) {
        const body = els[i].querySelector<HTMLElement>(".md-body, .user-bubble") ?? els[i];
        const r = body.getBoundingClientRect();
        const top = Math.max(r.top, lr.top);
        const bottom = Math.min(r.bottom, lr.bottom, y - height - 20);
        if (bottom - top < 6 || r.width < 20) continue;
        out.push({ left: r.left, right: Math.min(r.right, r.left + 640), top, bottom });
      }
      rows = out;
      const last = els[els.length - 1];
      if (!last) {
        lastRow = null;
        return;
      }
      const h = last.getBoundingClientRect().height;
      if (lastRow && (last !== lastRow.el || h > lastRow.h + 12) && now > newsAfter) {
        newsAt = now;
        newsAfter = now + rand(9000, 16000);
        stats.news += 1;
      }
      lastRow = { el: last, h };
    };
    /** Plans a look over the chat: along a line of one message (the newest, for news), or from one message to another. */
    const planGaze = (news: boolean) => {
      if (!rows.length) return false;
      const points: Array<{ x: number; y: number; ms: number }> = [];
      if (news || Math.random() < 0.6) {
        const row = news ? rows[rows.length - 1] : rows[Math.floor(Math.random() * rows.length)];
        const ly = news ? row.bottom - 10 : rand(row.top + 8, Math.max(row.top + 9, row.bottom - 8));
        const n = 3 + Math.floor(Math.random() * 3);
        for (let i = 0; i < n; i++) points.push({ x: row.left + ((row.right - row.left) * (i + 0.5)) / n, y: ly, ms: rand(450, 800) });
      } else {
        for (let i = 0, n = 2 + Math.floor(Math.random() * 2); i < n; i++) {
          const row = rows[Math.floor(Math.random() * rows.length)];
          points.push({ x: rand(row.left, (row.left + row.right) / 2), y: (row.top + row.bottom) / 2, ms: rand(1000, 1900) });
        }
      }
      gaze = { points, i: 0, nextAt: now + points[0].ms };
      stats.chatLooks += 1;
      return true;
    };

    /**
     * Whether the point is on the page the animal stands on with nothing floating over it. Judged by what the browser
     * hits there (the companion's layer never takes the pointer, so that is whatever is under it): it must be inside
     * the area holding its perch (`.main`), and neither inside anything fixed in place within it nor inside a dialog,
     * menu, list box, tooltip or popover. That is what every floating thing in Rye is (the Quick chat card, the
     * floating Artifacts panel, dialogs, menus and hover cards are fixed or portalled out of `.main`; the composer's
     * own popovers carry a role), so a new panel is covered without being named here. A docked panel beside the chat
     * is simply somewhere the animal isn't.
     */
    const openAt = (px: number, py: number): boolean => {
      const hit = document.elementFromPoint(px, py);
      if (!hit) return false;
      const host = document.querySelector(".input-box")?.closest(".main") ?? document.querySelector(".main") ?? document.body;
      if (!host.contains(hit)) return false;
      if (hit.closest('[role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], [popover]')) return false;
      for (let el: Element | null = hit; el && el !== host; el = el.parentElement) {
        if (getComputedStyle(el).position === "fixed") return false;
      }
      return true;
    };
    /**
     * Brings `pointer` up to date with the last move (at most once a frame, and every 300 ms while the hand rests): the
     * pointer counts only if it is on open page and the animal isn't itself under something (then it neither watches,
     * comes over nor is petted, and the open hand goes). Only then is the stroke's speed taken and its hat brushed.
     */
    const resolvePointer = () => {
      if (!raw) return;
      const time = performance.now();
      if (!rawMoved && time - rawCheckedAt < 300) return;
      rawMoved = false;
      rawCheckedAt = time;
      // Far from it the pointer is never acted on, so it isn't checked.
      const near = Math.hypot(raw.x - x, raw.y - y) < WATCH_LEAVE + 100;
      if (near && (!openAt(raw.x, raw.y) || !openAt(x, y - height * 0.5))) {
        pointer = null;
        return;
      }
      if (pointer && raw.time > pointerAt) {
        stroke = Math.max(stroke, Math.min(600, (Math.hypot(raw.x - pointer.x, raw.y - pointer.y) / (raw.time - pointerAt)) * 1000));
        // Stroking it brushes its hat's top along with the hand.
        if (mode.kind === "pet") hatSpring.nudge(raw.x - pointer.x, raw.y - pointer.y);
      }
      pointer = { x: raw.x, y: raw.y };
      lastPointer = pointer;
      pointerAt = raw.time;
    };

    /** Puts each treat where it is on the perch now. */
    const placeTreats = () => {
      for (const treat of treats) {
        treat.el.style.transform = `translate3d(${snap(perch.left + treat.offset - treatSize.w / 2)}px, ${snap(perch.y - treatSize.h)}px, 0)`;
      }
    };
    /**
     * Reads the perch, every animation frame (not only the 30 drawn a second, which left it a frame behind a sliding
     * composer), and when it has moved or changed size carries everything on it along in the same frame: the animal
     * (by its share of the perch's length, without a step or a turn), where it is walking to, and its treats (by
     * their share of the reachable span, so they stay where it can reach them; with no room left they wither).
     * The sidebar sliding open or shut, a resize, a docked panel, and a composer that has only just appeared (at mount
     * the perch is often the window's foot) are all the same thing here; so is a change of perch altogether.
     */
    const track = () => {
      if (!perchEl?.isConnected || performance.now() - perchSought > PERCH_SEARCH_MS) {
        perchEl = perchBox();
        perchSought = performance.now();
      }
      const p = perchOn(perchEl);
      if (Math.abs(p.left - perch.left) > 0.01 || Math.abs(p.right - perch.right) > 0.01) {
        x = carry(x, perch, p);
        if (mode.kind === "walk") mode.target = carry(mode.target, perch, p);
        // Falling, where it will land goes with the perch (and the trampoline waiting there).
        if (air?.kind === "fall") air.landX = carry(air.landX, perch, p);
        for (const treat of [...treats]) {
          const offset = carryTreat(treat.offset, perch.right - perch.left, p.right - p.left, mouthPx);
          if (offset === null) removeTreat(treat, false);
          else treat.offset = offset;
        }
      }
      const moved = p.left !== perch.left || p.right !== perch.right || p.y !== perch.y;
      perch = p;
      y = p.y;
      if (moved) {
        place();
        placeTreats();
      }
    };
    /** A new treat out on the edge, inside the span it can reach (null: no room, or none clear of the others). */
    const spawnTreat = (): TreatItem | null => {
      const p = perch;
      const width = p.right - p.left;
      const here = clamp(x - p.left, 0, width);
      const offset = treatSpot(here, [here, ...treats.map((tr) => tr.offset)], width, mouthPx, Math.random);
      if (offset === null || !groundRef.current) return null;
      const el = document.createElement("span");
      el.className = "companion-treat";
      el.innerHTML = treatHtml(animal.treat, px);
      groundRef.current.appendChild(el);
      const treat = { offset, el, born: now };
      treats.push(treat);
      placeTreats();
      return treat;
    };

    const step = (dt: number) => {
      if (air) {
        stepAir(air, dt);
        return;
      }
      const p = perch;
      resolvePointer();
      // Turning either way round, its yaw would wander off by whole turns: the same facing, kept near zero.
      pose.yaw = wrap(pose.yaw);
      // Its mood drifts: every few minutes it heads for another, mostly near the middle, now and then a lively or a
      // lazy spell, and eases there over a minute or so.
      if (now > moodAt) {
        const r = Math.random();
        moodTo = r < 0.2 ? rand(0.5, 0.9) : r < 0.4 ? rand(-0.9, -0.5) : rand(-0.35, 0.3);
        moodAt = now + rand(MOOD_SPELL[0], MOOD_SPELL[1]);
      }
      mood = ease(mood, moodTo, 1 / MOOD_EASE, dt);
      const t = tempo();
      // The perch moving or changing size carries it along (`track`). Never left standing on thin air beyond the
      // composer's corner: a step that overshot an end comes back within a few pixels.
      x = clamp(x, p.left - 6, p.right + 6);
      stroke = ease(stroke, 0, 3, dt);
      const afootNow = pose.sit < 0.05 && pose.haunch < 0.05 && pose.walk < 0.05 && Math.abs(pose.turn) < 0.05;

      // Petting: the pointer over its body. It stays as it was found (sitting up, or settled); on its feet it
      // settles down.
      const under = pointer !== null && Math.abs(pointer.x - x) < halfWidth && pointer.y < y + 4 && pointer.y > y - height;
      // Just set down by the hand still over it: that isn't petting until the hand has been off it.
      if (!under) petBlocked = false;
      // And a hand only pets it once it has rested on it a moment (`PET_DWELL_MS`), with no press: reaching for it to
      // pick it up never has it lie down first (the user: "delay the time for petting to register").
      const dwell = petDwell(petSince, { under: under && !petBlocked, pressed: press !== null, now });
      petSince = dwell.since;
      const petted = dwell.petting;
      // An open hand while it is under the pointer (the user asked). The layer never takes the pointer, so the
      // cursor is set on the page for as long as the hand is on it.
      if (under !== grabbing) {
        grabbing = under;
        document.documentElement.classList.toggle("companion-petting", under);
      }
      if (petted && mode.kind !== "pet") {
        mode = { kind: "pet", posture: pose.haunch > 0.5 ? "sit" : "loaf", rise: downAway() };
        // It has waited for the hand already: the first heart comes at once; the duck's quack once it has begun to
        // settle into it.
        heartAt = now + 100;
        callAt = now + 600;
        act = null;
        gaze = null;
      }
      const above = handAbove();
      if (above) aboveSince ||= now;
      else {
        aboveSince = 0;
        begDecided = false;
      }
      if (!petted && mode.kind === "pet") {
        // A hand lifted off it but still over it: it begs for more, sitting up or on its feet, never lying down.
        if (above) beg(mode.posture === "sit" || (animal.sitChance > 0 && Math.random() < sitShare) ? "sit" : "stand");
        else mode = { kind: "idle", until: now + rand(2500, 5000), posture: mode.posture, prop: false, view: "you" };
      }
      // A window that shrank (or a composer that moved) leaves it off its perch: walk back on.
      if (mode.kind === "idle" && (x < p.left - 2 || x > p.right + 2)) mode = { kind: "walk", target: clamp(x, p.left, p.right), pace: 1, treat: null };
      // A hand hovering above it for a moment, too high to pet: it begs (the user: "look towards you and back at the
      // cursor optionally as a beg if the cursor is a little to high up to give pets"). Sitting or standing it
      // begins at once; settled down, it often gets up for it.
      if (mode.kind === "idle" && aboveSince && now - aboveSince > 350 && now > begAfter && (!act || !AFOOT_ACTS.has(act.kind))) {
        const down = mode.posture === "loaf";
        if (!down || (!begDecided && Math.random() < t.beg)) beg(mode.posture === "sit" ? "sit" : animal.sitChance > 0 && Math.random() < sitShare * 0.6 ? "sit" : "stand");
        begDecided = true;
      }

      // Things to eat come up out of the edge now and then, away from it and from each other, up to a few at a time
      // (the user: "could be more than one at a time but they dont eat immediately"). One coming up only catches
      // its eye, if it is awake; it gets to them in its own time, when it next sets off (`roam`). One left for five
      // minutes goes again.
      // A short walk from where it is (not the far end of the edge: going for one shouldn't be a trek), clear of the
      // others, and only where it can get its mouth over it (`treatSpan`: the user saw one come up off the chat).
      if (treats.length < TREATS && now > treatAt) {
        const treat = spawnTreat();
        // It looks over at it a moment later, for a moment.
        if (treat && (mode.kind === "idle" || mode.kind === "walk")) spotted = { treat, from: now + rand(900, 2200), until: now + rand(3500, 5500) };
        treatAt = now + rand(40000, 90000);
      }
      for (const treat of [...treats]) {
        const wanted = (mode.kind === "walk" || mode.kind === "eat") && mode.treat === treat;
        if (!wanted && now - treat.born > TREAT_LASTS) removeTreat(treat, false);
      }

      let yawTarget = pose.yaw;
      let posture: Posture = "stand";
      /** How much of its walk shows: 1 striding, less for the small steps it stops with, 0 standing. */
      let gait = 0;
      let travelling = false;
      let cadence = animal.cadence;
      if (mode.kind === "walk") {
        // Coming over to the pointer: it keeps heading for it while the pointer stays about, so that its middle ends
        // up right under the hand (the user: "so it stays center mass on the cursor"). It gives up, slowing to a stop
        // a step or two on, when the pointer goes, keeps moving away, or it has had enough.
        // A hand held still is still there: it used to count as gone 5 s after it last moved (WATCH_STALE), so a walk
        // over that took longer than that gave up a step or two on, well short of it. It goes when it leaves the page
        // or something covers it (`pointer` is then null).
        const f = mode.follow;
        if (f) {
          const gap = pointer ? Math.abs(pointer.x - x) : Infinity;
          if (!pointer || gap > WATCH_LEAVE || gap > f.gap + 160 || now > f.giveUpAt) {
            mode.follow = null;
            mode.target = x + Math.sign(Math.cos(pose.yaw)) * 12;
          } else mode.target = underHand(pointer.x, f.dir, f.sit ? "sit" : "stand");
        }
        let target = clamp(mode.target, p.left, p.right);
        const treat = mode.treat;
        if (treat) {
          // To where its mouth reaches the treat, from whichever side it is on.
          if (!treats.includes(treat)) mode = { kind: "idle", until: now + rand(2000, 4000), posture: "stand", prop: false, view: "side" };
          else target = treatTarget(p, p.left + treat.offset, x, mouthPx);
        }
        const left = target - x;
        // Its steps lag its speed, so it can carry a little past where it meant to stop. Turning back for a few pixels
        // was a walk in an arc, outward, and at the end of the perch it stepped against the edge, overshot again and
        // turned again (the user saw it "stuck trying to walk off" by the sidebar): a small overshoot is arriving.
        // Following a hand, that band is narrower, so it ends up under it, not beside it.
        const heading = Math.cos(pose.yaw) > 0;
        const band = mode.kind === "walk" && mode.follow ? 5 : 10;
        const overshot = pose.walk > 0.1 && Math.abs(left) < band && (left > 0) !== heading && !treat;
        if (Math.abs(left) > 1.5 && !overshot) faceRight = left > 0;
        // Three-quarters toward you, or (an `away` walk) three-quarters away, its back partly turned.
        yawTarget = turnWay(facing(faceRight, mode.kind === "walk" && mode.away ? -(animal.walkYaw + AWAY_WALK) : animal.walkYaw));
        if (mode.kind !== "walk") {
          // The treat went: it stays where it is.
        } else if (Math.abs(left) < 1.5 || overshot) {
          if (treat) {
            faceRight = p.left + treat.offset > x;
            mode = { kind: "eat", treat, biteAt: 0, bites: 0, away: !!mode.away };
          } else if (mode.follow) {
            // Arrived under the hand: a hand above it is begged from; one on it is petting (above); otherwise it
            // stands and looks up for a while, ready to be petted.
            const sit = mode.follow.sit;
            if (pointer) stats.arrivals.push(Math.round(Math.abs(underHand(pointer.x, mode.follow.dir, sit ? "sit" : "stand") - x)));
            // It takes the pose it aimed for (sitting up, when it decided to), so that pose is the one centred.
            if (handAbove()) beg(sit ? "sit" : "stand");
            else mode = { kind: "idle", until: now + rand(5000, 10000) * t.rest, posture: sit ? "sit" : "stand", prop: false, view: "you" };
          } else if (mode.zoom) {
            // A zoomie: round, and dash back a way.
            mode = { kind: "walk", target: clamp(x - Math.sign(left || 1) * rand(110, 200), p.left, p.right), pace: mode.pace * rand(0.9, 1), treat: null, zoom: mode.zoom - 1, away: !mode.away };
          } else rest();
        } else if (pose.sit < 0.05 && pose.haunch < 0.05) {
          // Up on its feet: it walks the way it faces, so turning round is a small arc (slowing, coming round,
          // setting off again), and its steps shorten as it arrives. A quicker pace is mostly quicker steps and a
          // little longer ones. Its strides shorten too while it is coming round, when its feet have the turn to
          // step as well.
          // At an end of its perch, facing out over it, it doesn't walk the arc (that would step it off the edge):
          // it turns where it stands.
          const atEdge = (x <= p.left + 1 && !heading) || (x >= p.right - 1 && heading);
          travelling = !atEdge;
          const round = Math.min(1, Math.abs(yawTarget - pose.yaw) / 1.2);
          const pace = mode.pace * t.pace;
          gait = atEdge ? 0 : Math.min(1.13, Math.pow(pace, 0.3)) * clamp(Math.abs(left) / 16, 0.3, 1) * (1 - 0.55 * round);
          cadence *= Math.pow(pace, 0.7);
        }
      } else if (mode.kind === "idle") {
        // Along the edge, toward you, (the user: "they can also turn away from the 'camera' and look up at the chat
        // messages") three-quarters away from you, head up, or further round, its back to you.
        const toward = { you: animal.frontYaw, chat: -animal.awayYaw, back: -(animal.awayYaw + BACK_REST), side: animal.walkYaw }[mode.view];
        yawTarget = turnWay(facing(faceRight, toward));
        posture = mode.posture;
        if (now > mode.until && !act) {
          // Done standing about, it often sits or settles down right there instead of walking on.
          if (mode.posture === "stand" && Math.random() < 0.4) settle();
          else roam(p);
        }
      } else if (mode.kind === "nap") {
        yawTarget = turnWay(facing(faceRight, (mode.away ? -1 : 1) * (animal.walkYaw + 0.15)));
        posture = "loaf";
        if (mode.stage === "drowsy" && now > mode.stageUntil) {
          mode.stage = "asleep";
          mode.zAt = now + 2600;
        } else if (mode.stage === "asleep") {
          if (pose.doze > 0.9 && now > mode.zAt) {
            say("z", "companion-word companion-z");
            mode.zAt = now + rand(2200, 3200);
          }
          if (now > mode.until) {
            mode.stage = "waking";
            mode.stageUntil = now + rand(2800, 4500);
          }
        } else if (mode.stage === "waking" && now > mode.stageUntil) {
          // Awake: it gets up and stretches before it does anything else, and sets off brisk.
          mode = { kind: "idle", until: now + rand(4000, 8000) * t.rest, posture: "stand", prop: false, view: "side" };
          queuedAct = "stretch";
          perkyUntil = now + 30000;
        }
      } else if (mode.kind === "eat") {
        yawTarget = turnWay(facing(faceRight, (mode.away ? -1 : 1) * animal.walkYaw * 0.6));
        const treat = mode.treat;
        if (!treats.includes(treat)) mode = { kind: "idle", until: now + rand(2000, 4000), posture: "stand", prop: false, view: "side" };
        else if (pose.eat > 0.9 && now > mode.biteAt) {
          // Three bites, each taking a third of it.
          mode.bites += 1;
          mode.biteAt = now + 560;
          callUntil = now + 170;
          if (mode.bites > 3) {
            removeTreat(treat, true);
            const head = headAt();
            spawnHeart(head.x, head.y - 26);
            // Fed, it rests where it is.
            rest();
          } else treat.el.dataset.bite = String(mode.bites);
        }
      } else if (mode.kind === "beg") {
        // Begging: facing you, sitting up or on its feet, looking up at the hand, then at you, and back. Found sitting
        // with its back to you, it gets up and steps round first.
        yawTarget = turnWay(facing(faceRight, animal.frontYaw));
        posture = mode.rise ? "stand" : mode.posture;
        if (above) mode.awayAt = null;
        else mode.awayAt ??= now;
        if ((mode.awayAt !== null && now - mode.awayAt > 900) || now > mode.until) {
          begAfter = now + rand(6000, 12000);
          rest();
        } else if (above && pointer && Math.abs(pointer.x - x) > halfWidth * 0.9 && mode.posture === "stand" && afootNow) {
          // The hand moved along: it shuffles over to stay under it.
          follow(pointer.x, 1);
        } else if (now > mode.switchAt) {
          mode.atYou = !mode.atYou;
          mode.switchAt = now + (mode.atYou ? rand(600, 1000) : rand(1100, 2000));
          if (!mode.atYou) {
            // Back to the hand, now and then with a hop (on its feet) or a quack.
            if (mode.posture === "stand" && afootNow && !act && Math.random() < 0.4) startAct("hop");
            else if (animal.call && Math.random() < 0.45) quack();
          }
        }
      } else {
        // Petted: if it is on its feet it steps round to face you, then settles. Already down it stays as it is, unless
        // its back is to you: then it gets up, steps round to face you, and goes down again.
        yawTarget = turnWay(facing(faceRight, animal.frontYaw));
        posture = mode.rise ? "stand" : mode.posture;
        // Hearts come up from under your hand, faster while you stroke it.
        if (now > heartAt && pointer) {
          spawnHeart(pointer.x + rand(-9, 9), pointer.y - 24 + rand(-3, 3));
          heartAt = now + (stroke > 50 ? 360 : 760);
        }
        if (animal.call && now > callAt) {
          quack();
          callAt = now + rand(2600, 4200);
        }
      }

      // Turning is stepping (the user: "they shouldn't just rotate, they need to step to turn"). It only ever turns on
      // its feet, and by so much per walk cycle (`pose.turn`), which is also how far its feet step round: a planted
      // foot stays where it is while the body comes round over it, so a bigger turn takes more steps. Sitting or
      // settled, it stays facing the way it is; and it finishes turning before it sits.
      const afoot = pose.sit < 0.05 && pose.haunch < 0.05;
      const toTurn = afoot ? yawTarget - pose.yaw : 0;
      const turning = Math.abs(toTurn) > 0.02;
      // As much as its feet can manage at first, easing off as it comes to face the way it wants.
      pose.turn = approach(pose.turn, turning ? clamp(toTurn * 3.5, -animal.turn, animal.turn) : 0, 6 * dt);
      // Stepping round is quicker, smaller steps than walking: half as quick again on the spot, and nearly that
      // while it is coming round in a walk.
      if (turning) cadence *= (travelling ? 1 + 0.4 * Math.min(1, Math.abs(toTurn) / 1.2) : 1.5) * (travelling ? 1 : Math.sqrt(t.pace));

      pose.walk = approach(pose.walk, gait, 3.5 * dt);
      if (pose.walk > 0 || pose.turn !== 0) {
        // Each step surges and eases instead of gliding at one speed; the ground covered and the turn made go with
        // the step, so planted feet stay where they are.
        const cycles = cadence * (1 + 0.22 * Math.sin(pose.phase * 2 + 0.8)) * dt;
        pose.phase += cycles * Math.PI * 2;
        if (travelling) x += stridePx * Math.min(1.15, pose.walk) * Math.cos(pose.yaw) * cycles;
        const turned = pose.turn * cycles;
        const before = pose.yaw;
        pose.yaw = turning && Math.abs(turned) < Math.abs(toTurn) && turned * toTurn > 0 ? pose.yaw + turned : afoot && Math.abs(toTurn) < 0.05 ? yawTarget : pose.yaw;
        // The check that no turn goes the long way: how far it has come round one way without stopping.
        const by = pose.yaw - before;
        sweep = by === 0 || Math.sign(by) !== Math.sign(sweep) ? by : sweep + by;
      } else sweep = 0;
      if (Math.abs(sweep) > stats.maxSweep) stats.maxSweep = Math.abs(sweep);
      if (Math.abs(sweep) > MAX_SWEEP) {
        stats.overSweeps += 1;
        sweep = 0;
      }
      pose.time = now / 1000;
      // It stops stepping before it sits or settles, and changes from one to the other by way of its feet. Under a
      // hand it settles into it slowly, easing down (the user: "slower like it settles into it a bit").
      const stepping = pose.walk > 0.3 || turning || Math.abs(pose.turn) > 0.05;
      const down = 2.2 * dt;
      // It starts down only once it faces the way it means to (getting up from one posture to turn and take another
      // included); once it is on its way down, or down, it stays.
      const faced = Math.abs(yawTarget - pose.yaw) <= 0.02;
      // Got up to face you (petted or begging from a rest with its back turned): round now, it can go down again.
      if ((mode.kind === "pet" || mode.kind === "beg") && mode.rise && faced && afoot) mode.rise = false;
      const sitTo = !stepping && posture === "loaf" && pose.haunch < 0.05 && (faced || pose.sit > 0.05) ? 1 : 0;
      const haunchTo = !stepping && posture === "sit" && pose.sit < 0.05 && (faced || pose.haunch > 0.05) ? 1 : 0;
      const easeDown = mode.kind === "pet";
      pose.sit = easeDown && sitTo === 1 ? easedApproach(pose.sit, 1, PET_SETTLE_S, dt) : approach(pose.sit, sitTo, down);
      pose.haunch = easeDown && haunchTo === 1 ? easedApproach(pose.haunch, 1, PET_SETTLE_S, dt) : approach(pose.haunch, haunchTo, down);
      const seated = Math.max(pose.sit, pose.haunch);
      // Petted, it eases into it over about a second (eyes closing, head leaning into the hand, then a slow nuzzle),
      // and out of it a little quicker when the hand leaves.
      pose.pet = easedApproach(pose.pet, mode.kind === "pet" ? 1 : 0, mode.kind === "pet" ? PET_EASE_IN_S : PET_EASE_OUT_S, dt);
      // A seasonal hat (no yuzu while it has one: one thing on its head at a time).
      pose.hat = forceHat !== undefined ? forceHat : hatRef.current;
      pose.prop = approach(pose.prop, mode.kind === "idle" && mode.prop && seated > 0.9 && !pose.hat ? 1 : 0, 7 * dt);
      // Asleep its head sinks; waking, it comes up slowly, not all the way at first.
      const dozeTo = mode.kind === "nap" && pose.sit > 0.9 ? (mode.stage === "asleep" ? 1 : mode.stage === "waking" ? 0.3 : 0) : 0;
      pose.doze = approach(pose.doze, dozeTo, (mode.kind === "nap" ? (mode.stage === "waking" ? 0.3 : 1.1) : 1.5) * dt);
      pose.eat = approach(pose.eat, mode.kind === "eat" && Math.abs(yawTarget - pose.yaw) < 0.15 ? 1 : 0, 3.5 * dt);

      // Small acts (the user: "more dynamisism"): now and then, while it rests, a yawn, a stretch, a head tilt, a
      // shake or a hop (the duck preens and flaps), at random, never the same twice running nor any too often. Acts
      // done on its feet wait until it stands still; anything but resting puts an end to one.
      const busy = mode.kind === "walk" || mode.kind === "eat" || mode.kind === "pet";
      if (act && (now > act.end || (busy && act.kind !== "yawn") || (AFOOT_ACTS.has(act.kind) && !afoot))) act = null;
      if (!act && queuedAct && mode.kind === "idle") {
        if (!AFOOT_ACTS.has(queuedAct) || (afootNow && faced)) {
          if (animal.acts[queuedAct]) startAct(queuedAct);
          queuedAct = null;
        }
      }
      if (!act && mode.kind === "idle" && now > actAt) {
        const pick = pickAct(afootNow && faced && posture === "stand", look.on);
        if (pick) startAct(pick);
        actAt = now + (pick ? rand(9000, 22000) : 3000) * t.acts;
      }
      {
        const a = act;
        const k = a ? clamp((now - a.start) / (a.end - a.start), 0, 1) : 0;
        const env = a ? smooth(0, 0.2, k) * (1 - smooth(0.75, 1, k)) : 0;
        const of = (kind: ActKind) => (a && a.kind === kind ? env : 0);
        pose.yawn = approach(pose.yawn, of("yawn"), 4 * dt);
        pose.stretch = approach(pose.stretch, of("stretch"), 3 * dt);
        pose.preen = approach(pose.preen, of("preen"), 3 * dt);
        pose.flap = approach(pose.flap, of("flap"), 6 * dt);
        // Petted, its head tips against the hand's side and rubs there slowly (the nuzzle): +tilt tips its head's
        // top toward its +z side, which is the screen's left while it faces you.
        const nuzzleTilt =
          mode.kind === "pet" && pointer
            ? Math.sign(Math.sin(pose.yaw) || -1) * nuzzleAt(now / 1000, petReaction(pose.pet).nuzzle, clamp((pointer.x - x) / halfWidth, -1, 1)).tilt
            : 0;
        pose.tilt = approach(pose.tilt, a && a.kind === "tilt" ? env * 0.46 * a.side : nuzzleTilt, 2 * dt);
        // A shake: a few quick swings either way, dying away.
        pose.shake = a && a.kind === "shake" ? Math.sin(k * Math.PI * 2 * 4.5) * 0.17 * (1 - k * 0.5) * smooth(0, 0.1, k) : 0;
        // A hop: up and down again, about three drawn pixels.
        pose.hop = a && a.kind === "hop" ? Math.sin(Math.PI * k) * 0.085 : 0;
      }

      // Where it looks. Petted: its head leans to your hand and up into it, nodding. Eating: down, nibbling. Begging:
      // up at the hand and at you in turn. Otherwise, when the pointer moves nearby it watches it for a while
      // (turning round to it, if it is standing), then loses interest; a treat that has just come up: over at it,
      // for a moment; turned to the chat, or now and then while it rests: along a message's line, or from one
      // message to another, and at a new reply as it comes in; and the rest of the time it glances about and holds
      // each look, walking as well as standing, so it is never just a side view going by.
      let aim = { yaw: 0, pitch: 0 };
      const free = mode.kind === "idle" || (mode.kind === "walk" && !mode.treat);
      const resting = mode.kind === "idle";
      if (resting && now - rowsAt > 1200) readChat();
      const dist = pointer ? Math.hypot(pointer.x - x, pointer.y - (y - height / 2)) : Infinity;
      if (!look.on) {
        if (free && pointer && now - pointerAt < WATCH_RECENT && dist < WATCH_WITHIN && now > look.boredUntil) {
          look = { on: true, since: now, holdUntil: now + LOOK_HOLD, span: rand(3500, 8000), boredUntil: 0 };
          decided = false;
          gaze = null;
        }
      } else {
        const keep = pointer !== null && now - pointerAt < WATCH_STALE && dist < WATCH_LEAVE;
        const tired = now - look.since > look.span;
        if (!free || tired || (!keep && now > look.holdUntil)) {
          look.on = false;
          if (tired) look.boredUntil = now + rand(5000, 11000);
          // Its eyes come back to something near ahead, and the head eases there.
          glance = { yaw: rand(-0.2, 0.1), pitch: 0, until: now + rand(900, 1800) };
        }
      }
      if (gaze && (!resting || look.on)) gaze = null;
      // A reply coming in draws a look along its newest line, if it is resting and nothing else has its eye.
      if (newsAt && resting && !look.on && !spotted && !gaze) planGaze(true);
      newsAt = 0;
      if (spotted && (now > spotted.until || !free)) spotted = null;
      const reach = animal.headRange * 1.25;
      if (mode.kind === "pet" && pointer) {
        // Its head leans into the hand as it settles into being petted, then rubs slowly against it (the nuzzle).
        const head = headAt();
        const r = petReaction(pose.pet);
        const side = clamp((pointer.x - head.x) / halfWidth, -1, 1);
        const nz = nuzzleAt(now / 1000, r.nuzzle, side);
        aim = {
          yaw: side * 0.4 * r.lean + nz.yaw,
          pitch: (0.1 + clamp((head.y - pointer.y) / 40, -0.5, 1) * 0.16) * r.lean,
        };
      } else if (mode.kind === "eat") {
        aim = { yaw: 0, pitch: pose.eat > 0.5 ? -0.5 + Math.sin(now / 70) * 0.12 : -0.2 };
      } else if (mode.kind === "beg") {
        const target = pointer ?? lastPointer;
        // A nod while it begs, more of one when it sits up and can't hop.
        const bob = Math.sin(now / 170) * (mode.posture === "sit" ? 0.1 : 0.06);
        if (mode.atYou) aim = { yaw: clamp(wrap(-Math.PI / 2 - pose.yaw), -reach, reach), pitch: 0.05 + bob };
        else {
          const at = aimAt(target.x, target.y, 40);
          aim = { yaw: at.yaw, pitch: Math.max(at.pitch, 0.3) + bob };
        }
      } else if (mode.kind === "walk" && mode.treat) {
        aim = { yaw: 0, pitch: -0.1 };
      } else if (free && look.on) {
        const target = pointer ?? lastPointer;
        // A hand that stays about for a moment (not one just passing by) may bring it over (the user asked: "walk over
        // to the cursor if its nearby/idle", then "doesn't always need to follow cursor"): sometimes when it is
        // standing about, now and then when it is resting, never when asleep (a nap isn't `free`) or busy with a
        // treat, and at most once in a while. Decided once each time it watches.
        if (!decided && now - look.since > 800 && !act && pointer) {
          decided = true;
          const dx = Math.abs(pointer.x - x);
          const standing = mode.kind === "idle" && mode.posture === "stand";
          const chance = mode.kind !== "idle" ? 0 : (standing ? FOLLOW_STANDING : FOLLOW_RESTING) * t.follow;
          if (mode.kind === "idle" && now > followAfter && dx > halfWidth * 0.8) {
            const go = Math.random() < chance;
            const tally = stats.decisions[standing ? "standing" : "resting"];
            tally[0] += 1;
            if (go) {
              tally[1] += 1;
              followAfter = now + rand(FOLLOW_GAP[0], FOLLOW_GAP[1]);
              // Brisk when it is a way off: it wants the attention.
              follow(pointer.x, dx > 140 ? rand(1.25, 1.5) : rand(1, 1.15));
            }
          }
        }
        // Whatever it was looking at, it is the pointer now.
        if (mode.kind === "idle" && (mode.view === "chat" || mode.view === "back")) mode.view = "side";
        const at = aimAt(target.x, target.y, 90);
        aim = at;
        // Standing, it turns round (stepping) to something its head can't reach, rather than holding its head at
        // the end of its turn.
        if (mode.kind === "idle" && mode.posture === "stand" && at.past > 0.15 && Math.abs(target.x - x) > 24) faceRight = target.x > x;
      } else if (free && spotted && now > spotted.from) {
        aim = aimAt(p.left + spotted.treat.offset, y - treatSize.h / 2, 30);
      } else if (mode.kind === "idle" && (gaze || (mode.view === "chat" && now > glance.until && planGaze(false)))) {
        const g = gaze!;
        const point = g.points[g.i];
        aim = aimAt(point.x, point.y, -30);
        if (now > g.nextAt) {
          g.i += 1;
          if (g.i >= g.points.length) {
            gaze = null;
            glance = { yaw: aim.yaw * 0.5, pitch: mode.view === "chat" ? 0.3 : 0.05, until: now + rand(1200, 2600) };
          } else g.nextAt = now + g.points[g.i].ms;
        }
      } else if (mode.kind === "idle" && mode.view === "chat") {
        aim = now < glance.until ? glance : { yaw: Math.sin(now / 1900) * 0.22, pitch: 0.34 + Math.sin(now / 2700) * 0.07 };
      } else if (free) {
        if (now > glance.until) {
          const r = Math.random();
          const range = animal.headRange;
          if (mode.kind === "walk") {
            // Walking: ahead, round toward you for a few steps, or off away from you at something in the scene.
            glance = { yaw: r < 0.4 ? 0 : r < 0.72 ? towardYou(rand(0.2, range)) : towardYou(-rand(0.2, range * 0.85)), pitch: rand(-0.04, 0.1), until: now + rand(900, 2600) };
          } else if (r < 0.2 && planGaze(false)) {
            // Now and then, a look over the chat.
          } else {
            // Ahead, a look round at you, or a look away (more of those with its back turned, now and then up).
            const back = mode.kind === "idle" && mode.view === "back";
            const yaw =
              mode.kind === "idle" && mode.view === "you"
                ? towardYou(0.3 + rand(-0.12, 0.12))
                : r < 0.3
                  ? 0
                  : r < (back ? 0.48 : 0.6)
                    ? towardYou(rand(0.2, range))
                    : towardYou(-rand(0.15, range));
            glance = {
              yaw,
              pitch: r > 0.82 ? -0.22 : r > 0.7 || (back && r < 0.2) ? 0.12 : 0,
              until: now + rand(900, 3200),
            };
          }
        }
        aim = glance;
      }
      // The head is a spring: it eases out of one look and into the next (quicker eating or begging; under a hand it
      // leans in at its own pace, `petReaction`, so the nuzzle's slow rub comes through).
      const quick = mode.kind === "eat" || mode.kind === "beg" ? 2 : 1;
      const w = animal.headSpeed * t.head * quick;
      [pose.headYaw, headYawVel] = spring(pose.headYaw, headYawVel, aim.yaw, w, HEAD_MAX * t.head * quick, dt);
      [pose.headPitch, headPitchVel] = spring(pose.headPitch, headPitchVel, aim.pitch, w, HEAD_MAX * t.head * quick, dt);

      // Blinks and twitches; eyes shut while petted or asleep, half open as it wakes and drooping as it dozes off.
      if (now > blinkAt) blinkAt = now + rand(2500, 6000);
      const blinking = blinkAt - now < 130;
      const waking = mode.kind === "nap" && mode.stage === "waking";
      const drowsy = mode.kind === "nap" && mode.stage === "drowsy";
      // Petted, they close slowly as it settles into it, and open again as slowly when the hand goes.
      pose.eyes = ((pose.doze > 0.3 && !waking) || blinking ? 0 : waking ? 0.55 : drowsy ? 0.7 : 1) * petReaction(pose.pet).eyes;
      if (now > twitchAt && mode.kind !== "nap") {
        twitchUntil = now + animal.twitchFor * 1000;
        twitchAt = now + (mode.kind === "pet" ? (stroke > 50 ? rand(0.5, 1) : rand(1.4, 2.6)) : rand(animal.twitchEvery[0], animal.twitchEvery[1]) * t.acts) * 1000;
      }
      if (mode.kind === "pet" && stroke > 50) twitchAt = Math.min(twitchAt, now + 900);
      pose.twitch = now < twitchUntil ? 1 : 0;
      pose.call = approach(pose.call, now < callUntil ? 1 : 0, 12 * dt);
    };

    /**
     * The hat's soft top (hatSway.ts), worked out after each frame from where the model put the hat's foot (so the next
     * frame draws it): it swings behind the head, leans a little to a petting hand's side and sags while it sleeps.
     * Never under reduced motion, where the hat stays as built.
     */
    const swayHat = (dt: number) => {
      if (!pose.hatBase || still) {
        if (pose.hatSway) hatSpring.reset();
        pose.hatSway = null;
        return;
      }
      const lean = mode.kind === "pet" && pointer ? clamp((pointer.x - x) / (halfWidth * 0.5), -1, 1) * pose.pet : 0;
      // Carried, the hat follows where the hand takes it.
      const along = air ? airAnchor(air).x : x;
      pose.hatSway = hatSpring.update(pose.hatBase, along / PX_PER_UNIT, dt, lean, pose.doze);
    };

    // ---------------------------------------------------------------------------------------------------------------
    // Picked up, carried and let go (carry.ts; the user: "the pet should be able to be picked up because it gets in
    // the way and maybe if dropped from too high will either flap down or parachute or bounce on trampoline").
    // ---------------------------------------------------------------------------------------------------------------

    const setHtmlClass = (name: string, on: boolean) => document.documentElement.classList.toggle(name, on);

    // While it is held nothing under the hand reacts (the user: "Dragging the pet shouldn't register on the UI behind
    // like on board"): a clear cover over the whole window takes the pointer, so nothing below is hovered, shows a
    // tooltip or a board's handles, or starts a selection, and the companion's layer comes up above every panel and
    // menu meanwhile (the cover under the animal's picture). It goes when the animal is let go (release, Escape, the
    // window losing focus, a cancelled pointer), a moment later, so the release's own click lands on it too. The press
    // and the hold's events are also stopped before the page's own handlers see them (`stopFromPage`, below).
    const blocker = document.createElement("div");
    blocker.className = "companion-blocker";
    blocker.hidden = true;
    layer.prepend(blocker);
    let blockerOff = 0;
    const showBlocker = (on: boolean) => {
      window.clearTimeout(blockerOff);
      const apply = () => {
        blocker.hidden = !on;
        layer.classList.toggle("is-carrying", on);
      };
      if (on) apply();
      else blockerOff = window.setTimeout(apply, 0);
    };
    const drawNow = () => {
      place();
      renderer.draw(animal, pose);
    };

    /**
     * Whether a press at (px, py) is on the animal: on open page (never through a panel, dialog or menu, as for
     * petting: `openAt`), inside a tight box round its body (or its canvas, off the ground), and on a drawn pixel of
     * its picture, or within one of it.
     */
    const hitsAnimal = (px: number, py: number): boolean => {
      const box = air
        ? { left: canvasLeft, right: canvasLeft + CSS_W, top: canvasTop, bottom: canvasTop + canvas.offsetHeight }
        : bodyBox(x, y, halfWidth * 1.1, height * 1.15);
      if (!inBox(box, px, py)) return false;
      const middle = air && pose.hold ? onPage(pose.hold.at) : { x, y: y - height * 0.5 };
      if (!openAt(px, py) || !openAt(middle.x, middle.y)) return false;
      return renderer.hit(px - canvasLeft, py - canvasTop, 1);
    };

    /**
     * The trampoline, come up on the perch at `lx` for a very high drop: its back under the animal (with the treats),
     * its front over it (with the hearts).
     */
    const makeTramp = (lx: number): Trampoline | null => {
      if (!groundRef.current || !floatsRef.current) return null;
      const back = document.createElement("span");
      const front = document.createElement("span");
      back.className = front.className = "companion-tramp";
      groundRef.current.appendChild(back);
      floatsRef.current.prepend(front);
      const tr: Trampoline = { back, front, lift: -1, sag: -1, top: 0 };
      placeTramp(tr, lx, { tramp: 0, bed: 0 });
      return tr;
    };
    const dropTramp = (tr: Trampoline | null) => {
      tr?.back.remove();
      tr?.front.remove();
    };

    /**
     * Picks it up by the middle of its back with the hand at (hx, hy): it hangs from there, nearly level, the grip
     * easing over to the hand, the end the hand was nearer a touch higher (`gripTilt`).
     */
    const pickUp = (hx: number, hy: number) => {
      if (air?.kind === "held") return;
      if (air?.kind === "fall") dropTramp(air.tramp);
      // Where its grip is now, so it doesn't jump: what lies between it and the hand eases away.
      const root = rootOf(pose);
      const grip = onPage(transformPoint(root, animal.grip));
      // How far along its body (model units, + toward its head) the hand took it, from how its length lies on screen.
      const ahead = onPage(transformPoint(root, [animal.grip[0] + 1, animal.grip[1], animal.grip[2]]));
      const fwd = { x: ahead.x - grip.x, y: ahead.y - grip.y };
      const len2 = fwd.x * fwd.x + fwd.y * fwd.y;
      const along = len2 > 100 ? ((hx - grip.x) * fwd.x + (hy - grip.y) * fwd.y) / len2 : 0;
      hand = { x: hx, y: hy };
      const h = handIn();
      faceRight = Math.cos(pose.yaw) >= 0;
      const was = pose.hold;
      pose.hold = { at: heldAt(animal), point: animal.grip, tilt: was?.tilt ?? 0, swing: was?.swing ?? 0, pivot: 0, twist: was?.twist ?? 0 };
      air = {
        kind: "held",
        slide: still ? { x: 0, y: 0 } : { x: grip.x - h.x, y: grip.y - h.y },
        grip: gripTilt(along, animal.halfWidth),
        swing: { ...swingAt(h.x), angle: pose.hold.swing, phi: pose.hold.swing },
        flapAt: now + rand(2500, 7000),
        flapUntil: 0,
      };
      // Whatever it was doing is over, and any treat it was going for forgotten.
      mode = { kind: "idle", until: now + rand(3000, 6000), posture: "stand", prop: false, view: "side" };
      act = null;
      queuedAct = null;
      spotted = null;
      gaze = null;
      look.on = false;
      via = null;
      airLook.until = 0;
      pose.walk = 0;
      pose.turn = 0;
      grabbing = false;
      petSince = null;
      setHtmlClass("companion-petting", false);
      setHtmlClass("companion-grabbing", true);
      canvas.classList.add("is-held");
      showBlocker(true);
      stats.carry.pickups += 1;
      if (still) {
        // Reduced motion: it hangs, still.
        pose.yaw = facing(faceRight, HELD_FACE);
        pose.hold.tilt = heldTilt(animal.holdTilt, air.grip, 0).tilt;
        pose.hold.swing = 0;
        pose.hold.twist = 0;
        pose.sit = 0;
        pose.haunch = 0;
        pose.dangle = 1;
        pose.paddle = 0;
        drawNow();
      } else if (animal.call && Math.random() < 0.5) {
        callUntil = now + 320;
      }
    };

    /**
     * Lets it go (`forced`: how, else by how high and how far to the side it is): from here the middle of its body
     * follows the fall's path to where it stands on the perch below, the nearest place it can stand.
     */
    const letGo = (forced?: DropKind) => {
      if (air?.kind !== "held" || !pose.hold) return;
      setHtmlClass("companion-grabbing", false);
      showBlocker(false);
      heldBy = -1;
      // Hold it by the middle of its body from now on (the same placement, by another point of it).
      const coreWorld = transformPoint(rootOf(pose), animal.core);
      const start = onPage(coreWorld);
      pose.hold = { ...pose.hold, at: coreWorld, point: animal.core, pivot: 0 };
      const stand = screenPoint(coreStanding());
      const over = start.x - (stand[0] - CSS_W / 2);
      const lx = landingX(over, perch);
      const end = landingCore(lx);
      const dx0 = start.x - end.x;
      const dy0 = start.y - end.y;
      const kindOfDrop =
        forced ?? dropKind({ height: -dy0, side: lx - over, windowHeight: window.innerHeight, glide: kind === "duck" ? "flap" : "parachute", trampoline: kind === "capybara" });
      const plan = fallPlan(kindOfDrop, dx0, dy0);
      stats.carry.drops[plan.kind] = (stats.carry.drops[plan.kind] ?? 0) + 1;
      air = { kind: "fall", plan, start: now, landX: lx, impacts: 0, tramp: plan.kind === "trampoline" && !still ? makeTramp(lx) : null };
      airLook.until = 0;
      // Reduced motion, or a hidden tab: it is simply there.
      if (still || document.hidden) land();
      else place();
    };

    /** Down on its perch: it stands where it landed, looks round, perhaps shakes itself, and carries on from there. */
    const land = () => {
      if (air?.kind !== "fall") return;
      x = air.landX;
      y = perch.y;
      dropTramp(air.tramp);
      air = null;
      pose.hold = null;
      pose.dangle = 0;
      pose.paddle = 0;
      pose.chute = 0;
      pose.hop = 0;
      pose.flap = 0;
      pose.bounce = null;
      fallSeek = null;
      canvas.classList.remove("is-held");
      faceRight = Math.cos(pose.yaw) >= 0;
      petBlocked = true;
      stats.carry.landings += 1;
      if (still) {
        // Reduced motion: settled again, facing you, where it was put.
        movedByHand = true;
        pose.sit = 1;
        pose.yaw = facing(faceRight, animal.frontYaw);
        mode = { kind: "idle", until: Infinity, posture: "loaf", prop: false, view: "you" };
        drawNow();
        return;
      }
      mode = { kind: "idle", until: now + rand(3500, 6500) * tempo().rest, posture: "stand", prop: false, view: "side" };
      queuedAct = Math.random() < 0.6 ? "shake" : null;
      glance = { yaw: 0, pitch: 0, until: 0 };
      actAt = now + rand(6000, 12000);
      drawNow();
    };

    /** Off the ground, one frame: held under the hand, or on its way down. */
    const stepAir = (a: Air, dt: number) => {
      const hold = pose.hold;
      if (!hold) {
        air = null;
        return;
      }
      pose.time = now / 1000;
      // Whatever it was doing on the ground eases away: nothing to sit, eat or sleep on up here.
      pose.walk = approach(pose.walk, 0, 6 * dt);
      pose.turn = 0;
      // Picked up mid-pet (anywhere in its ease into it) or lying down, it is up and alert within a few frames, from
      // wherever it was: never carried still settled or petted (`liftFromRest`).
      pose.sit = liftFromRest(pose.sit, dt);
      pose.haunch = liftFromRest(pose.haunch, dt);
      pose.eat = approach(pose.eat, 0, 5 * dt);
      pose.doze = approach(pose.doze, 0, 5 * dt);
      pose.pet = liftFromRest(pose.pet, dt);
      pose.prop = approach(pose.prop, 0, 6 * dt);
      pose.yawn = approach(pose.yawn, 0, 4 * dt);
      pose.stretch = approach(pose.stretch, 0, 4 * dt);
      pose.preen = approach(pose.preen, 0, 4 * dt);
      pose.tilt = approach(pose.tilt, 0, 2 * dt);
      pose.shake = 0;
      pose.hat = forceHat !== undefined ? forceHat : hatRef.current;
      let lookDown = 0.25;
      /** On the trampoline, up (+1) or down at the bed (-1), from the bounce's timeline; else null. */
      let bounceLook: number | null = null;
      pose.bounce = null;
      if (a.kind === "held") {
        const h = handIn();
        a.slide = { x: ease(a.slide.x, 0, 14, dt), y: ease(a.slide.y, 0, 14, dt) };
        // A gentle sway behind the hand's movements, settling when it rests; the body stays close to level (its own
        // slight sag, a touch from where it was taken, the sway, never more than a few degrees together).
        a.swing = stepSwing(a.swing, h.x, dt);
        const level = heldTilt(animal.holdTilt, a.grip, a.swing.angle);
        hold.swing = level.swing;
        hold.tilt = ease(hold.tilt, level.tilt, 8, dt);
        hold.twist = 0.05 * Math.sin(now / 1700) + 0.02 * a.swing.vel;
        hold.pivot = ease(hold.pivot, 0, 8, dt);
        const at = heldAt(animal);
        hold.at = [ease(hold.at[0], at[0], 8, dt), ease(hold.at[1], at[1], 8, dt), ease(hold.at[2], at[2], 8, dt)];
        // Nothing under its feet, so it just comes round to three-quarters toward you (no steps to take up here).
        pose.yaw = wrap(pose.yaw + wrap(facing(faceRight, HELD_FACE) - pose.yaw) * (1 - Math.exp(-5 * dt)));
        // Legs hanging loose, paddling slowly (the user: "not in a panicky way").
        pose.dangle = approach(pose.dangle ?? 0, 1, 5 * dt);
        pose.paddle = approach(pose.paddle ?? 0, 1, 1.5 * dt);
        pose.chute = approach(pose.chute ?? 0, 0, 3 * dt);
        pose.hop = 0;
        // Now and then the duck gives a small flap.
        if (animal.acts.flap && now > a.flapAt) {
          a.flapUntil = now + rand(500, 800);
          a.flapAt = now + rand(5000, 11000);
        }
        pose.flap = approach(pose.flap, now < a.flapUntil ? 0.6 : 0, 5 * dt);
      } else {
        const t = fallTime(a);
        if (t >= a.plan.duration) {
          land();
          return;
        }
        const f = a.plan.at(t);
        const k = a.plan.kind;
        const toGo = a.plan.touchdown - t;
        // It rights itself as it falls (and floats nose a touch up under the parachute); on the ground, all the way.
        const settleRate = f.landed ? 14 : k === "set" ? 5 : 7;
        hold.tilt = ease(hold.tilt, f.landed ? 0 : k === "parachute" ? 0.12 : k === "flap" ? -0.05 : 0, settleRate, dt);
        hold.twist = ease(hold.twist, 0, f.landed ? 14 : 5, dt);
        hold.swing = k === "parachute" && !f.landed ? ease(hold.swing, f.sway, 8, dt) : ease(hold.swing, 0, f.landed ? 14 : 6, dt);
        hold.pivot = ease(hold.pivot, k === "parachute" && f.chute > 0.05 && !f.landed ? CHUTE_PIVOT : 0, f.landed ? 14 : 6, dt);
        const target = coreStanding();
        if (k === "parachute" && !f.landed) target[1] -= CHUTE_ROOM;
        const r = f.landed ? 14 : 6;
        hold.at = [ease(hold.at[0], target[0], r, dt), ease(hold.at[1], target[1], r, dt), ease(hold.at[2], target[2], r, dt)];
        // Legs hang on the way down (paddling under a parachute) and reach for the ground just before it; on a
        // trampoline they come down to stand on the bed before it first lands there, and stay so through the bounces.
        const hang = k === "low" || k === "set" ? 0.6 : k === "trampoline" ? 0.7 : 1;
        const braced = toGo < 0.15 || f.landed || (k === "trampoline" && (f.impacts > 0 || f.dy > -BED_REST * f.tramp - 60));
        pose.dangle = approach(pose.dangle ?? 0, braced ? 0 : hang, (braced ? 9 : 4) * dt);
        pose.paddle = approach(pose.paddle ?? 0, k === "parachute" ? 0.7 : k === "flap" ? 0.4 : 0.2, 2 * dt);
        pose.chute = f.chute;
        pose.flap = f.flap;
        // A settle as it lands: the body dips a drawn pixel or so (not on the bed, which dips with it instead).
        pose.hop = f.contact ? 0 : -0.035 * f.squash;
        lookDown = k === "parachute" ? -0.1 : 0.45;
        // On the trampoline its body goes with the bounce (carry.ts `dipPose`, `hopPose`): legs folding as the bed
        // dips, a push and a stretch as it leaves, legs tucked and splayed in the air, a "^" on the biggest bounce.
        const b = f.bounce;
        pose.bounce = b
          ? {
              crouch: b.crouch / PX_PER_UNIT,
              squash: b.squash,
              reach: b.reach / PX_PER_UNIT,
              air: b.air,
              headDip: b.headDip,
              flop: b.flop,
              joy: b.joy,
            }
          : null;
        bounceLook = b ? b.look : null;
        if (f.impacts > a.impacts) {
          a.impacts = f.impacts;
          if (f.impacts <= 2) float("companion-word", "<span>boing</span>", a.landX + halfWidth * 0.8, perch.y - height - 8);
        }
        // The trampoline from the same frame of the same timeline: its bed is where the animal's feet are.
        if (a.tramp) placeTramp(a.tramp, a.landX, f);
      }
      // Its head keeps about level whatever its body does, and looks about: round at you now and then, down at
      // where it is going, or off at something.
      if (now > airLook.until) {
        const r = Math.random();
        const reach = animal.headRange * 1.25;
        const atYou = clamp(wrap(-Math.PI / 2 - pose.yaw), -reach, reach);
        airLook =
          r < 0.3
            ? { yaw: atYou, pitch: 0.05, until: now + rand(1200, 2400) }
            : r < 0.55
              ? { yaw: rand(-0.2, 0.2), pitch: -lookDown, until: now + rand(900, 2000) }
              : { yaw: rand(-animal.headRange, animal.headRange), pitch: rand(-0.1, 0.2), until: now + rand(900, 2200) };
      }
      // Bouncing, it looks up as it goes up (and about, wherever its look was), then down at the bed as it comes down.
      const w = animal.headSpeed * (bounceLook === null ? 1 : 1.4);
      const lookYaw = bounceLook === null ? airLook.yaw : airLook.yaw * clamp(0.5 + bounceLook, 0, 1);
      const lookPitch = bounceLook === null ? airLook.pitch : 0.34 * bounceLook;
      [pose.headYaw, headYawVel] = spring(pose.headYaw, headYawVel, lookYaw, w, HEAD_MAX, dt);
      [pose.headPitch, headPitchVel] = spring(pose.headPitch, headPitchVel, lookPitch - hold.tilt * 0.8, w, HEAD_MAX, dt);
      if (now > blinkAt) blinkAt = now + rand(2500, 6000);
      pose.eyes = (blinkAt - now < 130 ? 0 : 1) * petReaction(pose.pet).eyes;
      pose.twitch = 0;
      pose.call = approach(pose.call, now < callUntil ? 1 : 0, 12 * dt);
    };

    // The press: a mouse press on it that moves a few pixels picks it up; a finger must be held still a moment first,
    // so a tap or a scroll never does (`pressState`). A press on it is the animal's: nothing under it is clicked or
    // selected. A press that doesn't move does nothing more (petting is the hand over it, as before).
    // These listen on the window in its capture phase, the first place an event reaches, and a press on the animal
    // and everything while it is held stop there: the page's own handlers (a board's marquee, its cards' handles, a
    // drag) never see them.
    const stopFromPage = (e: Event) => e.stopImmediatePropagation();
    const onDown = (e: PointerEvent) => {
      swallowClick = false;
      if (air?.kind === "held") {
        stopFromPage(e);
        e.preventDefault();
        return;
      }
      if (press) {
        if (e.pointerId === press.id) stopFromPage(e);
        return;
      }
      const touch = e.pointerType === "touch";
      if (!touch && e.button !== 0) return;
      if (!hitsAnimal(e.clientX, e.clientY)) return;
      stopFromPage(e);
      press = { pointer: touch ? "touch" : "mouse", x: e.clientX, y: e.clientY, at: performance.now(), armed: null, id: e.pointerId };
      if (!touch) {
        e.preventDefault();
        swallowClick = true;
        return;
      }
      // A finger held still a moment arms it: the next move picks it up (and the page doesn't scroll).
      window.clearTimeout(armTimer);
      armTimer = window.setTimeout(() => {
        if (!press || press.pointer !== "touch") return;
        if (pressState(press, performance.now(), press.x, press.y) === "armed") {
          press.armed = { x: press.x, y: press.y };
          setHtmlClass("companion-arming", true);
        }
      }, TOUCH_HOLD_MS + 10);
    };
    const endPress = () => {
      press = null;
      window.clearTimeout(armTimer);
      setHtmlClass("companion-arming", false);
    };
    const onMove = (e: PointerEvent) => {
      if (air?.kind === "held") {
        stopFromPage(e);
        if (e.pointerType === "touch" && e.pointerId !== heldBy) return;
        hand = { x: e.clientX, y: e.clientY };
        if (still) place();
        return;
      }
      if (!press || e.pointerId !== press.id) return;
      // A finger on it, held still to pick it up: the page under it isn't dragged meanwhile.
      if (press.pointer === "touch") stopFromPage(e);
      const state = pressState(press, performance.now(), e.clientX, e.clientY);
      if (state === "cancel") endPress();
      else if (state === "armed" && !press.armed) press.armed = { x: e.clientX, y: e.clientY };
      else if (state === "grab") {
        heldBy = press.id;
        endPress();
        pickUp(e.clientX, e.clientY);
        window.getSelection()?.removeAllRanges();
      }
    };
    const onUp = (e: PointerEvent) => {
      // The click that follows comes at once; should none come (released somewhere else), nothing later is swallowed.
      if (swallowClick) window.setTimeout(() => (swallowClick = false), 60);
      if (air?.kind === "held") {
        stopFromPage(e);
        if (e.pointerType === "touch" && e.pointerId !== heldBy) return;
        hand = { x: e.clientX, y: e.clientY };
        letGo();
        return;
      }
      if (press && e.pointerId === press.id) {
        stopFromPage(e);
        endPress();
      }
    };
    const onCancel = (e: PointerEvent) => {
      if (air?.kind === "held") stopFromPage(e);
      if (air?.kind === "held" && (e.pointerType !== "touch" || e.pointerId === heldBy)) letGo();
      if (press && e.pointerId === press.id) endPress();
    };
    // The compatibility mouse events and the click of a press on it: never the page's.
    const onMouseButton = (e: MouseEvent) => {
      if ((swallowClick && e.button === 0) || air?.kind === "held") {
        e.preventDefault();
        stopFromPage(e);
      }
    };
    const onClick = (e: MouseEvent) => {
      if (!swallowClick && air?.kind !== "held") return;
      swallowClick = false;
      e.preventDefault();
      stopFromPage(e);
    };
    // Everything else the hand does while it holds the animal (or presses on it with the mouse) is the animal's: the
    // page is neither hovered nor dragged over, and no drag starts.
    const onHeldOther = (e: Event) => {
      if (air?.kind !== "held" && !(press?.pointer === "mouse" && e.type !== "mousemove")) return;
      if (e.type === "dragstart" || e.type === "dblclick") e.preventDefault();
      stopFromPage(e);
    };
    // A finger that has armed or picked it up doesn't scroll the page or open the long-press menu.
    const onTouchMove = (e: TouchEvent) => {
      if ((press?.pointer === "touch" && press.armed) || (air?.kind === "held" && heldBy >= 0)) {
        e.preventDefault();
        stopFromPage(e);
      }
    };
    const onContextMenu = (e: Event) => {
      if (press?.armed || air?.kind === "held") {
        e.preventDefault();
        stopFromPage(e);
      }
    };
    // A mouse press on it starts no text selection under it.
    const onSelectStart = (e: Event) => {
      if (press?.pointer === "mouse" || press?.armed || air?.kind === "held") e.preventDefault();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && air?.kind === "held") {
        // Set down gently, right below.
        e.preventDefault();
        e.stopPropagation();
        letGo("set");
      }
    };
    const onBlur = () => {
      endPress();
      if (air?.kind === "held") letGo();
    };
    const pressListeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions]> = [
      [window, "pointerdown", onDown as EventListener, { capture: true }],
      [window, "pointermove", onMove as EventListener, { capture: true, passive: true }],
      [window, "pointerup", onUp as EventListener, { capture: true }],
      [window, "pointercancel", onCancel as EventListener, { capture: true }],
      [window, "mousedown", onMouseButton as EventListener, { capture: true }],
      [window, "mouseup", onMouseButton as EventListener, { capture: true }],
      [window, "click", onClick as EventListener, { capture: true }],
      [window, "auxclick", onClick as EventListener, { capture: true }],
      [window, "touchmove", onTouchMove as EventListener, { capture: true, passive: false }],
      [window, "contextmenu", onContextMenu, { capture: true }],
      [window, "selectstart", onSelectStart, { capture: true }],
      [window, "keydown", onKey as EventListener, { capture: true }],
      [window, "blur", onBlur, {}],
      ...["mousemove", "pointerover", "pointerout", "pointerenter", "pointerleave", "mouseover", "mouseout", "mouseenter", "mouseleave", "dblclick", "dragstart", "touchstart", "touchend"].map(
        (type): [EventTarget, string, EventListener, AddEventListenerOptions] => [window, type, onHeldOther, { capture: true }],
      ),
    ];
    for (const [target, type, fn, opts] of pressListeners) target.addEventListener(type, fn, opts);

    let raf = 0;
    let last = now;
    const frame = (time: number) => {
      raf = requestAnimationFrame(frame);
      // The perch every frame, so it rides a sliding composer with no lag; the animal itself is drawn 30 times a second.
      track();
      // Held, the canvas follows the hand every frame too, so it never trails the pointer.
      if (air?.kind === "held") {
        now = time;
        place();
      }
      if (time - last < 1000 / FPS - 2) return;
      const dt = Math.min(0.1, (time - last) / 1000);
      last = time;
      now = time;
      step(dt);
      place();
      renderer.draw(animal, pose);
      swayHat(dt);
    };

    // The pointer counts only where it is over the page the animal stands on, and only while the animal itself isn't
    // under something (the user: "you can pet the pet behind the quick chat/artifacts"): moves are noted as they
    // come (`raw`) and checked at most once a drawn frame (`resolvePointer`, from `step`), and again every so often
    // while the pointer rests, since a panel can open under a still hand.
    const onPointer = (e: PointerEvent) => {
      if (e.pointerType === "touch") {
        raw = null;
        pointer = null;
        return;
      }
      raw = { x: e.clientX, y: e.clientY, time: performance.now() };
      rawMoved = true;
    };
    const onLeave = () => {
      raw = null;
      pointer = null;
    };
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      // Hidden mid-fall (or while held), it lands at once: no frames would carry it down.
      if (document.hidden) {
        endPress();
        if (air?.kind === "held") letGo();
        if (air?.kind === "fall") land();
      }
      if (!document.hidden && !still) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      }
    };
    const onResize = () => {
      if (!still) return;
      const p = findPerch();
      // Put somewhere by a hand, it stays there (carried along with the perch); else at the right end.
      x = movedByHand ? carry(x, perch, p) : p.right - 20;
      perch = p;
      y = p.y;
      pose.hat = hatRef.current;
      place();
      renderer.draw(animal, pose);
    };
    // For checking it in a browser: what it is doing, counts of its choices, and a way to put it in a rest or a walk
    // (for screenshots of a given view). Development builds only.
    const debug = window as unknown as { __ryeCompanion?: unknown };
    if (import.meta.env.DEV) {
      debug.__ryeCompanion = {
        stats,
        rest: (view: View, posture: Posture, right = true, ms = 120000) => {
          faceRight = right;
          act = null;
          mode = { kind: "idle", until: now + ms, posture, prop: false, view };
        },
        act: (k: ActKind) => startAct(k),
        /** Comes over to the pointer now (as it does by chance when a hand stays about), never giving up on the way. */
        follow: (sit?: boolean) => {
          if (!pointer) return false;
          act = null;
          follow(pointer.x, 1);
          if (mode.kind === "walk" && mode.follow) {
            mode.follow.giveUpAt = Infinity;
            if (sit !== undefined) mode.follow.sit = sit && animal.sitChance > 0;
          }
          return true;
        },
        /** A hat whatever the season ("santa", "witch", "party"), null for none, or undefined to follow the season again. */
        hat: (h: HatKind | null | undefined) => {
          forceHat = h;
        },
        walk: (dx: number, away = false, back: boolean | null = null) => {
          forceVia = back;
          via = null;
          act = null;
          mode = { kind: "walk", target: x + dx, pace: 1, treat: null, away };
        },
        state: () => ({
          mode: air ? air.kind : mode.kind,
          drop: air?.kind === "fall" ? air.plan.kind : null,
          posture: mode.kind === "idle" || mode.kind === "pet" || mode.kind === "beg" ? mode.posture : null,
          stage: mode.kind === "nap" ? mode.stage : null,
          follow: mode.kind === "walk" && !!mode.follow,
          x,
          y,
          sit: pose.sit,
          haunch: pose.haunch,
          walk: pose.walk,
          act: act?.kind ?? null,
          look: look.on,
          gaze: !!gaze,
          headYaw: pose.headYaw,
          yaw: pose.yaw,
          turn: pose.turn,
          view: mode.kind === "idle" ? mode.view : null,
          hat: pose.hat ?? null,
          sway: pose.hatSway ? { ...pose.hatSway } : null,
          // How far the sway moves the hat's top on screen, in drawn pixels (right, up), from where it sits as built.
          top: pose.hatBase && pose.hatSway && pose.hatTop ? topOffset(pose.hatTop) : null,
          away: mode.kind === "walk" || mode.kind === "eat" || mode.kind === "nap" ? !!mode.away : null,
          mood,
          pace: mode.kind === "walk" ? mode.pace : null,
          perch: { ...perch },
          // Window x of each treat, and the span (window x) where one may be: every treat must be inside it.
          treats: treats.map((tr) => perch.left + tr.offset),
          treatSpan: (() => {
            const s = treatSpan(perch.right - perch.left, mouthPx);
            return s && { lo: perch.left + s.lo, hi: perch.left + s.hi };
          })(),
          target: mode.kind === "walk" ? mode.target : null,
        }),
        /** A treat now, wherever one may come up (true if one did), and no waiting for the next. */
        treat: () => {
          treatAt = 0;
          return treats.length < TREATS && spawnTreat() !== null;
        },
        /** Takes every treat away (for a run of `treat()` calls). */
        clearTreats: () => {
          for (const tr of [...treats]) removeTreat(tr, true);
        },
        /** Picks it up as a hand would, at (hx, hy), else right where its grip is. */
        pickUp: (hx?: number, hy?: number) => {
          const grip = onPage(transformPoint(rootOf(pose), animal.grip));
          pickUp(hx ?? grip.x, hy ?? grip.y);
          return air?.kind === "held";
        },
        /** Whether a press at (px, py) would be on it (and so pick it up once it moves). */
        hitAt: (px: number, py: number) => hitsAnimal(px, py),
        /** Moves the hand holding it to (hx, hy). */
        hold: (hx: number, hy: number) => {
          hand = { x: hx, y: hy };
          if (still) place();
        },
        /** Lets it go with the hand at (hx, hy) (else where the hand is), how it would come down from there, or as `kind`. */
        drop: (hx?: number, hy?: number, how?: DropKind) => {
          if (air?.kind !== "held") return null;
          if (hx !== undefined && hy !== undefined) hand = { x: hx, y: hy };
          letGo(how);
          const now = air as Air | null;
          return now?.kind === "fall" ? now.plan.kind : "landed";
        },
        /**
         * Holds a fall at `t` seconds in (null: lets it run on from there), so each moment of a bounce can be looked
         * at; the frame is drawn as it is then.
         */
        seek: (t: number | null) => {
          if (air?.kind === "fall" && t === null && fallSeek !== null) air.start = now - fallSeek * 1000;
          fallSeek = t;
        },
        /** Where it is off the ground: held or falling, how, how far into the fall, and its swing. */
        air: () =>
          air && {
            kind: air.kind,
            drop: air.kind === "fall" ? air.plan.kind : null,
            t: air.kind === "fall" ? fallTime(air) : null,
            duration: air.kind === "fall" ? air.plan.duration : null,
            landX: air.kind === "fall" ? air.landX : null,
            swing: pose.hold?.swing ?? 0,
            tilt: pose.hold?.tilt ?? 0,
            grip: air.kind === "held" ? air.grip : null,
            // The fall's frame now (the trampoline's bed and the animal's offset from one timeline), and the
            // trampoline's drawn rows.
            frame: air.kind === "fall" ? air.plan.at(fallTime(air)) : null,
            tramp: air.kind === "fall" && air.tramp ? { lift: air.tramp.lift, sag: air.tramp.sag, top: air.tramp.top } : null,
            blocker: !blocker.hidden,
            chute: pose.chute ?? 0,
            flap: pose.flap,
            dangle: pose.dangle ?? 0,
            anchor: airAnchor(air),
            canvas: { left: canvasLeft, top: canvasTop },
          },
      };
    }
    const tidy = () => {
      for (const [target, type, fn, opts] of pressListeners) target.removeEventListener(type, fn, opts);
      window.clearTimeout(armTimer);
      if (air?.kind === "fall") dropTramp(air.tramp);
      window.clearTimeout(blockerOff);
      blocker.remove();
      layer.classList.remove("is-carrying");
      document.documentElement.classList.remove("companion-petting", "companion-grabbing", "companion-arming");
      if (import.meta.env.DEV) delete debug.__ryeCompanion;
      renderer.dispose();
      canvas.remove();
      groundRef.current?.replaceChildren();
      floatsRef.current?.replaceChildren();
    };

    place();
    renderer.draw(animal, pose);
    if (still) {
      // Reduced motion: one still frame, moved only when the layout changes.
      // The content area changing size without the window (the sidebar shown or hidden) moves the composer too.
      window.addEventListener("resize", onResize);
      const settled = window.setTimeout(onResize, 400);
      const resized = new ResizeObserver(onResize);
      const main = document.querySelector(".main");
      if (main) resized.observe(main);
      return () => {
        window.clearTimeout(settled);
        resized.disconnect();
        window.removeEventListener("resize", onResize);
        tidy();
      };
    }
    raf = requestAnimationFrame(frame);
    window.addEventListener("pointermove", onPointer, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", onPointer);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("visibilitychange", onVisibility);
      tidy();
    };
  }, [kind]);

  return (
    <div ref={layerRef} className="companion-layer" aria-hidden="true">
      <div ref={groundRef} />
      <div ref={floatsRef} />
    </div>
  );
}
