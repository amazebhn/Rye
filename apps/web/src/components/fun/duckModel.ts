/**
 * The duck: a white farm duck in the capybara's style and from the same parts (toon.ts): a boat of a body with an
 * upturned tail, a short neck, a round head with a flat orange bill, folded wings, feathered thighs over short orange
 * legs and webbed feet. It waddles: two legs, the body rolling over whichever foot is down and swinging toward the
 * stepping side, the tail wagging and the head bobbing forward a beat behind each step, feet paddling. It preens,
 * stretches its wings and flaps them now and then.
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
import { CLOTH } from "./hatSway";

/** The animal's own colours (a white duck is white on any theme). */
const WHITE = hex("#f8f3e7");
const WHITE_SHADE = hex("#e2d8c5");
const WING = hex("#eee6d6");
const OUTLINE = hex("#5e4334");
const BILL = hex("#f6a12b");
const BILL_LINE = hex("#b65a1c");
const MOUTH = hex("#c2521f");
const LEG = hex("#ee8a2c");
const EYE = hex("#161212");

// The body: deep in the chest, narrowing to the rump.
const BODY_Y = 0.38;
/** The height of its belly's underside. */
const BELLY = 0.18;
const BODY = loft(
  [
    { x: -0.37, y: 0.455, ry: 0.05, rz: 0.06 },
    { x: -0.29, y: 0.42, ry: 0.13, rz: 0.13 },
    { x: -0.12, y: 0.385, ry: 0.185, rz: 0.18 },
    { x: 0.06, y: 0.375, ry: 0.2, rz: 0.19 },
    { x: 0.2, y: 0.39, ry: 0.175, rz: 0.165 },
    { x: 0.29, y: 0.41, ry: 0.11, rz: 0.11 },
  ],
  10,
  (p) => mix(WHITE, WHITE_SHADE, smooth(0.34, 0.22, p[1]) * 0.8),
  OUTLINE,
);

// The tail: a short wedge turned up behind, wagged from its root.
const TAIL_AT: Vec3 = [-0.31, 0.45, 0];
const TAIL = place(
  loft(
    [
      { x: -0.03, y: 0, ry: 0.06, rz: 0.085 },
      { x: 0.08, y: 0, ry: 0.035, rz: 0.07 },
      { x: 0.15, y: 0, ry: 0.014, rz: 0.035 },
    ],
    6,
    solid(WHITE),
    OUTLINE,
  ),
  rotateZ(Math.PI - 0.6),
);

// A folded wing: a flat leaf along the side, its tip toward the tail.
const WING_MESH = place(
  loft(
    [
      { x: -0.22, y: 0.015, ry: 0.03, rz: 0.02 },
      { x: -0.1, y: 0, ry: 0.085, rz: 0.042 },
      { x: 0.05, y: 0, ry: 0.105, rz: 0.048 },
      { x: 0.15, y: 0.01, ry: 0.06, rz: 0.03 },
    ],
    6,
    (p) => mix(WING, WHITE_SHADE, smooth(0, -0.22, p[0]) * 0.7),
    OUTLINE,
  ),
  rotateZ(-0.16),
);
/** Where a wing sits on the side, and how far its top leans in to lie along the body's curve. */
const WING_AT: Vec3 = [0.02, 0.4, 0.17];
const WING_LEAN = 0.12;
/** Where a wing is raised from, to stretch or flap: its root, high on the side. */
const SHOULDER: Vec3 = [0.06, 0.53, 0.13];

// The neck: a tube from the chest up to the head, built along +x and leant by the pose.
const NECK_BASE: Vec3 = [0.17, 0.47, 0];
const NECK_LENGTH = 0.25;
const NECK_ANGLE = 1.22;
const NECK = loft(
  [
    { x: -0.06, y: 0, ry: 0.1, rz: 0.1 },
    { x: 0.1, y: 0, ry: 0.082, rz: 0.08 },
    { x: NECK_LENGTH, y: 0, ry: 0.075, rz: 0.075 },
  ],
  8,
  solid(WHITE),
  OUTLINE,
);

// The head (its middle at the origin) and the bill: the upper half fixed, the lower half hinged to open.
const HEAD = loft(
  [
    { x: -0.125, y: 0, ry: 0.05, rz: 0.05 },
    { x: -0.08, y: 0.005, ry: 0.105, rz: 0.1 },
    { x: 0, y: 0.01, ry: 0.13, rz: 0.12 },
    { x: 0.075, y: 0, ry: 0.105, rz: 0.1 },
    { x: 0.12, y: -0.01, ry: 0.055, rz: 0.06 },
  ],
  8,
  solid(WHITE),
  OUTLINE,
);
const BILL_UPPER = loft(
  [
    { x: 0.07, y: -0.012, ry: 0.04, rz: 0.062 },
    { x: 0.17, y: -0.028, ry: 0.024, rz: 0.07 },
    { x: 0.24, y: -0.034, ry: 0.014, rz: 0.055 },
  ],
  6,
  solid(BILL),
  BILL_LINE,
);
const JAW_AT: Vec3 = [0.08, -0.04, 0];
const BILL_LOWER = loft(
  [
    { x: -0.01, y: -0.004, ry: 0.018, rz: 0.05 },
    { x: 0.08, y: -0.006, ry: 0.014, rz: 0.058 },
    { x: 0.14, y: -0.006, ry: 0.01, rz: 0.046 },
  ],
  6,
  (p) => mix(MOUTH, BILL, smooth(0.0, -0.008, p[1])),
  BILL_LINE,
);
// Eyes: round black beads, big enough to draw as a solid block of pixels at either pixel size (a smaller one came out
// as a cross).
const EYE_AT: Vec3 = [0.035, 0.04, 0.106];
/** How far forward from straight out to the side each eye is turned. */
const EYE_TURN = 0.25;
const EYE_L = place(disc(0.047, 0.047, 0.014, EYE, 8), chain(translate(EYE_AT[0], EYE_AT[1], EYE_AT[2]), rotateY(-Math.PI / 2 + EYE_TURN)));
const EYE_R = place(disc(0.047, 0.047, 0.014, EYE, 8), chain(translate(EYE_AT[0], EYE_AT[1], -EYE_AT[2]), rotateY(Math.PI / 2 - EYE_TURN)));
// Happy, on the trampoline's biggest bounce: its eyes squeezed into "^".
const CARET = caretEye(0.11, 0.03, 0.014, EYE);
const HAPPY_L = place(CARET, chain(translate(EYE_AT[0], EYE_AT[1] + 0.01, EYE_AT[2]), rotateY(-Math.PI / 2 + EYE_TURN)));
const HAPPY_R = place(CARET, chain(translate(EYE_AT[0], EYE_AT[1] + 0.01, -EYE_AT[2]), rotateY(Math.PI / 2 - EYE_TURN)));

// A leg: a feathered thigh from the hip to the joint (which points backward, as a bird's does), an orange shank, and
// a flat webbed foot kept level.
// The first legs were mostly a white thigh lost against the belly, with two drawn pixels of orange under it, so the
// walk read as stiff whatever they did (the user: "the legs are so stiff"). Now the hip sits up inside the body, the
// thigh is short, and the orange shank is long enough that its bend shows.
const UPPER = 0.085;
const LOWER = 0.14;
const ANKLE = 0.022;
/**
 * How high the hips ride: well under the leg's length, so a planted leg is never locked straight and gives a little
 * as the body rolls over it.
 */
const HIP_Y = 0.225;
const THIGH = hanging(
  [
    { x: -0.05, y: 0, ry: 0.07, rz: 0.06 },
    { x: 0.04, y: 0, ry: 0.052, rz: 0.048 },
    { x: UPPER + 0.005, y: 0, ry: 0.03, rz: 0.03 },
  ],
  6,
  solid(mix(WHITE, WHITE_SHADE, 0.6)),
  OUTLINE,
);
const SHANK = hanging(
  [
    { x: -0.012, y: 0, ry: 0.031, rz: 0.03 },
    { x: LOWER + 0.01, y: 0, ry: 0.026, rz: 0.026 },
  ],
  6,
  solid(LEG),
  BILL_LINE,
);
const FOOT = loft(
  [
    { x: -0.035, y: -ANKLE * 0.5, ry: ANKLE * 0.4, rz: 0.022 },
    { x: 0.04, y: -ANKLE * 0.5, ry: ANKLE * 0.5, rz: 0.058 },
    { x: 0.115, y: -ANKLE * 0.55, ry: ANKLE * 0.45, rz: 0.08 },
    { x: 0.135, y: -ANKLE * 0.6, ry: ANKLE * 0.35, rz: 0.062 },
  ],
  6,
  solid(LEG),
  BILL_LINE,
);

// The waddle: two legs half a cycle apart, each planted a little over half the time.
const DUTY = 0.62;
const REACH = 0.065;
const LIFT = 0.075;
/** z of the hip, and when in the cycle that foot touches down. The legs sit a little behind the body's middle. */
const HIP_X = -0.03;
const LEGS: Array<{ z: number; at: number }> = [
  { z: 0.085, at: 0 },
  { z: -0.085, at: 0.5 },
];
/** When in the cycle the left foot is squarely under the body (the middle of its time on the ground). */
const OVER_LEFT = DUTY / 2;
/** Settled down: how far the body sinks (its belly pressed flat on the ground), the hips riding up inside it to fold the legs. */
const SETTLE = 0.2;
const HIP_TUCK = 0.12;
/** The most it turns in one walk cycle (radians): its feet are close under it, so a couple of paddling steps turn it round. */
const TURN = 1.5;

function build(pose: Pose, frame: Frame): void {
  const { sit, phase } = pose;
  // How much of its stepping shows in the body and in how high the feet lift: all of it at a walk, a little more in
  // a hurry, and most of it when it is only paddling round on the spot.
  const walk = Math.min(1.25, Math.max(pose.walk, 0.8 * Math.min(1, Math.abs(pose.turn) / TURN)));
  /** How much of a hurry it is in, 0 at a walk to 1 at its quickest: it leans into it and holds its wings out. */
  const hurry = smooth(0.95, 1.2, pose.walk);
  const cycle = phase / (Math.PI * 2);
  const dangle = pose.dangle ?? 0;
  // On a trampoline (carry.ts): hips down into a crouch with the feet where they are, the body squashing and
  // stretching, wings out and feet tucked in the air, neck and tail following a beat behind.
  const b = pose.bounce ?? NO_POSE_BOUNCE;
  // A hop lifts all of it, feet too. Picked up or falling, it is placed by its hold instead (`rootOf`), and nothing is
  // pressed flat on a ground it isn't on.
  const root = rootOf(pose);
  const floor = floorOf(pose);
  // Waddling (the user found the first one stiff): the body rolls well over onto the planted foot and shifts over it,
  // swings its front toward the stepping side (the tail the other way), rises over each planted foot with a little
  // bounce as it lands, and rocks nose-down into each step. Every part is big enough to move a drawn pixel. A shake
  // rolls it quickly either way.
  const over = (cycle - OVER_LEFT) * Math.PI * 2;
  const roll = Math.cos(over) * 0.24 * walk + pose.shake;
  const shift = Math.cos(over) * 0.03 * walk;
  const twist = -Math.sin(over) * 0.21 * walk;
  const bob = ((0.5 + 0.5 * Math.cos(over * 2)) * 0.028 + Math.max(0, Math.sin(over * 2 - 0.5)) * 0.012) * walk;
  const rock = Math.sin(over * 2 + 0.6) * 0.035 * walk - 0.1 * hurry * walk;
  // Standing about: breathing (deeper asleep), swelling up from the belly by enough to lift its back and head a
  // drawn pixel.
  const breath = Math.sin((pose.time * Math.PI * 2) / 2.6) * Math.max(0, 1 - walk) * (1 + 0.6 * pose.doze);
  // Eating, it tips forward over its feet, tail up, and reaches down with its neck. Flapping, it rises onto its toes.
  // Petted, it sinks a drawn pixel further into its rest as it settles into it.
  const body = chain(
    translate(0, bob - SETTLE * sit + 0.025 * pose.flap - b.crouch - 0.02 * pose.pet, shift),
    translate(HIP_X, HIP_Y, 0),
    rotateZ(-0.4 * pose.eat + rock + 0.12 * pose.flap),
    translate(-HIP_X, -HIP_Y, 0),
    translate(0, BODY_Y - 0.12, 0),
    rotateX(roll),
    rotateY(twist),
    translate(0, BELLY - BODY_Y + 0.12, 0),
    scale(1 + 0.25 * b.squash, (1 + 0.03 * breath) * (1 - 0.04 * sit) * (1 - b.squash), (1 + 0.012 * breath) * (1 + 0.05 * sit) * (1 + 0.6 * b.squash)),
    translate(0, -BELLY, 0),
  );
  const torso = chain(root, body);
  frame.emit(BODY, torso, floor);
  // The tail swings with every step, a beat behind the body; it wags on a twitch, in a shake and all the while it is
  // petted, and cocks up flapping.
  // Petted, the wag is slow and contented (a quick one only on a twitch), the tail lowering as it relaxes; on the
  // trampoline it flops down as it lands and cocks up in the air.
  const wag =
    Math.sin(over - 0.7) * 0.5 * walk + Math.sin(pose.time * 30) * 0.5 * pose.twitch + Math.sin(pose.time * 5) * 0.3 * pose.pet * (1 - pose.twitch) + pose.shake * 3;
  frame.emit(TAIL, chain(torso, translate(TAIL_AT[0], TAIL_AT[1], TAIL_AT[2]), rotateY(wag), rotateZ(-0.12 * pose.pet + 0.25 * pose.flap - 0.45 * b.flop)));
  // Wings: folded; lifted a little off the body when it is petted, twitches, shakes or hurries; raised up over its
  // back in a stretch (seen from the side, a wing only held out sideways is lost against the body); and beaten up
  // over its back and down again in a flap.
  const beat = pose.flap * (0.5 + 0.5 * Math.sin(pose.time * 26));
  const fluff =
    0.3 * pose.pet +
    0.35 * pose.twitch * (0.5 + 0.5 * Math.sin(pose.time * 30)) +
    2 * Math.abs(pose.shake) +
    0.22 * hurry * walk * (0.6 + 0.4 * Math.sin(over * 2)) +
    0.35 * b.air;
  /** How far the wings are raised about the shoulder, near the top of the body, radians: spread a bit in a bounce. */
  const raise = 2.3 * pose.stretch + 2.7 * beat + 0.9 * b.air;
  for (const side of [1, -1]) {
    frame.emit(
      WING_MESH,
      chain(
        torso,
        translate(SHOULDER[0], SHOULDER[1], SHOULDER[2] * side),
        rotateX(-raise * side),
        rotateZ(-0.3 * pose.stretch),
        translate(-SHOULDER[0], -SHOULDER[1], -SHOULDER[2] * side),
        translate(WING_AT[0], WING_AT[1] + 0.06, (WING_AT[2] - 0.012) * side),
        rotateX(-(WING_LEAN + fluff) * side),
        translate(0, -0.06, 0),
      ),
    );
  }

  // The neck bobs a little with each step, a beat behind the body (a small bob, not a pump: the user found a bigger
  // one "a bit much"), sinks into the shoulders when it settles, and stretches down to eat. Asleep, it draws back and
  // the head turns round to rest on the back, bill tucked in; preening, it turns round to its wing the same way, head
  // up. Stretching, it reaches up tall.
  // On the trampoline the neck dips forward a beat after the body lands.
  const lean =
    NECK_ANGLE - Math.cos(over * 2 - 0.9) * 0.07 * walk + 0.1 * sit + 0.12 * pose.pet - 1.2 * pose.eat + 0.3 * pose.doze + 0.22 * pose.preen + 0.28 * pose.stretch + 0.15 * pose.flap - 0.3 * b.headDip;
  const shorten = (1 - 0.18 * sit - 0.22 * pose.doze - 0.1 * pose.preen) * (1 + 0.16 * pose.stretch);
  const reach = NECK_LENGTH * shorten;
  frame.emit(NECK, chain(torso, translate(NECK_BASE[0], NECK_BASE[1], NECK_BASE[2]), rotateZ(lean), scale(shorten, 1, 1)));
  // The head nods a touch after the neck, and stays level while the body rolls (or tips) under it.
  const thrust = Math.sin(over * 2 - 1.3) * 0.012 * walk;
  const dip = -Math.cos(over * 2 - 1.1) * 0.006 * walk;
  const head = chain(
    torso,
    translate(NECK_BASE[0] + Math.cos(lean) * reach + thrust, NECK_BASE[1] + Math.sin(lean) * reach + 0.015 + dip, 0),
    rotateY(pose.headYaw - twist - 2.5 * pose.doze - 2.3 * pose.preen),
    rotateX(-(roll - pose.shake) * 0.85 + pose.shake * 0.6 + pose.tilt),
    rotateZ(pose.headPitch - rock * 0.8 - 0.15 * pose.doze - 0.35 * pose.preen + 0.5 * pose.yawn + 0.25 * pose.stretch - 0.2 * b.headDip),
  );
  frame.emit(HEAD, head);
  // The bill opens to quack, to yawn, a little in a stretch, and nibbles while it preens.
  const open = Math.max(pose.call, pose.yawn, 0.35 * pose.stretch, pose.preen * (0.25 + 0.25 * Math.sin(pose.time * 22)));
  frame.emit(BILL_UPPER, chain(head, translate(JAW_AT[0], JAW_AT[1], 0), rotateZ(0.08 * open), translate(-JAW_AT[0], -JAW_AT[1], 0)));
  frame.emit(BILL_LOWER, chain(head, translate(JAW_AT[0], JAW_AT[1], 0), rotateZ(-0.55 * open)));
  // A seasonal hat (hats.ts) on the crown, tipped back a little; not while its head is tucked onto its back asleep. Its
  // top moves like cloth (`hatFeel`) and only a little: the waddle already rocks the head.
  pose.hatBase = null;
  if (pose.hat && pose.doze < 0.35) emitHat(frame, pose, head, [-0.01, 0.105, 0], 0.22, 0.72, 0.4);
  // A shut eye stays a line one drawn pixel thick. Yawning, it screws its eyes shut.
  // Happy on the trampoline it squints, and on its biggest bounce its eyes are "^".
  const lid = Math.max(0.34, pose.eyes * (1 - 0.8 * pose.yawn) * (1 - 0.6 * Math.min(1, 2 * b.joy)));
  for (const [eye, happy, side] of [[EYE_L, HAPPY_L, 1], [EYE_R, HAPPY_R, -1]] as const) {
    // Not the far eye when its back is to you (it showed past the head as a sliver).
    if (towardCamera(head, [Math.sin(EYE_TURN), 0, Math.cos(EYE_TURN) * side]) < EYE_HIDDEN_BELOW) continue;
    if (b.joy > 0.5) {
      frame.emit(happy, head);
      continue;
    }
    frame.emit(eye, chain(head, translate(EYE_AT[0], EYE_AT[1], EYE_AT[2] * side), scale(1, lid, 1), translate(-EYE_AT[0], -EYE_AT[1], -EYE_AT[2] * side)));
  }

  // Legs: the life of the walk (the user: "the legs are so stiff"). Each foot goes where the walk says and the leg
  // bends to reach it; the hips ride low enough that a planted leg is always a little bent, and gives as the body
  // rolls over it. Lifting, the foot comes up steeply while still behind, so the leg folds at the joint, then swings
  // forward and unfolds as it reaches; toes trail as it leaves the ground, turn in a little on the swing (a paddle) and
  // come up to land heel first, then the foot rolls flat. Planted feet stay where they are. Settled, the legs fold
  // away under the body.
  for (const leg of LEGS) {
    const hip = transformPoint(body, [HIP_X, HIP_Y + HIP_TUCK * sit, leg.z]);
    const step = footStep(cycle - leg.at, DUTY);
    const stride = Math.min(1.15, pose.walk);
    const swing = step.lift > 0 ? Math.acos(Math.max(-1, Math.min(1, -step.x))) / Math.PI : 0;
    // Up early and steeply (the fold), and down onto the heel at the end.
    const rise = step.lift > 0 ? Math.sin(Math.PI * Math.pow(swing, 0.7)) : 0;
    // On the trampoline its feet reach down as it leaves the bed and for it as it comes back, and in the air they
    // tuck up and trail back happily, a little apart.
    const ahead: Vec3 = [
      HIP_X + 0.01 + REACH * step.x * stride + 0.05 * sit - 0.05 * b.air,
      ANKLE + LIFT * (1 + 0.3 * hurry) * rise * walk - b.reach + 0.05 * b.air,
      leg.z * (1.1 + 0.3 * b.air),
    ];
    // Turning, the feet paddle round: a planted one stays put while the body comes round over it.
    const { foot, yaw } = turnedFoot(ahead, 0, step.x, pose.turn, DUTY);
    let pitch: number;
    let toe: number;
    if (step.lift > 0) {
      // Swinging: toes hanging down behind at first, then up ahead, ready to land heel first.
      pitch = -0.55 * Math.sin(Math.PI * Math.min(1, swing * 1.4)) - 0.3 * (1 - swing) + 0.3 * smooth(0.55, 1, swing);
      const mid = Math.sin(Math.PI * swing);
      toe = Math.sign(leg.z) * (0.22 * mid - 0.14 * (1 - mid));
    } else {
      // Planted: landing on its heel it rolls onto the whole foot, and the heel comes up again as it pushes off.
      const along = (1 - step.x) / 2;
      pitch = 0.3 * (1 - smooth(0, 0.18, along)) - 0.3 * smooth(0.78, 1, along);
      toe = -Math.sign(leg.z) * 0.14;
    }
    // Off the ground its legs hang and paddle slowly in the air, each on its own beat, webbed toes hanging down.
    const tilt = pose.hold?.tilt ?? 0;
    const hung = dangle > 0 ? mixVec(foot, hangingFoot(hip, (UPPER + LOWER) * 0.92, tilt, pose.time, leg.at + 0.2, pose.paddle ?? 0), dangle) : foot;
    // Reaching or tucked on the trampoline, its webbed toes point down a little.
    const footPitch = pitch * walk * (1 - dangle) + (-tilt - 0.7) * dangle - 2 * b.reach - 0.4 * b.air;
    const parts = legMatrices(root, hip, solveLeg(hip, hung, UPPER, LOWER, -1), UPPER, LOWER, footPitch, (yaw + toe * walk) * (1 - dangle));
    frame.emit(THIGH, parts.upper, floor);
    frame.emit(SHANK, parts.lower, floor);
    frame.emit(FOOT, parts.foot, floor);
  }
}

// What it eats: a worm that comes up out of the edge and wriggles. Its own colours.
const WORM: Treat = {
  frames: [
    [".pp..", ".pP..", "..pp.", "..pP.", ".pp..", ".pP..", "..pp."],
    ["..pp.", "..pP.", ".pp..", ".pP..", "..pp.", "..pP.", ".pp.."],
  ],
  colors: { p: "#f08fa0", P: "#c9647a" },
};

export const duck: Animal = {
  build,
  treat: WORM,
  mouth: 0.6,
  // Its head and bill are ahead of its middle (measured 2026-12-11: about 2 and 2.6 CSS px at 71 px a unit). It
  // doesn't sit up.
  centre: { stand: 0.027, sit: 0.027, loaf: 0.036 },
  napChance: 0.2,
  stride: (2 * REACH) / DUTY,
  cadence: 1.6,
  walkYaw: 0.42,
  frontYaw: 0.95,
  awayYaw: 1.0,
  turn: TURN,
  headSpeed: 8.5,
  headRange: 0.9,
  settleChance: 0.45,
  sitChance: 0,
  propChance: 0,
  twitchEvery: [3, 7],
  twitchFor: 0.6,
  halfWidth: 0.42,
  height: 0.8,
  call: "quack",
  acts: { yawn: 0.5, stretch: 0.9, tilt: 1, shake: 1, hop: 0.25, preen: 1.4, flap: 0.8 },
  hatFeel: CLOTH,
  // Held by the middle of its back, between the wings: it hangs level, tail a touch down.
  grip: [-0.03, 0.57, 0],
  holdTilt: 0.03,
  core: [-0.03, 0.38, 0],
};
