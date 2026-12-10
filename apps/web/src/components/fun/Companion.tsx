import React, { useEffect, useRef } from "react";
import type { CompanionKind } from "../../utils/companionPrefs";
import { capybara } from "./capybaraModel";
import { duck } from "./duckModel";
import type { Animal, Pose, Treat } from "./toon";
import { createRenderer, CSS_W, GROUND_Y, pixelSize, PX_PER_UNIT } from "./toonRenderer";

/**
 * A small low-poly animal that lives on the top edge of the chat composer (or the foot of the window when there is
 * none), for morale: a capybara or a duck (Settings → Advanced → Companion). Toon-shaded and a little pixelated
 * (toonRenderer.ts); the two differ only in their models and a few numbers (capybaraModel.ts, duckModel.ts), and
 * everything here is shared.
 *
 * What it does: mostly rests (stands and looks about, sits up, settles down, naps), facing along the edge, toward you,
 * or away to look up at the chat; watches the pointer for a while when it moves nearby; and between rests walks a
 * short way, at an amble, a walk or a hurry, looking about as it goes, often to one of the sprouts or worms that come
 * up out of the edge, to eat it. Every turn is stepped. It never takes a click (pointer-events: none). Hovering over
 * it is petting: it settles, shuts its eyes, leans its head to your hand and floats hearts from it (the duck quacks).
 * Paused while the tab is hidden; still (settled, facing you) under reduced motion.
 */

const ANIMALS: Record<CompanionKind, Animal> = { capybara, duck };

const FPS = 30;
/**
 * How far above the line it walks on the ground under its middle is drawn, CSS pixels: seen from a little above, the
 * feet nearer you then reach just over the line and the far ones stop just short of it.
 */
const RAISE = 3;
/** How near the pointer has to be, and how recently moved, for it to take an interest (CSS pixels, ms). */
const WATCH_WITHIN = 280;
const WATCH_RECENT = 2500;
/** How many treats can be out at once, and how long one is left before it goes again (ms). */
const TREATS = 3;
const TREAT_LASTS = 300000;

/** Where it can walk: the top edge of the main composer, else the foot of the content area. */
function findPerch(): { y: number; left: number; right: number } {
  const boxes = [...document.querySelectorAll<HTMLElement>(".input-box")].filter((el) => !el.closest(".quick-chat") && el.getClientRects().length > 0);
  const box = boxes.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
  if (box) {
    const r = box.getBoundingClientRect();
    if (r.width > 160) return { y: r.top + 1, left: r.left + 44, right: r.right - 44 };
  }
  const main = document.querySelector<HTMLElement>(".main")?.getBoundingClientRect();
  const left = (main?.left ?? 0) + 60;
  return { y: window.innerHeight, left, right: Math.max(left + 40, window.innerWidth - 60) };
}

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const approach = (from: number, to: number, step: number) => (Math.abs(to - from) <= step ? to : from + Math.sign(to - from) * step);
/** Moves `from` toward `to`, quickly at first and gently at the end. */
const ease = (from: number, to: number, rate: number, dt: number) => from + (to - from) * (1 - Math.exp(-rate * dt));

/**
 * Facing, as a yaw: `toward` radians round from side-on toward the camera (or, negative, away from it), looking right
 * or left. Left and right are joined by way of the camera, so turning round shows its face, never its back.
 */
const facing = (right: boolean, toward: number) => (right ? -toward : -(Math.PI - toward));

/** A treat on the edge, by its distance along the perch. */
interface TreatItem {
  offset: number;
  el: HTMLElement;
  born: number;
}

/** How it rests: on its feet, sitting up on its haunches, or settled down on the ground. */
type Posture = "stand" | "sit" | "loaf";
/** Which way it faces while it rests: along the edge, toward you, or away, looking up at the chat. */
type View = "side" | "you" | "chat";

type Mode =
  /** Walking to `target` (or to `treat`, to eat it), `pace` times its usual speed. */
  | { kind: "walk"; target: number; pace: number; treat: TreatItem | null }
  | { kind: "idle"; until: number; posture: Posture; prop: boolean; view: View }
  | { kind: "nap"; until: number; zAt: number }
  | { kind: "eat"; treat: TreatItem; biteAt: number; bites: number }
  /** Petted, in the posture it was found in (on its feet, it settles down). */
  | { kind: "pet"; posture: Posture };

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

  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const animal = ANIMALS[kind];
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

    const perch = findPerch();
    // It starts on its perch, somewhere in the right half, already settled: it doesn't need to walk the moment the
    // page opens (the user's call). It gets up after a while like any rest.
    let x = still ? perch.right - 20 : clamp(perch.right - rand(20, (perch.right - perch.left) / 2), perch.left, perch.right);
    let y = perch.y;
    const startedAt = performance.now();
    let placedOn = { left: perch.left, right: perch.right };
    // It starts settled down or (an animal that can, the capybara) sitting up on its haunches, with the same odds as any
    // rest (the user: "capy can start sitting too, not just settled").
    const startUp = !still && Math.random() < animal.sitChance / Math.max(0.01, animal.sitChance + animal.settleChance);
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
    };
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
    /** Where it is looking when nothing has its attention: a glance, held for a while. */
    let glance = { yaw: 0, pitch: 0, until: 0 };
    /** Its interest in the pointer: it watches for a while, then has had enough for a while. */
    let watch = { since: 0, span: rand(2500, 6000), boredUntil: 0 };
    let pointer: { x: number; y: number } | null = null;
    let pointerAt = -1e9;
    /** How fast the pointer is moving, CSS pixels a second, smoothed: stroking. */
    let stroke = 0;
    /** The sprouts or worms out on the edge, and the one that has just come up and caught its eye. */
    let treats: TreatItem[] = [];
    let treatAt = now + rand(12000, 25000);
    let spotted: { treat: TreatItem; from: number; until: number } | null = null;

    // Whole device pixels, so the picture's own pixels stay sharp.
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    const place = () => {
      canvas.style.transform = `translate3d(${snap(x - CSS_W / 2)}px, ${snap(y - GROUND_Y - RAISE)}px, 0)`;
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

    /**
     * The head turn and nod that look at a point on screen, taken as `depth` pixels nearer you than it is. Its head
     * only turns so far; `past` is how much further it would have to.
     */
    const aimAt = (px: number, py: number, depth: number) => {
      const head = headAt();
      const dx = px - head.x;
      const wanted = -Math.atan2(depth, dx) - pose.yaw;
      const reach = animal.headRange * 1.25;
      const yaw = clamp(wanted, -reach, reach);
      return { yaw, pitch: clamp(Math.atan2(head.y - py, Math.hypot(dx, depth)), -0.4, 0.5), past: Math.abs(wanted - yaw) };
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

    // It rests more than it walks (the user: "they can rest more than they need to walk"): walks are short and to
    // somewhere, rests are long, and nothing cuts a rest short but your hand. Left alone it spends about three
    // quarters of its time standing about, sitting, settled or asleep (measured; keep it over two thirds).
    /**
     * Sets off somewhere: more often than not to a treat, if any are out (the nearest, at its own pace: they are in
     * no hurry, and a treat may wait a good while); else mostly a short way, sometimes further, at an amble, a walk
     * or a hurry.
     */
    const roam = (p: { left: number; right: number }) => {
      if (treats.length && Math.random() < 0.6) {
        const nearest = [...treats].sort((a, b) => Math.abs(p.left + a.offset - x) - Math.abs(p.left + b.offset - x))[0];
        mode = { kind: "walk", target: x, pace: rand(1, 1.3), treat: nearest };
        return;
      }
      const far = Math.random() < 0.2;
      const roomRight = p.right - x;
      const roomLeft = x - p.left;
      let dir = Math.random() < roomRight / Math.max(1, roomRight + roomLeft) ? 1 : -1;
      if ((dir > 0 ? roomRight : roomLeft) < 50) dir = -dir;
      const r = Math.random();
      mode = {
        kind: "walk",
        target: clamp(x + dir * (far ? rand(110, 220) : rand(30, 90)), p.left, p.right),
        pace: r < 0.4 ? rand(0.68, 0.85) : r < 0.85 ? rand(0.95, 1.1) : rand(1.3, 1.5),
        treat: null,
      };
    };
    /** Which way a rest faces: mostly along the edge, sometimes toward you, sometimes away to look up at the chat. */
    const view = (): View => {
      const r = Math.random();
      return r < 0.25 ? "chat" : r < 0.55 ? "you" : "side";
    };
    /** Sits up or settles down where it is for a good while, sometimes with its prop. */
    const settle = () => {
      const up = Math.random() < animal.sitChance / Math.max(0.01, animal.sitChance + animal.settleChance);
      mode = { kind: "idle", until: now + (up ? rand(13000, 30000) : rand(15000, 34000)), posture: up ? "sit" : "loaf", prop: Math.random() < animal.propChance, view: view() };
    };
    /** Stops for a while: asleep, settled down, sitting up, or standing and looking about. */
    const rest = () => {
      const r = Math.random();
      if (r < animal.napChance) mode = { kind: "nap", until: now + rand(25000, 55000), zAt: now + 2600 };
      else if (r < animal.napChance + animal.settleChance + animal.sitChance) settle();
      else mode = { kind: "idle", until: now + rand(6000, 14000), posture: "stand", prop: false, view: view() };
    };

    const step = (dt: number) => {
      const p = findPerch();
      y = p.y;
      // In its first seconds the composer may only now have appeared (at mount the perch was often the window's foot):
      // it is simply placed at the same spot along the new perch, still settled, rather than walking over to it.
      if (now - startedAt < 3000 && (Math.abs(p.left - placedOn.left) > 4 || Math.abs(p.right - placedOn.right) > 4)) {
        const along = clamp((x - placedOn.left) / Math.max(1, placedOn.right - placedOn.left), 0, 1);
        x = p.left + along * (p.right - p.left);
        placedOn = { left: p.left, right: p.right };
      }
      // A perch that jumped (the layout changed, the window was resized) takes it along, so it is never left
      // standing on thin air beyond the composer's corner.
      x = clamp(x, p.left - 6, p.right + 6);
      stroke = ease(stroke, 0, 3, dt);

      // Petting: the pointer over its body. It stays as it was found (sitting up, or settled); on its feet it
      // settles down.
      const petted = pointer !== null && Math.abs(pointer.x - x) < halfWidth && pointer.y < y + 4 && pointer.y > y - height;
      if (petted && mode.kind !== "pet") {
        mode = { kind: "pet", posture: pose.haunch > 0.5 ? "sit" : "loaf" };
        heartAt = now + 250;
        callAt = now + 150;
      }
      if (!petted && mode.kind === "pet") mode = { kind: "idle", until: now + rand(2500, 5000), posture: mode.posture, prop: false, view: "you" };
      // A window that shrank (or a composer that moved) leaves it off its perch: walk back on.
      if (mode.kind === "idle" && (x < p.left - 2 || x > p.right + 2)) mode = { kind: "walk", target: clamp(x, p.left, p.right), pace: 1, treat: null };

      // Things to eat come up out of the edge now and then, away from it and from each other, up to a few at a time
      // (the user: "could be more than one at a time but they dont eat immediately"). One coming up only catches
      // its eye, if it is awake; it gets to them in its own time, when it next sets off (`roam`). One left for five
      // minutes goes again.
      const room = p.right - p.left - 2 * mouthPx - 40;
      if (treats.length < TREATS && now > treatAt && room > 40 && groundRef.current) {
        // A short walk from where it is (not the far end of the edge: going for one shouldn't be a trek), clear of
        // the others.
        const here = x - p.left;
        const taken = [here, ...treats.map((t) => t.offset)];
        const apart = (offset: number) => Math.min(...taken.map((t) => Math.abs(t - offset)));
        const offset = Array.from({ length: 8 }, () => clamp(here + (Math.random() < 0.5 ? -1 : 1) * rand(60, 200), mouthPx + 20, mouthPx + 20 + room)).sort((a, b) => apart(b) - apart(a))[0];
        if (apart(offset) > 40) {
          const el = document.createElement("span");
          el.className = "companion-treat";
          el.innerHTML = treatHtml(animal.treat, px);
          groundRef.current.appendChild(el);
          const treat = { offset, el, born: now };
          treats.push(treat);
          // It looks over at it a moment later, for a moment.
          if (mode.kind === "idle" || mode.kind === "walk") spotted = { treat, from: now + rand(900, 2200), until: now + rand(3500, 5500) };
        }
        treatAt = now + rand(40000, 90000);
      }
      for (const treat of [...treats]) {
        treat.el.style.transform = `translate3d(${snap(p.left + treat.offset - treatSize.w / 2)}px, ${snap(y - treatSize.h)}px, 0)`;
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
        let target = clamp(mode.target, p.left, p.right);
        const treat = mode.treat;
        if (treat) {
          // To where its mouth reaches the treat, from whichever side it is on.
          if (!treats.includes(treat)) mode = { kind: "idle", until: now + rand(2000, 4000), posture: "stand", prop: false, view: "side" };
          else target = p.left + treat.offset - (x < p.left + treat.offset ? 1 : -1) * mouthPx;
        }
        const left = target - x;
        // Its steps lag its speed, so it can carry a little past where it meant to stop. Turning back for a few pixels
        // was a walk in an arc, outward, and at the end of the perch it stepped against the edge, overshot again and
        // turned again (the user saw it "stuck trying to walk off" by the sidebar): a small overshoot is arriving.
        const heading = Math.cos(pose.yaw) > 0;
        const overshot = pose.walk > 0.1 && Math.abs(left) < 10 && (left > 0) !== heading && !treat;
        if (Math.abs(left) > 1.5 && !overshot) faceRight = left > 0;
        yawTarget = facing(faceRight, animal.walkYaw);
        if (mode.kind !== "walk") {
          // The treat went: it stays where it is.
        } else if (Math.abs(left) < 1.5 || overshot) {
          if (treat) {
            faceRight = p.left + treat.offset > x;
            mode = { kind: "eat", treat, biteAt: 0, bites: 0 };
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
          gait = atEdge ? 0 : Math.min(1.13, Math.pow(mode.pace, 0.3)) * clamp(Math.abs(left) / 16, 0.3, 1) * (1 - 0.55 * round);
          cadence *= Math.pow(mode.pace, 0.7);
        }
      } else if (mode.kind === "idle") {
        // Along the edge, toward you, or (the user: "they can also turn away from the 'camera' and look up at the
        // chat messages") three-quarters away from you, head up.
        yawTarget = facing(faceRight, mode.view === "you" ? animal.frontYaw : mode.view === "chat" ? -animal.awayYaw : animal.walkYaw);
        posture = mode.posture;
        if (now > mode.until) {
          // Done standing about, it often sits or settles down right there instead of walking on.
          if (mode.posture === "stand" && Math.random() < 0.4) settle();
          else roam(p);
        }
      } else if (mode.kind === "nap") {
        yawTarget = facing(faceRight, animal.walkYaw + 0.15);
        posture = "loaf";
        if (pose.doze > 0.9 && now > mode.zAt) {
          say("z", "companion-word companion-z");
          mode.zAt = now + rand(2200, 3200);
        }
        if (now > mode.until) mode = { kind: "idle", until: now + rand(4000, 8000), posture: "loaf", prop: false, view: "side" };
      } else if (mode.kind === "eat") {
        yawTarget = facing(faceRight, animal.walkYaw * 0.6);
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
      } else {
        // Petted: if it is on its feet it steps round to face you, then settles (already down, it stays as it is).
        yawTarget = facing(faceRight, animal.frontYaw);
        posture = mode.posture;
        // Hearts come up from under your hand, faster while you stroke it.
        if (now > heartAt && pointer) {
          spawnHeart(pointer.x + rand(-9, 9), pointer.y - 24 + rand(-3, 3));
          heartAt = now + (stroke > 50 ? 360 : 760);
        }
        if (animal.call && now > callAt) {
          say(animal.call);
          callUntil = now + 320;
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
      if (turning) cadence *= travelling ? 1 + 0.4 * Math.min(1, Math.abs(toTurn) / 1.2) : 1.5;

      pose.walk = approach(pose.walk, gait, 3.5 * dt);
      if (pose.walk > 0 || pose.turn !== 0) {
        // Each step surges and eases instead of gliding at one speed; the ground covered and the turn made go with
        // the step, so planted feet stay where they are.
        const cycles = cadence * (1 + 0.22 * Math.sin(pose.phase * 2 + 0.8)) * dt;
        pose.phase += cycles * Math.PI * 2;
        if (travelling) x += stridePx * Math.min(1.15, pose.walk) * Math.cos(pose.yaw) * cycles;
        const turned = pose.turn * cycles;
        pose.yaw = turning && Math.abs(turned) < Math.abs(toTurn) && turned * toTurn > 0 ? pose.yaw + turned : afoot && Math.abs(toTurn) < 0.05 ? yawTarget : pose.yaw;
      }
      pose.time = now / 1000;
      // It stops stepping before it sits or settles, changes from one to the other by way of its feet, and goes
      // down quicker under a hand.
      const stepping = pose.walk > 0.3 || turning || Math.abs(pose.turn) > 0.05;
      const down = (mode.kind === "pet" ? 3.2 : 2.2) * dt;
      // It starts down only once it faces the way it means to (getting up from one posture to turn and take another
      // included); once it is on its way down, or down, it stays.
      const faced = Math.abs(yawTarget - pose.yaw) <= 0.02;
      pose.sit = approach(pose.sit, !stepping && posture === "loaf" && pose.haunch < 0.05 && (faced || pose.sit > 0.05) ? 1 : 0, down);
      pose.haunch = approach(pose.haunch, !stepping && posture === "sit" && pose.sit < 0.05 && (faced || pose.haunch > 0.05) ? 1 : 0, down);
      const seated = Math.max(pose.sit, pose.haunch);
      pose.pet = approach(pose.pet, mode.kind === "pet" ? 1 : 0, 4 * dt);
      pose.prop = approach(pose.prop, mode.kind === "idle" && mode.prop && seated > 0.9 ? 1 : 0, 7 * dt);
      pose.doze = approach(pose.doze, mode.kind === "nap" && pose.sit > 0.9 ? 1 : 0, (mode.kind === "nap" ? 1.1 : 4) * dt);
      pose.eat = approach(pose.eat, mode.kind === "eat" && Math.abs(yawTarget - pose.yaw) < 0.15 ? 1 : 0, 3.5 * dt);

      // Where it looks. Petted: its head leans to your hand and up into it, nodding. Eating: down, nibbling. Turned
      // to the chat: up at it, along the lines. A treat that has just come up: over at it, for a moment. Otherwise,
      // when the pointer moves nearby it watches it for a while (turning round to it, if it is standing), then
      // loses interest; and the rest of the time it glances about and holds each look, walking as well as standing,
      // so it is never just a side view going by.
      let aim = { yaw: 0, pitch: 0 };
      const free = mode.kind === "idle" || (mode.kind === "walk" && !mode.treat);
      const near = pointer !== null && now - pointerAt < WATCH_RECENT && Math.hypot(pointer.x - x, pointer.y - (y - height / 2)) < WATCH_WITHIN;
      if (!near || !free) watch.since = 0;
      if (spotted && (now > spotted.until || !free)) spotted = null;
      if (mode.kind === "pet" && pointer) {
        const head = headAt();
        aim = {
          yaw: clamp((pointer.x - head.x) / halfWidth, -1, 1) * 0.4,
          pitch: 0.1 + clamp((head.y - pointer.y) / 40, -0.5, 1) * 0.16 + Math.sin(now / 320) * 0.05,
        };
      } else if (mode.kind === "eat") {
        aim = { yaw: 0, pitch: pose.eat > 0.5 ? -0.5 + Math.sin(now / 70) * 0.12 : -0.2 };
      } else if (mode.kind === "walk" && mode.treat) {
        aim = { yaw: 0, pitch: -0.1 };
      } else if (free && near && pointer && now > watch.boredUntil) {
        if (!watch.since) {
          watch.since = now;
          // Standing, it sometimes comes over for a closer look.
          if (mode.kind === "idle" && mode.posture === "stand" && Math.abs(pointer.x - x) > 120 && Math.random() < 0.4) {
            mode = { kind: "walk", target: clamp(pointer.x - Math.sign(pointer.x - x) * 50, p.left, p.right), pace: rand(1, 1.3), treat: null };
          }
        }
        // Whatever it was looking at, it is the pointer now.
        if (mode.kind === "idle" && mode.view === "chat") mode.view = "side";
        const at = aimAt(pointer.x, pointer.y, 90);
        aim = at;
        // Standing, it turns round to something behind it.
        if (mode.kind === "idle" && mode.posture === "stand" && at.past > 0.5) faceRight = pointer.x > x;
        if (now - watch.since > watch.span) watch = { since: 0, span: rand(2500, 6000), boredUntil: now + rand(5000, 11000) };
      } else if (free && spotted && now > spotted.from) {
        aim = aimAt(p.left + spotted.treat.offset, y - treatSize.h / 2, 30);
      } else if (mode.kind === "idle" && mode.view === "chat") {
        aim = { yaw: Math.sin(now / 1900) * 0.22, pitch: 0.34 + Math.sin(now / 2700) * 0.07 };
      } else if (free) {
        if (now > glance.until) {
          const r = Math.random();
          if (mode.kind === "walk") {
            // Walking: ahead, or round toward you for a few steps.
            glance = { yaw: r < 0.45 ? 0 : rand(-animal.headRange, -0.2), pitch: rand(-0.04, 0.1), until: now + rand(900, 2600) };
          } else {
            glance = {
              yaw: mode.kind === "idle" && mode.view === "you" ? -0.3 + rand(-0.12, 0.12) : r < 0.3 ? 0 : rand(-animal.headRange, animal.headRange * 0.45),
              pitch: r > 0.82 ? -0.22 : r > 0.7 ? 0.1 : 0,
              until: now + rand(900, 3200),
            };
          }
        }
        aim = glance;
      }
      pose.headYaw = ease(pose.headYaw, aim.yaw, animal.headSpeed, dt);
      pose.headPitch = ease(pose.headPitch, aim.pitch, animal.headSpeed, dt);

      // Blinks and twitches; eyes shut while petted or asleep. Stroking sets off twitches.
      if (now > blinkAt) blinkAt = now + rand(2500, 6000);
      pose.eyes = mode.kind === "pet" || pose.doze > 0.3 ? 0 : blinkAt - now < 130 ? 0 : 1;
      if (now > twitchAt && mode.kind !== "nap") {
        twitchUntil = now + animal.twitchFor * 1000;
        twitchAt = now + (mode.kind === "pet" ? (stroke > 50 ? rand(0.5, 1) : rand(1.4, 2.6)) : rand(animal.twitchEvery[0], animal.twitchEvery[1])) * 1000;
      }
      if (mode.kind === "pet" && stroke > 50) twitchAt = Math.min(twitchAt, now + 900);
      pose.twitch = now < twitchUntil ? 1 : 0;
      pose.call = approach(pose.call, now < callUntil ? 1 : 0, 12 * dt);
    };

    let raf = 0;
    let last = now;
    const frame = (t: number) => {
      raf = requestAnimationFrame(frame);
      if (t - last < 1000 / FPS - 2) return;
      const dt = Math.min(0.1, (t - last) / 1000);
      last = t;
      now = t;
      step(dt);
      place();
      renderer.draw(animal, pose);
    };

    const onPointer = (e: PointerEvent) => {
      if (e.pointerType === "touch") {
        pointer = null;
        return;
      }
      const t = performance.now();
      if (pointer && t > pointerAt) stroke = Math.max(stroke, Math.min(600, (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) / (t - pointerAt)) * 1000));
      pointer = { x: e.clientX, y: e.clientY };
      pointerAt = t;
    };
    const onLeave = () => {
      pointer = null;
    };
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      if (!document.hidden && !still) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      }
    };
    const onResize = () => {
      if (!still) return;
      const p = findPerch();
      x = p.right - 20;
      y = p.y;
      place();
      renderer.draw(animal, pose);
    };
    const tidy = () => {
      renderer.dispose();
      canvas.remove();
      groundRef.current?.replaceChildren();
      floatsRef.current?.replaceChildren();
    };

    place();
    renderer.draw(animal, pose);
    if (still) {
      // Reduced motion: one still frame, moved only when the layout changes.
      window.addEventListener("resize", onResize);
      const settled = window.setTimeout(onResize, 400);
      return () => {
        window.clearTimeout(settled);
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
