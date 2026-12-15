/**
 * The user's profile (Settings → Profile), persisted in DATA_DIR/user-profile.json: their name, their time zone and
 * clock, and how they'd like agents to talk to them. All of it reaches the system prompt (or, for the time zone, the
 * turn's clock), so it only changes when the user changes it and the prompt stays stable between turns.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { backgroundLine, ROLE_MAX } from "@rye/shared";
import { DATA_DIR } from "../config.js";

export const USER_NAME_MAX = 60;
export const TONE_NOTE_MAX = 300;
export { ROLE_MAX };

/** One line of plain text: control characters and runs of whitespace become single spaces. */
export function cleanUserName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

/** Whether the runtime knows this IANA time zone ("Europe/London"). */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const TIME_FORMATS = ["auto", "12h", "24h"] as const;
export type TimeFormat = (typeof TIME_FORMATS)[number];

/** How agents talk to the user: a preset, plus an optional note in the user's own words. */
export const TONES = ["default", "concise", "detailed", "friendly", "formal"] as const;
export type Tone = (typeof TONES)[number];

const TONE_LINES: Record<Tone, string> = {
  default: "",
  concise: "The user prefers short, direct answers: lead with the answer, skip preamble, and keep explanations brief unless they ask for more.",
  detailed: "The user likes thorough answers: explain your reasoning and include the relevant detail and caveats.",
  friendly: "Talk to the user in a warm, conversational tone.",
  formal: "Talk to the user in a formal, professional tone.",
};

export const UserProfileSchema = z.object({
  name: z
    .string()
    .transform(cleanUserName)
    .pipe(z.string().max(USER_NAME_MAX, `Keep the name to ${USER_NAME_MAX} characters or fewer`))
    .default(""),
  /** An IANA time zone, or "" for the computer's own. */
  timeZone: z
    .string()
    .trim()
    .refine((z) => z === "" || isTimeZone(z), "Pick a time zone from the list")
    .default(""),
  timeFormat: z.enum(TIME_FORMATS).default("auto"),
  tone: z.enum(TONES).default("default"),
  /** Anything else about how agents should talk to the user, in their words; one paragraph. */
  toneNote: z
    .string()
    .transform((v) => v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").replace(/\s*\n\s*/g, " ").trim())
    .pipe(z.string().max(TONE_NOTE_MAX, `Keep it to ${TONE_NOTE_MAX} characters or fewer`))
    .default(""),
  /** What the user does ("Data analyst", or their own words), one line (setup's About you, onboarding.md §5.13). */
  role: z
    .string()
    .transform(cleanUserName)
    .pipe(z.string().max(ROLE_MAX, `Keep it to ${ROLE_MAX} characters or fewer`))
    .default(""),
  /** How technical the user is: "" for not said. */
  background: z.enum(["", "code", "sql", "none"]).default(""),
});

export type UserProfile = z.infer<typeof UserProfileSchema>;

export const EMPTY_PROFILE: UserProfile = { name: "", timeZone: "", timeFormat: "auto", tone: "default", toneNote: "", role: "", background: "" };

// The sentence about role and background is shared with the web app, which shows it under setup's About you.
export { backgroundLine };

export const USER_PROFILE_FILE = join(DATA_DIR, "user-profile.json");

/** The saved profile, or an empty one when the file is missing or unreadable. Fields saved before they existed default. */
export function readUserProfile(filePath = USER_PROFILE_FILE): UserProfile {
  try {
    if (!existsSync(filePath)) return { ...EMPTY_PROFILE };
    const parsed = UserProfileSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
    return parsed.success ? parsed.data : { ...EMPTY_PROFILE };
  } catch {
    return { ...EMPTY_PROFILE };
  }
}

/** Saves `patch` over the current profile. Throws a ZodError when it doesn't validate. */
export function writeUserProfile(patch: Partial<UserProfile>, filePath = USER_PROFILE_FILE): UserProfile {
  const next = UserProfileSchema.parse({ ...readUserProfile(filePath), ...patch });
  mkdirSync(dirname(filePath), { recursive: true });
  // Written beside it and renamed, so a crash mid-write can't leave a half-written file.
  const temp = `${filePath}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2), "utf8");
  renameSync(temp, filePath);
  return next;
}

/**
 * The system prompt's lines about the user: their name, how they'd like to be talked to, and how they write times.
 * "" when nothing is set. Every agent gets them, so a persona speaks to the user the way they asked too.
 */
export function userPromptLine(profile: Partial<UserProfile>): string {
  const lines: string[] = [];
  const name = cleanUserName(profile.name ?? "").slice(0, USER_NAME_MAX);
  if (name) lines.push(`The user's name is ${name}.`);
  const background = backgroundLine(profile);
  if (background) lines.push(background);
  const tone = TONE_LINES[(profile.tone ?? "default") as Tone] ?? "";
  if (tone) lines.push(tone);
  const note = (profile.toneNote ?? "").replace(/\s+/g, " ").trim().slice(0, TONE_NOTE_MAX);
  if (note) lines.push(`How the user wants you to talk to them, in their words: "${note.replace(/"/g, "'")}"`);
  if (profile.timeFormat === "24h") lines.push("Write times in 24-hour form (14:30).");
  if (profile.timeFormat === "12h") lines.push("Write times in 12-hour form with am/pm (2:30 pm).");
  return lines.join(" ");
}

/** The time zone the agent's clock and the user's times are in: the profile's, else the computer's. */
export function userTimeZone(profile: Partial<UserProfile>): string {
  const zone = (profile.timeZone ?? "").trim();
  return zone && isTimeZone(zone) ? zone : Intl.DateTimeFormat().resolvedOptions().timeZone;
}
