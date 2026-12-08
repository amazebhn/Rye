/**
 * The duck: a white farm duck in the capybara's style and from the same parts (toon.ts): a boat of a body with an
 * upturned tail, a short neck, a round head with a flat orange bill, folded wings, feathered thighs over short orange
 * legs and webbed feet. It waddles: two legs, the body rolling over whichever foot is down, the tail swinging, the
 * head thrusting forward with each step.
 */

import {
  chain,
  disc,
  footStep,
  hanging,
  hex,
  legMatrices,
  loft,
  mix,
  place,
  rotateX,
  rotateY,
  rotateZ,
  scale,
  smooth,
  solid,
  solveLeg,
  transformPoint,
  translate,
  turnedFoot,
  type Animal,
  type Frame,
  type Pose,
  type Treat,
  type Vec3,
} from "./toon";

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
const EYE_L = place(disc(0.047, 0.047, 0.014, EYE, 8), chain(translate(EYE_AT[0], EYE_AT[1], EYE_AT[2]), rotateY(-Math.PI / 2 + 0.25)));
const EYE_R = place(disc(0.047, 0.047, 0.014, EYE, 8), chain(translate(EYE_AT[0], EYE_AT[1], -EYE_AT[2]), rotateY(Math.PI / 2 - 0.25)));

// A leg: a feathered thigh from the hip to the joint (which points backward, as a bird's does), an orange shank, and
// a flat webbed foot kept level.
const UPPER = 0.09;
const LOWER = 0.085;
const ANKLE = 0.022;
const HIP_Y = ANKLE + UPPER + LOWER - 0.01;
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
    { x: -0.01, y: 0, ry: 0.027, rz: 0.027 },
    { x: LOWER + 0.01, y: 0, ry: 0.025, rz: 0.025 },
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
const REACH = 0.06;
const LIFT = 0.055;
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
  const cycle = phase / (Math.PI * 2);
  const root = rotateY(pose.yaw);
  // Waddling: the body rolls and shifts over the planted foot, twists so the stepping side leads (the tail swings the
  // other way), and rises over each planted foot.
  const over = (cycle - OVER_LEFT) * Math.PI * 2;
  const roll = Math.cos(over) * 0.17 * walk;
  const shift = Math.cos(over) * 0.022 * walk;
  const twist = -Math.sin(over) * 0.14 * walk;
  const bob = (0.5 + 0.5 * Math.cos(over * 2)) * 0.024 * walk;
  // Standing about: breathing (deeper asleep), swelling up from the belly by enough to lift its back and head a
  // drawn pixel.
  const breath = Math.sin((pose.time * Math.PI * 2) / 2.6) * Math.max(0, 1 - walk) * (1 + 0.6 * pose.doze);
  // Eating, it tips forward over its feet, tail up, and reaches down with its neck.
  const body = chain(
    translate(0, bob - SETTLE * sit, shift),
    translate(HIP_X, HIP_Y, 0),
    rotateZ(-0.4 * pose.eat),
    translate(-HIP_X, -HIP_Y, 0),
    translate(0, BODY_Y - 0.12, 0),
    rotateX(roll),
    rotateY(twist),
    translate(0, BELLY - BODY_Y + 0.12, 0),
    scale(1, (1 + 0.03 * breath) * (1 - 0.04 * sit), (1 + 0.012 * breath) * (1 + 0.05 * sit)),
    translate(0, -BELLY, 0),
  );
  const torso = chain(root, body);
  frame.emit(BODY, torso, 0);
  // The tail wags on a twitch, and all the while it is petted.
  const wag = Math.sin(pose.time * 30) * 0.5 * Math.max(pose.twitch, pose.pet * 0.7);
  frame.emit(TAIL, chain(torso, translate(TAIL_AT[0], TAIL_AT[1], TAIL_AT[2]), rotateY(wag), rotateZ(0.12 * pose.pet)));
  // Wings: folded, lifted a little off the body when it is petted or twitches.
  const fluff = 0.3 * pose.pet + 0.35 * pose.twitch * (0.5 + 0.5 * Math.sin(pose.time * 30));
  for (const side of [1, -1]) {
    frame.emit(WING_MESH, chain(torso, translate(WING_AT[0], WING_AT[1] + 0.06, (WING_AT[2] - 0.012) * side), rotateX(-(WING_LEAN + fluff) * side), translate(0, -0.06, 0)));
  }

  // The neck thrusts forward and back with each step, sinks into the shoulders when it settles, and stretches down
  // to eat. Asleep, it draws back and the head turns round to rest on the back, bill tucked in.
  const lean = NECK_ANGLE - Math.cos(over * 2) * 0.15 * walk + 0.1 * sit + 0.12 * pose.pet - 1.2 * pose.eat + 0.3 * pose.doze;
  const shorten = 1 - 0.18 * sit - 0.22 * pose.doze;
  const reach = NECK_LENGTH * shorten;
  frame.emit(NECK, chain(torso, translate(NECK_BASE[0], NECK_BASE[1], NECK_BASE[2]), rotateZ(lean), scale(shorten, 1, 1)));
  // The head stays level while the body rolls (or tips) under it.
  const head = chain(
    torso,
    translate(NECK_BASE[0] + Math.cos(lean) * reach, NECK_BASE[1] + Math.sin(lean) * reach + 0.015, 0),
    rotateY(pose.headYaw - twist - 2.5 * pose.doze),
    rotateX(-roll * 0.85),
    rotateZ(pose.headPitch - 0.15 * pose.doze),
  );
  frame.emit(HEAD, head);
  frame.emit(BILL_UPPER, chain(head, translate(JAW_AT[0], JAW_AT[1], 0), rotateZ(0.08 * pose.call), translate(-JAW_AT[0], -JAW_AT[1], 0)));
  frame.emit(BILL_LOWER, chain(head, translate(JAW_AT[0], JAW_AT[1], 0), rotateZ(-0.55 * pose.call)));
  // A shut eye stays a line one drawn pixel thick.
  const lid = Math.max(0.34, pose.eyes);
  for (const [eye, side] of [[EYE_L, 1], [EYE_R, -1]] as const) {
    frame.emit(eye, chain(head, translate(EYE_AT[0], EYE_AT[1], EYE_AT[2] * side), scale(1, lid, 1), translate(-EYE_AT[0], -EYE_AT[1], -EYE_AT[2] * side)));
  }

  // Legs: each foot goes where the walk says and the leg bends to reach it; settled, they fold away under the body.
  for (const leg of LEGS) {
    const hip = transformPoint(body, [HIP_X, HIP_Y + HIP_TUCK * sit, leg.z]);
    const step = footStep(cycle - leg.at, DUTY);
    const stride = Math.min(1.15, pose.walk);
    const ahead: Vec3 = [HIP_X + 0.01 + REACH * step.x * stride + 0.05 * sit, ANKLE + LIFT * step.lift * walk, leg.z * 1.1];
    // Turning, the feet paddle round: a planted one stays put while the body comes round over it.
    const { foot, yaw } = turnedFoot(ahead, 0, step.x, pose.turn, DUTY);
    // A lifted foot trails its toes.
    const parts = legMatrices(root, hip, solveLeg(hip, foot, UPPER, LOWER, -1), UPPER, LOWER, -0.5 * step.lift * walk, yaw);
    frame.emit(THIGH, parts.upper, 0);
    frame.emit(SHANK, parts.lower, 0);
    frame.emit(FOOT, parts.foot, 0);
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
  napChance: 0.2,
  stride: (2 * REACH) / DUTY,
  cadence: 1.6,
  walkYaw: 0.42,
  frontYaw: 0.95,
  awayYaw: 1.0,
  turn: TURN,
  headSpeed: 14,
  headRange: 0.9,
  settleChance: 0.45,
  sitChance: 0,
  propChance: 0,
  twitchEvery: [3, 7],
  twitchFor: 0.6,
  halfWidth: 0.42,
  height: 0.8,
  call: "quack",
};
