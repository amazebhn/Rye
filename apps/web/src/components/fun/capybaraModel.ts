/**
 * The capybara: a low-poly, toon-shaded model built from lofted rings (toon.ts), after a reference the user picked:
 * a big barrel of a body on short sturdy legs, a large blunt head, soft flat colour (a darker snout, lower legs a clear
 * step darker), a dark reddish outline, a big round black eye, a nose patch, and a yuzu on its head now and then.
 */

import {
  caretEye,
  chain,
  disc,
  NO_POSE_BOUNCE,
  floorOf,
  footStep,
  hanging,
  hangingFoot,
  hex,
  legMatrices,
  loft,
  mix,
  mixVec,
  place,
  rootOf,
  rotateX,
  rotateY,
  rotateZ,
  scale,
  smooth,
  solid,
  solveLeg,
  transformPoint,
  translate,
  towardCamera,
  turnedFoot,
  EYE_HIDDEN_BELOW,
  type Animal,
  type Frame,
  type Pose,
  type Treat,
  type Vec3,
} from "./toon";
import { emitHat } from "./hats";
import { emitChute } from "./chute";

/** The animal's own colours (a capybara is this brown on any theme), from the reference. */
const FUR = hex("#cf9065");
const FUR_SHADE = hex("#b47b54");
const LEG_DARK = hex("#87553a");
const EAR_INNER = hex("#a36d4b");
const NOSE = hex("#8e5a3b");
const NOSTRIL = hex("#5e3622");
const EYE = hex("#161212");
const OUTLINE = hex("#7a3222");
// The yuzu: a vivid citrus yellow with a green leaf, well away from the fur's brown (the user: "needs a clearer leaf,
// maybe more saturated than the capy because its too similar in color").
const YUZU = hex("#ffc61a");
const YUZU_LINE = hex("#e2780a");
const STEM = hex("#6b4a1f");
const LEAF = hex("#4cc23a");
const LEAF_LINE = hex("#23782a");

// The body: a deep barrel, heaviest at the rump, which drops away steeply behind. Its front narrows inside the head.
const BODY_Y = 0.56;
/** The height of its belly's underside. */
const BELLY = 0.22;
const BODY = loft(
  [
    { x: -0.63, y: 0.51, ry: 0.12, rz: 0.13 },
    { x: -0.58, y: 0.53, ry: 0.26, rz: 0.26 },
    { x: -0.42, y: 0.57, ry: 0.345, rz: 0.33 },
    { x: -0.14, y: BODY_Y, ry: 0.34, rz: 0.335 },
    { x: 0.12, y: 0.53, ry: 0.3, rz: 0.31 },
    { x: 0.3, y: 0.52, ry: 0.24, rz: 0.26 },
    { x: 0.4, y: 0.54, ry: 0.15, rz: 0.16 },
  ],
  10,
  // A touch darker underneath.
  (p) => mix(FUR, FUR_SHADE, smooth(0.42, 0.26, p[1]) * 0.55),
  OUTLINE,
);

// The head's own space: the neck at the origin (inside the body's front, so the two join without a seam), the snout
// toward +x. Big, deep and blunt: nearly half the body's length.
const NECK: Vec3 = [0.3, 0.61, 0];
const HEAD = loft(
  [
    { x: -0.12, y: 0, ry: 0.15, rz: 0.15 },
    { x: 0.02, y: 0.03, ry: 0.245, rz: 0.225 },
    { x: 0.2, y: 0.03, ry: 0.25, rz: 0.225 },
    { x: 0.38, y: 0, ry: 0.215, rz: 0.195 },
    { x: 0.5, y: -0.03, ry: 0.17, rz: 0.16 },
    { x: 0.545, y: -0.04, ry: 0.11, rz: 0.11 },
  ],
  8,
  // The snout darkens toward its tip.
  (p) => mix(FUR, FUR_SHADE, smooth(0.2, 0.46, p[0])),
  OUTLINE,
);

// Eyes: big and round on the flat sides of the head.
// Turned a good way forward, so both still show when it looks straight at you.
const EYE_AT: Vec3 = [0.2, 0.08, 0.198];
const EYE_TURN = 0.42;
const EYE_L = place(disc(0.058, 0.062, 0.03, EYE), chain(translate(EYE_AT[0], EYE_AT[1], EYE_AT[2]), rotateY(-Math.PI / 2 + EYE_TURN)));
const EYE_R = place(disc(0.058, 0.062, 0.03, EYE), chain(translate(EYE_AT[0], EYE_AT[1], -EYE_AT[2]), rotateY(Math.PI / 2 - EYE_TURN)));
// Happy, on the trampoline's biggest bounce: its eyes squeezed into "^", a touch higher than the round ones.
const CARET = caretEye(0.13, 0.034, 0.03, EYE);
const HAPPY_L = place(CARET, chain(translate(EYE_AT[0], EYE_AT[1] + 0.012, EYE_AT[2]), rotateY(-Math.PI / 2 + EYE_TURN)));
const HAPPY_R = place(CARET, chain(translate(EYE_AT[0], EYE_AT[1] + 0.012, -EYE_AT[2]), rotateY(Math.PI / 2 - EYE_TURN)));
// The nose: a darker cap over the top of the snout's blunt end (a shell just outside the head there, its lower half
// inside it, so it shows from the side as well as from the front), and two nostrils.
const NOSE_PATCH = loft(
  [
    { x: 0.45, y: 0.05, ry: 0.07, rz: 0.12 },
    { x: 0.5, y: 0.03, ry: 0.115, rz: 0.166 },
    { x: 0.553, y: 0.015, ry: 0.085, rz: 0.118 },
  ],
  8,
  solid(NOSE),
  null,
);
const NOSTRILS = [0.045, -0.045].map((z) => place(disc(0.016, 0.016, 0.012, NOSTRIL, 6), chain(translate(0.548, 0.04, z), rotateZ(0.3))));
// No mouth: it is low poly and stylised (the user: "no need for mouth"). A yawn is its head going up and its eyes
// screwed shut.

/**
 * Picked up, it is held by the middle of its back, over its balance (Companion.tsx, carry.ts; the user: "keep the capy
 * a little flatter on pickup"), so it hangs nearly level with its legs dangling below; a parachute is hooked on here
 * too.
 */
const GRIP: Vec3 = [-0.1, 0.89, 0];

/** Where a seasonal hat's foot sits on the head: on top, a little in front of the ears. */
const HAT_AT: [number, number, number] = [0.12, 0.25, 0];

// Ears: small rounded flaps at the back of the head, darker than the fur.
const EAR = place(
  loft(
    [
      { x: 0, y: 0, ry: 0.04, rz: 0.03 },
      { x: 0.065, y: 0, ry: 0.066, rz: 0.036 },
      { x: 0.115, y: 0, ry: 0.042, rz: 0.026 },
    ],
    6,
    (p) => mix(FUR, EAR_INNER, 0.55 + 0.45 * smooth(0.02, 0.08, p[0])),
    OUTLINE,
  ),
  rotateZ(Math.PI / 2 - 0.25),
);

// A leg in two parts so it can bend, and a foot kept level: the upper hangs from the hip (origin) to the knee, the
// lower from the knee to the ankle, the foot from the ankle to the ground. Short and thick. The lower part and the
// foot are the darker brown, as in the reference (a clear step, not a long fade).
const UPPER = 0.17;
const LOWER = 0.14;
const ANKLE = 0.04;
/**
 * How high the hips ride standing: under the leg's full length, so a standing leg is never locked straight and a
 * striding one can reach its foot.
 */
const HIP_Y = ANKLE + UPPER + LOWER - 0.03;
const LEG_UPPER = hanging(
  [
    { x: -0.05, y: 0, ry: 0.095, rz: 0.09 },
    { x: 0.07, y: 0, ry: 0.084, rz: 0.08 },
    { x: UPPER + 0.015, y: 0, ry: 0.072, rz: 0.072 },
  ],
  8,
  (p) => mix(FUR, LEG_DARK, smooth(-UPPER + 0.05, -UPPER + 0.005, p[1])),
  OUTLINE,
);
const LEG_LOWER = hanging(
  [
    { x: -0.02, y: 0, ry: 0.072, rz: 0.072 },
    { x: LOWER + 0.02, y: 0, ry: 0.062, rz: 0.064 },
  ],
  8,
  solid(LEG_DARK),
  OUTLINE,
);
// The foot: the ankle at the origin, the sole on y = -ANKLE, short toes forward.
const FOOT = loft(
  [
    { x: -0.07, y: -ANKLE * 0.5, ry: ANKLE * 0.3, rz: 0.045 },
    { x: -0.045, y: -ANKLE * 0.5, ry: ANKLE * 0.5, rz: 0.066 },
    { x: 0.06, y: -ANKLE * 0.5, ry: ANKLE * 0.5, rz: 0.072 },
    { x: 0.115, y: -ANKLE * 0.68, ry: ANKLE * 0.32, rz: 0.052 },
  ],
  6,
  solid(LEG_DARK),
  OUTLINE,
);

// The yuzu: a squat low-poly fruit with its own deeper orange outline, a short stem, and one leaf.
const YUZU_MESH = place(
  loft(
    [
      { x: -0.085, y: 0, ry: 0.05, rz: 0.05 },
      { x: -0.055, y: 0, ry: 0.094, rz: 0.094 },
      { x: -0.005, y: 0, ry: 0.115, rz: 0.115 },
      { x: 0.045, y: 0, ry: 0.094, rz: 0.094 },
      { x: 0.075, y: 0, ry: 0.05, rz: 0.05 },
    ],
    8,
    solid(YUZU),
    YUZU_LINE,
  ),
  rotateZ(Math.PI / 2),
);
const YUZU_STEM = place(
  loft(
    [
      { x: 0, y: 0, ry: 0.022, rz: 0.022 },
      { x: 0.05, y: 0, ry: 0.018, rz: 0.018 },
    ],
    6,
    solid(STEM),
    null,
  ),
  chain(translate(0, 0.065, 0), rotateZ(Math.PI / 2)),
);
// The leaf: one plump leaf angled up and back off the stem, leaning out to the side. Thick enough to be a drawn
// pixel or two from any side (a thin one came and went with the view), so it reads as a leaf walking past and from
// the front.
const YUZU_LEAF = place(
  loft(
    [
      { x: 0, y: 0, ry: 0.016, rz: 0.016 },
      { x: 0.045, y: 0.01, ry: 0.048, rz: 0.03 },
      { x: 0.1, y: 0.01, ry: 0.04, rz: 0.027 },
      { x: 0.15, y: 0, ry: 0.012, rz: 0.012 },
    ],
    6,
    solid(LEAF),
    LEAF_LINE,
  ),
  chain(translate(0, 0.1, 0), rotateY(0.5), rotateZ(2.3)),
);

// The walk: each leg steps a quarter cycle after the last (left hind, left fore, right hind, right fore), planted for
// most of the cycle, so at any moment three legs carry it.
const DUTY = 0.66;
/** How far a foot goes ahead of and behind its hip, and how high it lifts. */
const REACH = 0.1;
const LIFT = 0.075;
/** x and z of the hip, when in the cycle it touches down, and how far forward its foot rests when settled. */
const LEGS: Array<{ x: number; z: number; at: number; tuck: number }> = [
  { x: -0.4, z: 0.16, at: 0, tuck: 0.1 },
  { x: 0.18, z: 0.16, at: 0.25, tuck: 0.09 },
  { x: -0.4, z: -0.16, at: 0.5, tuck: 0.1 },
  { x: 0.18, z: -0.16, at: 0.75, tuck: 0.09 },
];
/**
 * Settled down (a loaf): how far the body sinks. Its belly is pressed flat on the ground and the legs fold away
 * inside it, only the paws showing. (The first sitting pose kept the front legs straight, and they looked like stilts.)
 */
const SETTLE = 0.25;
/**
 * Sitting up on its haunches (the user: "capys can also sit without laying down"): how far the body tips back about
 * the shoulders. The first sitting pose was this with long thin legs and looked like stilts; with the short thick
 * ones, the rump pressed flat on the ground and the head held level, it reads as a capybara sitting.
 */
const HAUNCH = 0.42;
/**
 * The model turns about this x: between its shoulders and its hips, nearer the shoulders, so that neither pair of
 * feet has far to step round when it turns.
 */
const MIDDLE = 0;
/** The most it turns in one walk cycle (radians): what its hind feet, the farther from that point, can step round. */
const TURN = 0.85;

function build(pose: Pose, frame: Frame): void {
  const { sit, phase } = pose;
  const dangle = pose.dangle ?? 0;
  // On a trampoline (carry.ts): hips down into a crouch with the feet where they are, the body squashing and
  // stretching, legs reaching and splaying, head and ears following a beat behind.
  const b = pose.bounce ?? NO_POSE_BOUNCE;
  // How much of its stepping shows in the body and in how high the feet lift: all of it at a walk, a little more in
  // a hurry, and a good part when it is only stepping round on the spot.
  const walk = Math.min(1.25, Math.max(pose.walk, 0.7 * Math.min(1, Math.abs(pose.turn) / TURN)));
  // A hop lifts all of it, feet too. Picked up or falling, it is placed by its hold instead (`rootOf`), and nothing is
  // pressed flat on a ground it isn't on.
  const root = rootOf(pose, MIDDLE);
  const floor = floorOf(pose);
  // Walking, the whole body works, each motion big enough to move a drawn pixel (smaller ones don't show at this
  // size, and the walk looked rigid without them): two bobs a cycle (one per pair of steps), a roll from side to
  // side, the hips swinging, and the shoulders and rump rising in turn. A shake rolls it quickly either way.
  const bob = (0.5 - 0.5 * Math.cos(phase * 2)) * 0.024 * walk;
  const roll = Math.sin(phase) * 0.05 * walk + pose.shake;
  const swing = Math.cos(phase) * 0.045 * walk;
  const seesaw = Math.sin(phase * 2 + 0.9) * 0.022 * walk;
  // Standing about: slow breathing, deeper asleep. The barrel swells up from the belly, enough that its back rises
  // and falls by a drawn pixel.
  const breath = Math.sin((pose.time * Math.PI * 2) / 3.4) * Math.max(0, 1 - walk) * (1 + 0.7 * pose.doze);
  // Settled, it spreads a little. Sitting up, it tips back about its shoulders until its rump is on the ground, the
  // front legs staying straight under it. Eating, its front end dips (the front legs bend to let it).
  // Petted, it sinks a drawn pixel further into its rest as it settles into it.
  const body = chain(
    translate(0, bob - SETTLE * sit - b.crouch - 0.022 * pose.pet, 0),
    translate(LEGS[1].x, HIP_Y, 0),
    rotateZ(HAUNCH * pose.haunch),
    translate(-LEGS[1].x, -HIP_Y, 0),
    translate(LEGS[0].x, HIP_Y, 0),
    // Eating, and more so stretching (a bow: front down, rump up), the front end dips about the hips.
    rotateZ(-0.1 * pose.eat - 0.26 * pose.stretch),
    translate(-LEGS[0].x, BODY_Y - HIP_Y, 0),
    rotateX(roll),
    rotateY(swing),
    rotateZ(seesaw),
    translate(0, BELLY - BODY_Y, 0),
    scale(1 + 0.25 * b.squash, (1 + 0.022 * breath) * (1 - 0.05 * sit) * (1 - b.squash), (1 + 0.01 * breath) * (1 + 0.04 * sit) * (1 + 0.6 * b.squash)),
    translate(0, -BELLY, 0),
  );
  frame.emit(BODY, chain(root, body), floor);

  // The head nods a beat behind the body, stays level while the body rolls, and sinks to the ground asleep.
  // Yawning and stretching, the head goes up.
  // On the trampoline its head dips after its body does.
  const nod = Math.sin(phase * 2 - 0.5) * 0.06 * walk + pose.headPitch - 0.16 * pose.doze + 0.42 * pose.yawn + 0.3 * pose.stretch - 0.3 * b.headDip;
  const head = chain(
    root,
    body,
    translate(NECK[0], NECK[1] + 0.05 * sit - 0.09 * pose.doze - 0.03 * b.headDip, NECK[2]),
    rotateY(pose.headYaw - swing),
    // The head stays level while the body rolls, but shakes with it, and tips to one side to look curious.
    rotateX(-(roll - pose.shake) * 0.6 + pose.shake * 0.5 + pose.tilt),
    // Sitting up, it holds its head level.
    rotateZ(-0.08 - seesaw + nod - HAUNCH * 0.85 * pose.haunch),
  );
  // Pressed flat where it meets the ground: asleep, its chin rests there; eating, its snout does.
  frame.emit(HEAD, head, floor);
  // A shut eye stays a line one drawn pixel thick. Yawning or stretching, it screws its eyes shut.
  // Happy on the trampoline it squints, and on its biggest bounce its eyes are "^".
  const lid = Math.max(0.26, pose.eyes * (1 - 0.85 * Math.max(pose.yawn, pose.stretch)) * (1 - 0.6 * Math.min(1, 2 * b.joy)));
  for (const [eye, happy, side] of [[EYE_L, HAPPY_L, 1], [EYE_R, HAPPY_R, -1]] as const) {
    // Not the far eye when its back is to you (it showed past the head as a sliver).
    if (towardCamera(head, [Math.sin(EYE_TURN), 0, Math.cos(EYE_TURN) * side]) < EYE_HIDDEN_BELOW) continue;
    if (b.joy > 0.5) frame.emit(happy, head);
    else frame.emit(eye, chain(head, translate(EYE_AT[0], EYE_AT[1], EYE_AT[2] * side), scale(1, lid, 1), translate(-EYE_AT[0], -EYE_AT[1], -EYE_AT[2] * side)));
  }
  frame.emit(NOSE_PATCH, head, floor);
  for (const n of NOSTRILS) frame.emit(n, head, floor + 0.01);
  // Ears: one twitches now and then; both bounce with its steps, flap in a shake and droop asleep. Petted they lie back
  // relaxed; on the trampoline they flop down as it lands and perk up in the air.
  const flop = Math.sin(phase * 2 - 1.2) * 0.14 * walk - 0.35 * pose.doze + 2.2 * Math.abs(pose.shake) - 0.25 * pose.pet - 0.6 * b.flop;
  for (const side of [1, -1]) {
    const twitch = side === 1 ? pose.twitch * 0.5 : pose.twitch * 0.15;
    frame.emit(EAR, chain(head, translate(-0.01, 0.2, 0.15 * side), rotateX((-0.45 - twitch + flop) * side)));
  }
  // A seasonal hat (hats.ts) sits between and just in front of its ears, tipped back a little. With a hat on there is
  // no yuzu (Companion.tsx never brings it out then): one thing on its head at a time.
  pose.hatBase = null;
  if (pose.hat) emitHat(frame, pose, head, HAT_AT, 0.2, 1.2, 2);
  else if (pose.prop > 0.01) {
    const top = chain(head, translate(0.13, 0.27, 0), scale(pose.prop, pose.prop, pose.prop), translate(0, 0.085, 0));
    frame.emit(YUZU_MESH, top);
    frame.emit(YUZU_STEM, top);
    frame.emit(YUZU_LEAF, top);
  }
  // Dropped from high up, it floats down under a little parachute (chute.ts) hooked to its back.
  if ((pose.chute ?? 0) > 0.01) emitChute(frame, transformPoint(root, GRIP), pose.hold?.swing ?? 0, pose.chute ?? 0);

  // Legs: each foot is put where the walk says (planted feet stay put on the ground while the body moves on over
  // them), and the leg bends at the knee to reach it. Settled, the feet come forward and the legs fold up inside
  // the body.
  for (const leg of LEGS) {
    const hip = transformPoint(body, [leg.x, HIP_Y, leg.z]);
    const step = footStep(phase / (Math.PI * 2) - leg.at, DUTY);
    const stride = Math.min(1.15, pose.walk);
    // Sitting up, the hind feet come forward beside the belly.
    const under = leg.x < 0 ? pose.haunch : 0;
    // Stretching, the front feet reach out ahead.
    const reachOut = leg.x > 0 ? 0.16 * pose.stretch : 0;
    // On the trampoline its feet reach down as it leaves the bed and for it as it comes back, and splay out happily in
    // the air, fore feet forward, hind feet back, tucked up a little.
    const splay = (leg.x > 0 ? 0.05 : -0.05) * b.air;
    const ahead: Vec3 = [
      leg.x + REACH * step.x * stride + leg.tuck * sit + 0.15 * under + reachOut + splay,
      ANKLE + LIFT * step.lift * walk - b.reach + 0.045 * b.air,
      leg.z * (1 + 0.12 * sit + 0.2 * under + 0.4 * b.air),
    ];
    // Turning, the feet step round: a planted one stays put while the body comes round over it.
    const turned = turnedFoot(ahead, MIDDLE, step.x, pose.turn, DUTY);
    // Off the ground its legs hang loose and paddle slowly, each on its own beat (the user: "legs can wiggle a bit
    // while hanging in the mouse not in a panicky way"), toes hanging down.
    const tilt = pose.hold?.tilt ?? 0;
    const foot = dangle > 0 ? mixVec(turned.foot, hangingFoot(hip, (UPPER + LOWER) * 0.93, tilt, pose.time, leg.at + (leg.x > 0 ? 0.13 : 0), pose.paddle ?? 0), dangle) : turned.foot;
    // A lifted foot points its toes down a little.
    // So do reaching and splayed ones, on the trampoline.
    const pitch = -0.5 * step.lift * walk * (1 - dangle) + (-tilt - 0.55) * dangle - 2 * b.reach - 0.35 * b.air;
    const parts = legMatrices(root, hip, solveLeg(hip, foot, UPPER, LOWER, 1), UPPER, LOWER, pitch, turned.yaw * (1 - dangle));
    frame.emit(LEG_UPPER, parts.upper, floor);
    frame.emit(LEG_LOWER, parts.lower, floor);
    frame.emit(FOOT, parts.foot, floor);
  }
}

// What it eats: a sprout that comes up out of the edge, two leaves on a stem, swaying. Its own colours, like the yuzu's.
const SPROUT: Treat = {
  frames: [
    [".D...D..", "DlD.DlD.", "DllDllD.", ".DlslD..", "..DsD...", "...sDD..", "...slD..", "...s...."],
    ["..D...D.", ".DlD.DlD", ".DllDllD", ".DlslD..", "..DsD...", "...sDD..", "...slD..", "...s...."],
  ],
  colors: { D: "#3d7a35", l: "#8fd16a", s: "#5a9a3e" },
};

export const capybara: Animal = {
  build,
  treat: SPROUT,
  mouth: 0.76,
  // Its head is ahead of its middle; sitting up tips its body back past it (measured 2026-12-11: 2.6, -1.5 and 3.0
  // CSS px at 71 px a unit).
  centre: { stand: 0.037, sit: -0.021, loaf: 0.042 },
  napChance: 0.22,
  stride: (2 * REACH) / DUTY,
  cadence: 1.1,
  walkYaw: 0.42,
  frontYaw: 1.0,
  awayYaw: 1.0,
  turn: TURN,
  headSpeed: 6,
  headRange: 0.6,
  settleChance: 0.25,
  sitChance: 0.28,
  propChance: 0.3,
  twitchEvery: [4, 10],
  twitchFor: 0.25,
  halfWidth: 0.7,
  height: 0.9,
  // Its ear flick is the twitch, above.
  acts: { yawn: 1, stretch: 1, tilt: 1.2, shake: 0.5, hop: 0.3 },
  grip: GRIP,
  // Held by the middle of its back it sags a touch at the front, where its big head is; the middle of the barrel is
  // what a fall carries.
  holdTilt: -0.03,
  core: [-0.12, 0.52, 0],
};
