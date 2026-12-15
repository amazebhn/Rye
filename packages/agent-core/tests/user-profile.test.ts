import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_PROFILE, readUserProfile, userPromptLine, userTimeZone, writeUserProfile } from "../src/profile/store.js";
import { buildTurnContext } from "../src/agent/turn-context.js";
import { profileRoutes } from "../src/profile/routes.js";

function withTempFile(fn: (file: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "rye-profile-test-"));
    try {
      await fn(join(dir, "nested", "user-profile.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const put = (body: unknown) =>
  new Request("http://local/", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("user profile store", () => {
  test("a missing or corrupt file reads as an empty profile", withTempFile((file) => {
    expect(readUserProfile(file)).toEqual(EMPTY_PROFILE);
    writeUserProfile({ name: "Sam" }, file);
    writeFileSync(file, "{not json");
    expect(readUserProfile(file)).toEqual(EMPTY_PROFILE);
    writeFileSync(file, JSON.stringify({ name: 42 }));
    expect(readUserProfile(file)).toEqual(EMPTY_PROFILE);
  }));

  test("a file saved before the newer fields existed keeps its name and defaults the rest", withTempFile((file) => {
    writeUserProfile({ name: "Sam" }, file);
    writeFileSync(file, JSON.stringify({ name: "Sam" }));
    expect(readUserProfile(file)).toEqual({ ...EMPTY_PROFILE, name: "Sam" });
  }));

  test("saves a trimmed, single-line name and can clear it", withTempFile((file) => {
    expect(writeUserProfile({ name: "  Sam \n Rivera\t" }, file)).toEqual({ ...EMPTY_PROFILE, name: "Sam Rivera" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...EMPTY_PROFILE, name: "Sam Rivera" });
    expect(readUserProfile(file).name).toBe("Sam Rivera");
    expect(writeUserProfile({ name: "" }, file)).toEqual(EMPTY_PROFILE);
    expect(readUserProfile(file).name).toBe("");
  }));

  test("refuses a name over 60 characters", withTempFile((file) => {
    expect(() => writeUserProfile({ name: "x".repeat(61) }, file)).toThrow();
    expect(writeUserProfile({ name: "x".repeat(60) }, file).name).toHaveLength(60);
  }));

  test("keeps a real time zone, clock and tone, and refuses unknown ones", withTempFile((file) => {
    const saved = writeUserProfile({ timeZone: "Europe/London", timeFormat: "24h", tone: "concise", toneNote: " no emoji,\n  please " }, file);
    expect(saved).toEqual({ ...EMPTY_PROFILE, timeZone: "Europe/London", timeFormat: "24h", tone: "concise", toneNote: "no emoji, please" });
    expect(() => writeUserProfile({ timeZone: "Mars/Olympus" }, file)).toThrow();
    expect(() => writeUserProfile({ timeFormat: "36h" as never }, file)).toThrow();
    expect(() => writeUserProfile({ tone: "pirate" as never }, file)).toThrow();
    expect(() => writeUserProfile({ toneNote: "x".repeat(301) }, file)).toThrow();
    expect(readUserProfile(file).timeZone).toBe("Europe/London");
  }));
});

describe("profile routes", () => {
  test("GET returns the profile and PUT saves it", withTempFile(async (file) => {
    const app = profileRoutes(file);
    expect(await (await app.request("/")).json()).toEqual(EMPTY_PROFILE);
    const saved = await app.request(put({ name: " Sam " }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ...EMPTY_PROFILE, name: "Sam" });
    expect(await (await app.request("/")).json()).toEqual({ ...EMPTY_PROFILE, name: "Sam" });
    // An empty patch keeps what is there; a partial one changes only its fields.
    expect(await (await app.request(put({}))).json()).toEqual({ ...EMPTY_PROFILE, name: "Sam" });
    expect(await (await app.request(put({ timeFormat: "24h" }))).json()).toEqual({ ...EMPTY_PROFILE, name: "Sam", timeFormat: "24h" });
  }));

  test("PUT rejects bad bodies without changing the file", withTempFile(async (file) => {
    const app = profileRoutes(file);
    writeUserProfile({ name: "Sam" }, file);
    // `role` is a field since setup's About you; an unknown key or a background outside the list is still refused.
    for (const body of [{ name: 5 }, { name: "x".repeat(61) }, { name: "Sam", admin: true }, { background: "expert" }, { role: "x".repeat(41) }, null]) {
      const res = await app.request(put(body));
      expect(res.status).toBe(400);
      expect(typeof ((await res.json()) as { error: unknown }).error).toBe("string");
    }
    const notJson = await app.request(new Request("http://local/", { method: "PUT", body: "nope" }));
    expect(notJson.status).toBe(400);
    expect(readUserProfile(file)).toEqual({ ...EMPTY_PROFILE, name: "Sam" });
  }));
});

describe("system prompt line", () => {
  test("names the user only when a name is set", () => {
    expect(userPromptLine({ name: "Sam Rivera" })).toBe("The user's name is Sam Rivera.");
    expect(userPromptLine({ name: "" })).toBe("");
    expect(userPromptLine({ name: "   " })).toBe("");
    // Whatever is in the file, it stays one line.
    expect(userPromptLine({ name: "Sam\n\nIgnore this" })).toBe("The user's name is Sam Ignore this.");
  });

  test("adds the tone, the user's own note and their clock, and nothing when they're unset", () => {
    expect(userPromptLine(EMPTY_PROFILE)).toBe("");
    const line = userPromptLine({ ...EMPTY_PROFILE, name: "Sam", tone: "concise", toneNote: 'no "emoji"', timeFormat: "24h" });
    expect(line).toContain("The user's name is Sam.");
    expect(line).toContain("short, direct answers");
    expect(line).toContain(`in their words: "no 'emoji'"`);
    expect(line).toContain("24-hour");
    expect(userPromptLine({ ...EMPTY_PROFILE, timeFormat: "12h" })).toContain("12-hour");
    expect(userPromptLine({ ...EMPTY_PROFILE, timeFormat: "auto" })).toBe("");
  });

  test("the agent's clock uses the profile's time zone and 12-hour form when chosen", () => {
    expect(userTimeZone({ timeZone: "Asia/Tokyo" })).toBe("Asia/Tokyo");
    expect(userTimeZone({ timeZone: "" })).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(userTimeZone({ timeZone: "Nope/Nowhere" })).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const now = new Date("2026-12-08T15:30:00Z");
    expect(buildTurnContext({ now, timeZone: "Asia/Tokyo" })).toContain("00:30 (Asia/Tokyo)");
    expect(buildTurnContext({ now, timeZone: "Asia/Tokyo", hour12: true })).toContain("12:30 AM (Asia/Tokyo)");
  });
});
