/**
 * PII mode (docs/design/pii-mode.md §11): detectors, tokens, the vault, a chat's scope, the guard
 * round `models`, the settings and how each changes behaviour.
 *
 * All offline. No model, no harness, no Keychain: the vault's key comes from `memoryKeySource`,
 * model calls go to a function this file puts below the guard, and every file lives in a
 * `mkdtempSync` directory. The values are canaries: `canary.person@example.invalid`, the Visa test
 * number, `example.invalid` domains.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Context, Message, Model, Api } from "@earendil-works/pi-ai";
import { DEFAULT_PII_SETTINGS, defaultToolPolicy, mergePiiStats, piiMaskedLine, type PiiSettings } from "@rye/shared";
import { cardValid, compilePatterns, customPatternProblem, detect, ibanValid, ipv4Valid, ipv6Valid, luhnValid, phoneValid, resolveSpans, ssnValid, wholeValueKind, type DetectConfig } from "../src/pii/detectors.js";
import { StreamRestorer, formatToken, restoreText, scanTokens, type TokenLookup } from "../src/pii/tokens.js";
import { ChatVault, PiiVaultDb, VaultError, normaliseValue, worthMasking } from "../src/pii/vault.js";
import { defaultKeySource, fileKeySource, keychainAllowed, keychainKeySource, memoryKeySource } from "../src/pii/key.js";
import { PiiBlockedError, PiiScope, type ScopeConfig } from "../src/pii/scope.js";
import { BUILTIN_TOKEN_TYPES, PiiSettingsError, PiiSettingsStore, columnOverride, envDefaultOn, envSettingsKey, parsePiiSettings, patternsForEnv } from "../src/pii/settings.js";
import { getActiveEnv } from "../src/config.js";
import { PiiService, ambientScope, currentPiiScope, outboundToolNote, piiCut, piiForStorage, piiHistory, piiMasked, setPiiServiceForTests, setPiiToolGroups, testPiiService, toolPolicy, withPiiForSession, withPiiScope } from "../src/pii/service.js";
import { shrinkOldToolResults } from "../src/agent/trim.js";
import { applyRunEvent, startReply } from "@rye/shared";
import { cellSurfaces, classifyByName, classifyByValues, piiOnSqlDescribe, piiOnSqlRows } from "../src/pii/columns.js";
import { setModelTransportForTests } from "../src/pii/guard.js";
import { lastUserText, scriptedReply } from "../src/pii/fake-model.js";
import { models } from "../src/llm-provider.js";
import { formatTable } from "../src/results/query.js";
import { piiRoutes } from "../src/pii/routes.js";
import { runWithContext } from "../src/run-context.js";
import { isThisMachine } from "../src/embeddings/rerank.js";

const EMAIL = "canary.person@example.invalid";
const CARD = "4111 1111 1111 1111";
const IBAN = "GB82 WEST 1234 5698 7654 32";
const SSN = "123-45-6789";
const PHONE = "+1 202-555-0143";
const NAME = "Canary Persona";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rye-pii-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  setModelTransportForTests(null);
  setPiiServiceForTests(null);
  setPiiToolGroups(() => null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ALL: DetectConfig = { types: new Set(["email", "phone", "card", "iban", "ssn", "ip", "person", "address"]), dates: "off", custom: [] };
const found = (text: string, cfg: DetectConfig = ALL) => resolveSpans(detect(text, cfg)).map((s) => `${s.type}:${s.value}`);

function config(over: Partial<ScopeConfig> = {}): ScopeConfig {
  return {
    types: ALL.types,
    // One token per address, which most tests here read; "emails in parts" has its own tests.
    emailForm: "whole",
    dates: "off",
    custom: [],
    strictness: "block",
    maskLocalModels: false,
    toolPolicy: () => "local",
    knownTypes: BUILTIN_TOKEN_TYPES,
    ...over,
  };
}
const scopeWith = (over: Partial<ScopeConfig> = {}, prefix = "k7") => new PiiScope("s1", new ChatVault(prefix), config(over));

const HOSTED = { id: "sonnet", api: "claude-agent-sdk", provider: "claude" } as unknown as Model<Api>;
const LOCAL = { id: "llama3.1", api: "openai-completions", provider: "ollama" } as unknown as Model<Api>;
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const toolResult = (text: string, id = "c1", name = "sql_query_tool"): Message => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: 1 });

// ---------------------------------------------------------------------------

describe("detectors", () => {
  test("each pattern is found, with its check", () => {
    expect(found(`Write to ${EMAIL}.`)).toEqual([`EMAIL:${EMAIL}`]);
    expect(found(`card ${CARD} and 4111-1111-1111-1111`)).toEqual([`CARD:${CARD}`, "CARD:4111-1111-1111-1111"]);
    expect(found(`pay to ${IBAN}, thanks`)).toEqual([`IBAN:${IBAN}`]);
    expect(found(`SSN ${SSN}`)).toEqual([`SSN:${SSN}`]);
    expect(found(`call ${PHONE} or (202) 555-0143 or 202.555.0143`)).toEqual([`PHONE:${PHONE}`, "PHONE:(202) 555-0143", "PHONE:202.555.0143"]);
    expect(found("from 203.0.113.7 and 2001:db8::ff00:42:8329")).toEqual(["IP:203.0.113.7", "IP:2001:db8::ff00:42:8329"]);
  });

  test("what only looks like one is left alone", () => {
    for (const text of [
      "card 4111 1111 1111 1112", // fails Luhn
      "order 1234567890123456", // passes no network's prefix
      "IBAN GB82 WEST 1234 5698 7654 33", // fails mod 97
      "SSN 000-12-3456, 666-12-3456, 912-12-3456, 123-00-4567, 123-45-0000", // never issued
      "id 2025550143 and timestamp 1733650000", // ten bare digits are not a phone
      "at 12:30:45 on the 3rd", // a time is not IPv6
      "mac aa:bb:cc:dd:ee:ff", // nor is a MAC address
      "version 1.2.3.4.5 and 10.0.19041.1",
      "localhost is 127.0.0.1 or ::1, any is 0.0.0.0",
      "user@localhost and a@b",
      "2024-03-15 10:22:01", // dates are off by default
    ]) {
      expect(found(text)).toEqual([]);
    }
  });

  test("the checks themselves", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(cardValid("5500 0000 0000 0004")).toBe(true);
    expect(cardValid("0000 0000 0000 0000")).toBe(false);
    expect(ibanValid("DE89 3704 0044 0532 0130 00")).toBe(true);
    expect(ibanValid("DE89 3704 0044 0532 0130 01")).toBe(false);
    expect(ssnValid("123-45-6789")).toBe(true);
    expect(ssnValid("900-45-6789")).toBe(false);
    expect(ipv4Valid("192.168.1.20")).toBe(true);
    expect(ipv4Valid("256.1.1.1")).toBe(false);
    expect(ipv6Valid("fe80::1ff:fe23:4567:890a")).toBe(true);
    expect(ipv6Valid("::ffff:192.0.2.128")).toBe(true);
    expect(ipv6Valid("1:2:3")).toBe(false);
    expect(phoneValid("+44 20 7946 0958")).toBe(true);
    expect(phoneValid("(111) 555-0143")).toBe(false);
    expect(wholeValueKind(EMAIL)).toBe("email");
    expect(wholeValueKind(`mail ${EMAIL}`)).toBe(null);
    expect(wholeValueKind("4111111111111111")).toBe("card");
  });

  test("a type that is off is not looked for", () => {
    const cfg: DetectConfig = { ...ALL, types: new Set(["card"]) };
    expect(found(`${EMAIL} ${CARD} ${SSN} 203.0.113.7`, cfg)).toEqual([`CARD:${CARD}`]);
  });

  test("dates: every date keeps its year and loses its day", () => {
    const cfg: DetectConfig = { ...ALL, dates: "all" };
    expect(found("born 1990-03-15, seen 15/03/2024 and 2024-13-45", cfg)).toEqual(["DATE:03-15", "DATE:15/03"]);
  });

  test("custom patterns: compiled, named, and refused when they can't work", () => {
    const reserved = BUILTIN_TOKEN_TYPES;
    expect(customPatternProblem({ name: "Customer id", pattern: "CUS-\\d{6}" }, reserved)).toBe(null);
    expect(customPatternProblem({ name: "x", pattern: "a" }, reserved)).toContain("two letters");
    expect(customPatternProblem({ name: "Email", pattern: "a" }, reserved)).toContain("built-in");
    expect(customPatternProblem({ name: "Broken", pattern: "(" }, reserved)).toContain("regular expression");
    expect(customPatternProblem({ name: "Empty", pattern: "a*" }, reserved)).toContain("empty");
    const custom = compilePatterns([{ name: "Customer id", pattern: "cus-\\d{6}", ignoreCase: true }, { name: "Broken", pattern: "(" }], reserved);
    expect(custom.map((p) => p.type)).toEqual(["CUSTOMERID"]);
    expect(found("ticket for CUS-004211", { ...ALL, custom })).toEqual(["CUSTOMERID:CUS-004211"]);
  });
});

// ---------------------------------------------------------------------------

describe("tokens", () => {
  // As a chat's scope answers: its own issued tokens have values; its shape without a value is invented; the rest is text.
  const lookup: TokenLookup = (m) => {
    if (m.prefix !== "k7") return "foreign";
    if (m.n === 3 && m.type === "EMAIL") return { value: EMAIL };
    if (m.n === 12 && m.type === "PERSON") return { value: NAME };
    return m.bracketed || m.type === "EMAIL" || m.type === "PERSON" ? "invented" : "foreign";
  };

  test("a token is restored however the model mangled it", () => {
    for (const written of ["<EMAIL_k7_3>", "EMAIL_k7_3", "<<EMAIL_k7_3>>", "<email_K7_3>", "< EMAIL_k7_3 >", "<EMAIL _ k7 _ 3>", "<EMAIL_k7_3", "EMAIL_k7_3>", "<EMAIL_\nk7_3>"]) {
      expect(restoreText(`to ${written}, please`, lookup)).toBe(`to ${EMAIL}, please`);
    }
  });

  test("what is not this chat's token stays as written", () => {
    const invented: string[] = [];
    const same = (text: string) => expect(restoreText(text, lookup, (t) => invented.push(t))).toBe(text);
    same("<EMAIL_zz_3> belongs to another chat");
    same("line_no_3 and user_id_1 are identifiers");
    same("EMAIL_k7_3x is part of a longer name, so is xEMAIL_k7_3");
    same("<EMAIL_k7_1234567890> has a number no chat reaches");
    expect(invented).toEqual([]);
    // This chat's shape, never issued: left as written, and reported.
    same("<PERSON_k7_40> is nobody");
    same("<PERSON_k7_3> has the wrong type for its number");
    expect(invented).toEqual(["<PERSON_k7_40>", "<PERSON_k7_3>"]);
  });

  test("a comparison after a token keeps its operator", () => {
    expect(restoreText("WHERE a = '<EMAIL_k7_3>' AND n > 5", lookup)).toBe(`WHERE a = '${EMAIL}' AND n > 5`);
    expect(restoreText("x <EMAIL_k7_3> > 5", lookup)).toBe(`x ${EMAIL} > 5`);
  });

  test("streamed in any pieces, the text restores the same (every split point)", () => {
    const whole = `Hello <EMAIL_k7_3>, and EMAIL_k7_3 too; <<PERSON_k7_12>> then <EMAIL_k7_31> and <PERSON_zz_1>, the email_ is here: < EMAIL _ k7 _ 3 >. Last: <EMAIL_k7_3`;
    const want = restoreText(whole, lookup);
    expect(want).toContain(EMAIL);
    expect(want).not.toContain("<EMAIL_k7_3>");
    for (let i = 0; i <= whole.length; i++) {
      const r = new StreamRestorer(lookup);
      expect(r.push(whole.slice(0, i)) + r.push(whole.slice(i)) + r.flush()).toBe(want);
    }
    // One character at a time, and in runs of every length.
    for (let size = 1; size <= 9; size++) {
      const r = new StreamRestorer(lookup);
      let got = "";
      for (let i = 0; i < whole.length; i += size) got += r.push(whole.slice(i, i + size));
      expect(got + r.flush()).toBe(want);
    }
  });

  test("streamed in random pieces, random text restores the same", () => {
    // A small deterministic generator: the test must fail the same way twice.
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const pieces = ["<EMAIL_k7_3>", "EMAIL_k7_3", "<<PERSON_k7_12>>", "<", ">", "_", " ", "\n", "email", "k7", "3", "<PERSON_k7_", "12", "word ", "a<b", "x_y_1", "<EMAIL_zz_9>", "<EMAIL_k7_99>", "😀", "é"];
    for (let round = 0; round < 300; round++) {
      let text = "";
      for (let i = 0, n = 2 + rand(12); i < n; i++) text += pieces[rand(pieces.length)];
      const want = restoreText(text, lookup);
      const r = new StreamRestorer(lookup);
      let got = "";
      for (let at = 0; at < text.length; ) {
        const size = 1 + rand(6);
        got += r.push(text.slice(at, at + size));
        at += size;
      }
      expect(got + r.flush()).toBe(want);
    }
  });

  test("only the end that could still be a token is held back", () => {
    const r = new StreamRestorer(lookup);
    expect(r.push("The answer is 42. ")).toBe("The answer is 42. ");
    expect(r.push("See <EMA")).toBe("See ");
    expect(r.push("IL_k7_3> now")).toBe(`${EMAIL} `);
    expect(r.flush()).toBe("now");
  });

  test("scanning says where a token could still begin", () => {
    expect(scanTokens("plain words", true).matches).toEqual([]);
    expect(scanTokens("ends with <EMAIL_k7", false).settled).toBe("ends with ".length);
    expect(formatToken("EMAIL", "k7", 3)).toBe("<EMAIL_k7_3>");
  });
});

// ---------------------------------------------------------------------------

describe("the vault", () => {
  test("values are encrypted at rest, and come back with the same tokens", () => {
    const dir = tempDir();
    const path = join(dir, "pii-vault.db");
    const key = memoryKeySource();
    const db = PiiVaultDb.open(path, key);
    const row = db.ensureSession("chat-1");
    const vault = new ChatVault(row.prefix, [], row.nextN, { append: (e, n) => db.append("chat-1", e, n) });
    const email = vault.entryFor("EMAIL", EMAIL, "pattern");
    const card = vault.entryFor("CARD", CARD, "pattern");
    vault.reserve("PERSON", 7);
    vault.flush();
    expect(email.token).toBe(`<EMAIL_${row.prefix}_1>`);
    expect(card.token).toBe(`<CARD_${row.prefix}_2>`);
    db.close();

    // Nothing readable in any file the vault wrote.
    for (const file of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, file)).toString("latin1");
      expect(bytes).not.toContain(EMAIL);
      expect(bytes).not.toContain("4111");
      expect(bytes).not.toContain("canary");
    }

    const again = PiiVaultDb.open(path, key);
    const stored = again.session("chat-1")!;
    const reopened = new ChatVault(stored.prefix, again.entries("chat-1"), stored.nextN);
    // The same value, written another way, is the same token; numbers are never reused.
    expect(reopened.entryFor("EMAIL", EMAIL.toUpperCase(), "pattern").token).toBe(email.token);
    expect(reopened.entryFor("CARD", "4111111111111111", "pattern").token).toBe(card.token);
    expect(reopened.get(7)?.value).toBe(null);
    expect(reopened.entryFor("PHONE", PHONE, "pattern").n).toBe(8);
    expect(again.valueCount("chat-1")).toBe(2);
    again.forget("chat-1");
    expect(again.session("chat-1")).toBe(null);
    expect(again.entries("chat-1")).toEqual([]);
    again.close();
  });

  test("a vault opened with another key refuses, rather than returning rubbish", () => {
    const path = join(tempDir(), "pii-vault.db");
    PiiVaultDb.open(path, memoryKeySource()).close();
    expect(() => PiiVaultDb.open(path, memoryKeySource())).toThrow(VaultError);
  });

  test("tokens of different chats don't collide or link", () => {
    const db = PiiVaultDb.open(join(tempDir(), "pii-vault.db"), memoryKeySource());
    const a = db.ensureSession("a");
    const b = db.ensureSession("b");
    expect(a.prefix).toMatch(/^[a-z][a-z0-9]$/);
    db.setEnabled("a", true);
    db.setEnabled("b", null);
    expect(db.session("a")?.enabled).toBe(true);
    expect(db.session("b")?.enabled).toBe(null);
    db.close();
  });

  test("how values are compared, and which are worth a token", () => {
    expect(normaliseValue("EMAIL", "Canary.Person@Example.INVALID")).toBe(EMAIL);
    expect(normaliseValue("CARD", "4111-1111-1111-1111")).toBe("4111111111111111");
    expect(normaliseValue("PHONE", "+1 (202) 555-0143")).toBe("+12025550143");
    expect(normaliseValue("PERSON", "Canary Persona")).toBe("Canary Persona");
    for (const v of ["", " ", "x", "N/A", "null", "unknown", "42", "1234", "--"]) expect(worthMasking(v)).toBe(false);
    for (const v of ["Li", "Canary Persona", "12345", "12 Canary Street"]) expect(worthMasking(v)).toBe(true);
  });

  test("known values are matched whole, on word boundaries", () => {
    const vault = new ChatVault("k7");
    vault.entryFor("PERSON", NAME, "column");
    vault.entryFor("PERSON", "Will", "column");
    vault.entryFor("PHONE", "202-555-0143", "column");
    const hits = (text: string) => vault.findKnown(text).map((s) => s.value);
    expect(hits(`ask ${NAME} or canary persona, not Canary Personas`)).toEqual([NAME, "canary persona"]);
    // A short word only in its own case: the customer "Will", not the verb.
    expect(hits("Will said he will; Willow won't")).toEqual(["Will"]);
    // The same digits with other separators.
    expect(hits("call 2025550143 or (202) 555 0143")).toEqual(["2025550143", "(202) 555 0143"]);
  });
});

describe("the vault's key", () => {
  test("never the Keychain under bun test, or when switched off, or off macOS", () => {
    expect(process.env.NODE_ENV).toBe("test");
    expect(keychainAllowed()).toBe(false);
    expect(keychainAllowed({ NODE_ENV: "production", RYE_PII_KEYCHAIN: "0" }, "darwin")).toBe(false);
    expect(keychainAllowed({ NODE_ENV: "production" }, "linux")).toBe(false);
    // So the default source here is the key file.
    const dir = tempDir();
    const source = defaultKeySource(dir);
    expect(source.kind).toBe("file");
    PiiVaultDb.open(join(dir, "pii-vault.db"), source).close();
    const keyFile = join(dir, "pii-vault.key");
    expect(existsSync(keyFile)).toBe(true);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(fileKeySource(keyFile).load()?.length).toBe(32);
  });

  test("the Keychain source talks to `security` without putting the key in an argument list", () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    let stored: string | null = null;
    const source = keychainKeySource('/tmp/data "dir"', (args, input) => {
      calls.push({ args, input });
      if (args[0] === "find-generic-password") return stored === null ? { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." } : { status: 0, stdout: `${stored}\n`, stderr: "" };
      stored = /-w ([0-9a-f]+)\n$/.exec(input ?? "")?.[1] ?? null;
      return { status: 0, stdout: "", stderr: "" };
    });
    expect(source.load()).toBe(null);
    const key = Buffer.alloc(32, 7);
    source.store(key);
    expect(source.load()?.equals(key)).toBe(true);
    const write = calls.find((c) => c.args[0] === "-i")!;
    expect(write.args).toEqual(["-i"]);
    expect(write.input).toContain('-a "/tmp/data \\"dir\\""');
    expect(calls.every((c) => !c.args.join(" ").includes(key.toString("hex")))).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe("a chat's scope", () => {
  test("tokenizing is typed, sequential, repeatable, and leaves tokenized text alone", () => {
    const scope = scopeWith();
    const text = `Mail ${EMAIL} about card ${CARD}; again ${EMAIL}.`;
    const once = scope.tokenize(text);
    expect(once).toBe("Mail <EMAIL_k7_1> about card <CARD_k7_2>; again <EMAIL_k7_1>.");
    expect(scope.tokenize(text)).toBe(once);
    expect(scope.tokenize(once)).toBe(once);
    expect(scope.restore(once)).toBe(text);
  });

  test("token-shaped text in the source is never issued to someone else", () => {
    const scope = scopeWith();
    const source = "a log line that says <EMAIL_k7_1> and <PERSON_zz_4>";
    expect(scope.tokenize(source)).toBe(source);
    // Number 1 is taken by the source's text, so the first real value gets 2.
    expect(scope.tokenize(EMAIL)).toBe("<EMAIL_k7_2>");
    expect(scope.restore(source)).toBe(source);
  });

  test("a known value can't be found inside a token", () => {
    const scope = scopeWith();
    scope.registerKnown("PERSON", "k7");
    scope.registerKnown("PERSON", "EMAIL");
    const tokenized = scope.tokenize(`${EMAIL} wrote`);
    expect(tokenized).toBe("<EMAIL_k7_3> wrote");
    expect(scope.tokenize(tokenized)).toBe(tokenized);
  });

  test("tool arguments: restored value by value, so quotes and escapes survive", () => {
    const scope = scopeWith();
    const tricky = `O'Brien "the\\canary" <${EMAIL}>\n\ttab {"json": true}`;
    scope.registerKnown("PERSON", tricky);
    const args = { query: `SELECT * FROM t WHERE name = '${tricky}' AND email = '${EMAIL}'`, nested: { list: [EMAIL, 3, null, true], keep: "plain" } };
    const sent = scope.tokenizeDeep(args);
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain("canary");
    expect(wire).not.toContain("O'Brien");
    // As a model would return them: through JSON text and back.
    const returned = JSON.parse(wire) as typeof args;
    expect(scope.restoreDeep(returned)).toEqual(args);
    expect(sent.nested.keep).toBe("plain");
    expect(sent.nested.list.slice(1)).toEqual([3, null, true]);
  });

  test("the guard masks every part of a request and explains tokens", () => {
    const scope = scopeWith();
    scope.registerKnown("PERSON", NAME);
    const context: Context = {
      systemPrompt: `Memory: the on-call is ${NAME} <${EMAIL}>.`,
      messages: [
        user(`Look up ${EMAIL}\n\n<rye_context>\nNote about ${NAME}\n</rye_context>`),
        { role: "assistant", content: [{ type: "text", text: `Checking ${EMAIL}` }, { type: "toolCall", id: "c1", name: "sql_query_tool", arguments: { query: `SELECT * FROM c WHERE email='${EMAIL}'` } }] } as unknown as Message,
        toolResult(`| name | card |\n| ${NAME} | ${CARD} |`),
      ],
      tools: [{ name: "sql_query_tool", description: `Ask ${NAME} first`, parameters: { type: "object", properties: { query: { type: "string", description: `e.g. ${EMAIL}` } } } as never }],
    };
    const sent = scope.guard(context);
    const wire = JSON.stringify(sent);
    for (const canary of [EMAIL, NAME, "4111", "canary"]) expect(wire).not.toContain(canary);
    expect(sent.systemPrompt).toContain("**Hidden values:**");
    expect(sent.systemPrompt).toContain("<PERSON_k7_1>");
    // The caller's context is not changed.
    expect(JSON.stringify(context)).toContain(EMAIL);
    // The same request again is byte-identical.
    expect(JSON.stringify(scope.guard(context))).toBe(wire);
    expect(scope.takeStats()).toEqual({ masked: { PERSON: 1, EMAIL: 1, CARD: 1 }, lateCatches: 0, invented: [], warnings: [] });
    expect(scope.takeStats()).toBe(null);
  });

  test("a call without tools gets the short explanation", () => {
    const sent = scopeWith().guard({ systemPrompt: "Title this.", messages: [user(EMAIL)] });
    expect(sent.systemPrompt).toContain("Keep such tokens exactly as written");
    expect(sent.systemPrompt).not.toContain("**Hidden values:**");
  });

  test("a value learned after its text was sent is a late catch", () => {
    const scope = scopeWith();
    const context: Context = { systemPrompt: "s", messages: [user(`How is ${NAME} doing?`)] };
    expect(JSON.stringify(scope.guard(context))).toContain(NAME); // names in free text are phase 2
    expect(scope.takeStats()?.lateCatches).toBe(0);
    scope.registerKnown("PERSON", NAME); // a query's name column
    const again = scope.guard(context);
    expect(JSON.stringify(again)).not.toContain(NAME);
    const stats = scope.takeStats()!;
    expect(stats.lateCatches).toBe(1);
    expect(stats.masked).toEqual({});
    // Counted once, not on every later request.
    scope.guard(context);
    expect(scope.takeStats()?.lateCatches).toBe(0);
  });

  test("history from a tokenized session file: anything found in it is late, not new", () => {
    const scope = scopeWith();
    const history = [user(`Earlier we spoke about ${NAME}.`)];
    scope.adoptHistory(history);
    scope.registerKnown("PERSON", NAME);
    scope.guard({ messages: [...history, user(`And ${EMAIL}?`)] });
    expect(scope.takeStats()).toEqual({ masked: { EMAIL: 1 }, lateCatches: 1, invented: [], warnings: [] });
  });

  test("what the model wrote is restored; tokens it invented are left and reported", () => {
    const scope = scopeWith();
    const tokenized = scope.tokenize(`${EMAIL} ${CARD}`);
    expect(tokenized).toBe("<EMAIL_k7_1> <CARD_k7_2>");
    const reply = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "about <EMAIL_k7_1>" },
        { type: "text", text: "It is EMAIL_k7_1 (card <card_k7_2>), per <PERSON_k7_40>." },
        { type: "toolCall", id: "c", name: "t", arguments: { q: "<EMAIL_k7_1>", n: 1 } },
      ],
    } as unknown as AssistantMessage;
    const restored = scope.restoreMessage(reply);
    expect(restored.content[1]).toEqual({ type: "text", text: `It is ${EMAIL} (card ${CARD}), per <PERSON_k7_40>.` });
    expect(restored.content[2]).toMatchObject({ arguments: { q: EMAIL, n: 1 } });
    // Thinking is the model's own and is not shown: untouched.
    expect(restored.content[0]).toEqual({ type: "thinking", thinking: "about <EMAIL_k7_1>" });
    scope.guard({ messages: [] });
    expect(scope.takeStats()?.invented).toEqual(["<PERSON_k7_40>"]);
  });

  test("tool policy: local gets values, outbound gets tokens, none is untouched", () => {
    const policy = (name: string) => (name === "jira_ticket_tool" ? "outbound" : name === "history_search_tool" ? "none" : "local");
    const scope = scopeWith({ toolPolicy: policy });
    scope.tokenize(EMAIL);
    const call = (name: string) => ({ type: "toolCall", id: name, name, arguments: { q: "find <EMAIL_k7_1>" } });
    const reply = { role: "assistant", content: [call("sql_query_tool"), call("jira_ticket_tool"), call("history_search_tool")] } as unknown as AssistantMessage;
    const [local, outbound, none] = scope.restoreMessage(reply).content as Array<{ arguments: { q: string } }>;
    expect(local.arguments.q).toBe(`find ${EMAIL}`);
    expect(outbound.arguments.q).toBe("find <EMAIL_k7_1>");
    expect(none.arguments.q).toBe("find <EMAIL_k7_1>");
    expect(scope.holdsTokens(outbound.arguments)).toBe(true);
    expect(scope.holdsTokens(local.arguments)).toBe(false);
  });

  test("strictness: an image is refused, or sent with a warning", () => {
    const image: Message = { role: "user", content: [{ type: "text", text: "see" }, { type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 1 };
    expect(() => scopeWith({ strictness: "block" }).guard({ messages: [image] })).toThrow(PiiBlockedError);
    const lenient = scopeWith({ strictness: "warn" });
    const sent = lenient.guard({ messages: [image] });
    expect((sent.messages[0] as { content: unknown[] }).content).toHaveLength(2);
    expect(lenient.takeStats()?.warnings).toEqual(["An image was sent without being checked for personal data."]);
  });

  test("each type's switch decides whether it is masked", () => {
    const scope = scopeWith({ types: new Set(["card"]) });
    expect(scope.tokenize(`${EMAIL} ${CARD}`)).toBe(`${EMAIL} <CARD_k7_1>`);
    // A column value of a type that is off is not registered either.
    expect(scope.registerKnown("PERSON", NAME)).toBe(false);
    expect(scope.tokenize(NAME)).toBe(NAME);
    // Birth dates follow the date setting.
    expect(scope.registerKnown("BIRTHDATE", "1990-03-15")).toBe(false);
    expect(scopeWith({ dates: "birth" }).registerKnown("BIRTHDATE", "1990-03-15")).toBe(true);
  });

  test("dates: all dates keep the year, and the token restores the day", () => {
    const scope = scopeWith({ dates: "all" });
    const out = scope.tokenize("born 1990-03-15, renewed 2024-03-15T10:22:01Z");
    expect(out).toBe("born 1990-<DATE_k7_1>, renewed 2024-<DATE_k7_1>T10:22:01Z");
    expect(scope.restore("WHERE d = '1990-<DATE_k7_1>'")).toBe("WHERE d = '1990-03-15'");
    // The day alone is not looked for everywhere.
    expect(scope.tokenize("section 03-15 of the manual")).toBe("section 03-15 of the manual");
  });

  test("a value that was cut in half upstream is still masked, at the mark of the cut", () => {
    const scope = scopeWith();
    scope.registerKnown("PERSON", NAME);
    scope.registerKnown("PERSON", "Moreno");
    // A table cell clipped mid-name, a snippet clipped mid-email.
    expect(scope.tokenize("| Canary Pers… | gold |")).toBe("| <PERSON_k7_1>… | gold |");
    expect(scope.tokenize("contact: canary.person@exam… (cut)")).toMatch(/^contact: <EMAIL_k7_\d+>… \(cut\)$/);
    // Ordinary words before an ellipsis are not the start of somebody's name.
    expect(scope.tokenize("Show more… and wait… then Can…")).toBe("Show more… and wait… then Can…");
    // Idempotent, like everything else.
    const once = scope.tokenize("| Canary Pers… |");
    expect(scope.tokenize(once)).toBe(once);
  });

  test("Rye's own shortening masks first and cuts after", () => {
    const service = testPiiService(tempDir());
    setPiiServiceForTests(service);
    service.setChat("s1", true);
    const scope = service.scopeForSession("s1", null)!;
    scope.registerKnown("PERSON", NAME);
    const text = `Find the open orders of ${NAME} and email ${EMAIL} about them`;
    // Outside PII mode: the plain cut, exactly as before.
    expect(piiCut(text, 30)).toBe(`${text.slice(0, 30)}…`);
    expect(piiMasked(text)).toBe(text);
    expect(piiCut("short", 30)).toBe("short");
    withPiiScope(scope, () => {
      // A cut that would fall inside the name: what goes on never holds a piece of it.
      const shown = piiCut(text, 34);
      expect(scope.tokenize(shown)).not.toContain("Canary");
      expect(shown.endsWith("…")).toBe(true);
      // Text for a model: masked, then cut by the caller.
      const forModel = piiMasked(text).slice(0, 40);
      expect(forModel).not.toContain("Canary");
      expect(forModel).toContain("<PERSON_");
      expect(piiMasked({ query: `name = '${NAME}'`, n: 3 })).toEqual({ query: expect.stringMatching(/^name = '<PERSON_.._1>'$/), n: 3 });
      // An old tool result reduced to make room is cut on its masked text.
      const row = `${NAME} | ${EMAIL} | `.repeat(200);
      const reduced = shrinkOldToolResults(
        [toolResult(row, "c1"), { role: "assistant", content: [{ type: "text", text: "noted" }] } as unknown as Message, user("next")],
        100,
      );
      const sent = JSON.stringify(scope.guard({ messages: reduced }));
      expect(sent).toContain("dropped to make room");
      for (const piece of ["Canary", "Persona", "canary.person", "example.invalid"]) expect(sent).not.toContain(piece);
    });
    // The same reduction outside PII mode keeps the text as it is.
    const plain = shrinkOldToolResults([toolResult(`${NAME} | `.repeat(400), "c1"), { role: "assistant", content: [] } as unknown as Message, user("next")], 100);
    expect(JSON.stringify(plain)).toContain(NAME);
  });

  test("a stored run's reply keeps what was masked for it", () => {
    const started = startReply([{ role: "user", content: "hi" }], 1);
    const after = applyRunEvent(started, { type: "pii", pii: { masked: { EMAIL: 2 }, lateCatches: 0, invented: [], warnings: [] } }, 2);
    expect(after.at(-1)?.meta?.pii).toEqual({ masked: { EMAIL: 2 }, lateCatches: 0, invented: [], warnings: [] });
    const again = applyRunEvent(after, { type: "pii", pii: { masked: { EMAIL: 1, CARD: 1 }, lateCatches: 1, invented: ["<X_k7_1>"], warnings: [] } }, 3);
    expect(again.at(-1)?.meta?.pii).toEqual({ masked: { EMAIL: 3, CARD: 1 }, lateCatches: 1, invented: ["<X_k7_1>"], warnings: [] });
    expect(applyRunEvent(after, { type: "pii" }, 3)).toBe(after);
  });

  test("a custom pattern masks what it matches", () => {
    const custom = compilePatterns([{ name: "Customer id", pattern: "CUS-\\d{6}" }], BUILTIN_TOKEN_TYPES);
    const scope = scopeWith({ custom, knownTypes: new Set([...BUILTIN_TOKEN_TYPES, "CUSTOMERID"]) });
    expect(scope.tokenize("refund CUS-004211")).toBe("refund <CUSTOMERID_k7_1>");
    expect(scope.restore("<CUSTOMERID_k7_1>")).toBe("CUS-004211");
  });

  test("the session file: tokenized, and byte-stable from turn to turn", () => {
    const scope = scopeWith();
    const turn1: Message[] = [user(`Who is ${EMAIL}?`), { role: "assistant", content: [{ type: "text", text: `${EMAIL} is a customer.` }], timestamp: 2 } as unknown as Message];
    const saved1 = JSON.stringify(scope.tokenizeMessages(turn1));
    expect(saved1).not.toContain("canary");
    // Next turn: the history comes back from the file (tokens), new messages are added, all of it is saved again.
    const loaded = JSON.parse(saved1) as Message[];
    const turn2 = [...loaded, user(`And their card ${CARD}?`), toolResult(`${EMAIL} | ${CARD}`)];
    const saved2 = JSON.stringify(scope.tokenizeMessages(turn2));
    expect(saved2.startsWith(saved1.slice(0, -1))).toBe(true);
    expect(saved2).not.toContain("4111");
    // And what is sent for turn 2 starts with exactly what was sent for turn 1.
    const sent1 = JSON.stringify(scope.guard({ messages: turn1 }).messages);
    const sent2 = JSON.stringify(scope.guard({ messages: turn2 }).messages);
    expect(sent2.startsWith(sent1.slice(0, -1))).toBe(true);
    expect(sent1).toBe(saved1);
    // Leaving PII mode puts the values back.
    expect(JSON.stringify(scope.restoreMessages(JSON.parse(saved2) as Message[]))).toContain(EMAIL);
  });
});

// ---------------------------------------------------------------------------

/** A function below the guard that records what a provider would have been sent, and answers from a script. */
function capture(reply: (context: Context) => Parameters<typeof scriptedReply>[1]) {
  const requests: Context[] = [];
  setModelTransportForTests((model, context) => {
    requests.push(context);
    return scriptedReply(model, reply(context));
  });
  return requests;
}

describe("emails in parts", () => {
  const parts = (prefix = "k7") => scopeWith({ emailForm: "parts" }, prefix);

  test("each part of the name and the domain is a token; separators, the @ and a public domain stay", () => {
    const scope = parts();
    const text = "Write to jane.doe@acme.example and Jane_Doe+news@gmail.com today.";
    const once = scope.tokenize(text);
    expect(once).toBe("Write to <EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3> and <EMAILPART_k7_4>_<EMAILPART_k7_5>+<EMAILPART_k7_6>@gmail.com today.");
    // Repeatable, idempotent, and the addresses come back exactly as written.
    expect(scope.tokenize(text)).toBe(once);
    expect(scope.tokenize(once)).toBe(once);
    expect(scope.restore(once)).toBe(text);
  });

  test("a part is a value of its own: shared between addresses, and usable alone in a query", () => {
    const scope = parts();
    expect(scope.tokenize("jane.doe@acme.example, jane.smith@other.example")).toBe(
      "<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>, <EMAILPART_k7_1>.<EMAILPART_k7_4>@<DOMAIN_k7_5>",
    );
    // What the model would write to look the first name up, and what the tool is given.
    const call = { query: "SELECT * FROM customers WHERE lower(first_name) = '<EMAILPART_k7_1>' OR email = '<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>'" };
    expect(scope.restoreDeep(call)).toEqual({ query: "SELECT * FROM customers WHERE lower(first_name) = 'jane' OR email = 'jane.doe@acme.example'" });
  });

  test("a part is found only inside an address, never on its own in other text", () => {
    const scope = parts();
    scope.tokenize("jane.doe@acme.example");
    expect(scope.tokenize("jane said the doe report is due")).toBe("jane said the doe report is due");
  });

  test("an address from an email column is masked in parts too; one cut short stays a single token", () => {
    const scope = parts();
    expect(scope.registerKnown("EMAIL", EMAIL)).toBe(true);
    expect(scope.tokenize(`| ${EMAIL} |`)).toMatch(/^\| <EMAILPART_k7_\d+>\.<EMAILPART_k7_\d+>@<DOMAIN_k7_\d+> \|$/);
    const cut = scope.tokenize("| canary.person@exam… |");
    expect(cut).toMatch(/^\| <EMAIL_k7_\d+>… \|$/);
    expect(scope.tokenize(cut)).toBe(cut);
  });

  test("the reply counts an address once, as an email; the explanation says how parts work", () => {
    const scope = parts();
    const tools = [{ name: "sql_query_tool", description: "Run SQL", parameters: { type: "object", properties: {} } as never }];
    const sent = scope.guard({ systemPrompt: "s", messages: [user("jane.doe@acme.example and bob@gmail.com")], tools });
    expect(JSON.stringify(sent)).not.toContain("jane");
    expect(sent.systemPrompt).toContain("written in parts");
    expect(scope.takeStats()?.masked).toEqual({ EMAIL: 2 });
    // One token per address: no word about parts.
    expect(scopeWith().guard({ systemPrompt: "s", messages: [user("x")], tools }).systemPrompt).not.toContain("written in parts");
  });

  test("the setting: parts by default, whole on request, anything else refused", () => {
    expect(parsePiiSettings(undefined).emailForm).toBe("parts");
    expect(parsePiiSettings({ emailForm: "whole" }).emailForm).toBe("whole");
    expect(parsePiiSettings({ emailForm: "halves" }).emailForm).toBe("parts");
    expect(() => parsePiiSettings({ emailForm: "halves" }, true)).toThrow(PiiSettingsError);
  });
});

describe("the guard round `models`", () => {
  test("outside PII mode a call goes through untouched", async () => {
    const requests = capture(() => ({ text: "ok" }));
    const context: Context = { systemPrompt: "s", messages: [user(EMAIL)] };
    const result = await models.complete(HOSTED, context, { apiKey: "x" });
    expect(requests[0]).toBe(context);
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
  });

  test("in PII mode: tokens out, values back, streamed in pieces", async () => {
    const scope = scopeWith();
    const requests = capture((context) => ({ text: `You asked about ${lastUserText(context)}.`, chunk: 3 }));
    const deltas: string[] = [];
    const result = await withPiiScope(scope, async () => {
      const stream = models.stream(HOSTED, { systemPrompt: "s", messages: [user(EMAIL)] }, { apiKey: "x" });
      for await (const ev of stream) if (ev.type === "text_delta") deltas.push(ev.delta);
      return stream.result();
    });
    expect(JSON.stringify(requests[0])).not.toContain("canary");
    expect(lastUserText(requests[0])).toBe("<EMAIL_k7_1>");
    expect(deltas.join("")).toBe(`You asked about ${EMAIL}.`);
    // No piece shows part of a token.
    expect(deltas.every((d) => !/[<_]/.test(d))).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: `You asked about ${EMAIL}.` }]);
  });

  test("`complete` is guarded the same way, and a tool call comes back by its policy", async () => {
    const scope = scopeWith({ toolPolicy: (name) => (name === "jira_ticket_tool" ? "outbound" : "local") });
    capture((context) => ({ toolCalls: [{ name: "sql_query_tool", arguments: { query: `WHERE e = '${lastUserText(context)}'` } }, { name: "jira_ticket_tool", arguments: { jql: lastUserText(context) } }] }));
    const result = await withPiiScope(scope, () => models.complete(HOSTED, { messages: [user(EMAIL)], tools: [] }, { apiKey: "x" }));
    const [sql, jira] = result.content as Array<{ name: string; arguments: Record<string, string> }>;
    expect(sql.arguments.query).toBe(`WHERE e = '${EMAIL}'`);
    expect(jira.arguments.jql).toBe("<EMAIL_k7_1>");
  });

  test("a blocked request never reaches the provider", () => {
    const requests = capture(() => ({ text: "ok" }));
    const image: Message = { role: "user", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 1 };
    expect(() => withPiiScope(scopeWith(), () => models.stream(HOSTED, { messages: [image] }, { apiKey: "x" }))).toThrow(/PII mode blocked this request/);
    expect(requests).toHaveLength(0);
    withPiiScope(scopeWith({ strictness: "warn" }), () => models.stream(HOSTED, { messages: [image] }, { apiKey: "x" }));
    expect(requests).toHaveLength(1);
  });

  test("a local model is not masked unless the setting says so", async () => {
    const requests = capture(() => ({ text: "ok" }));
    const scope = scopeWith();
    const tokenizedHistory = scope.tokenize(`Earlier: ${EMAIL}`);
    const context: Context = { messages: [user(tokenizedHistory), user(`Now ${CARD}`)] };
    await withPiiScope(scope, () => models.complete(LOCAL, context, { apiKey: "x" }));
    // It never leaves the machine: real values, including those behind tokens from earlier hosted turns.
    expect(JSON.stringify(requests[0])).toContain(EMAIL);
    expect(JSON.stringify(requests[0])).toContain(CARD);
    expect(scope.takeStats()).toEqual({ masked: {}, lateCatches: 0, invented: [], warnings: [], local: true });

    const masked = scopeWith({ maskLocalModels: true });
    await withPiiScope(masked, () => models.complete(LOCAL, { messages: [user(`Now ${CARD}`)] }, { apiKey: "x" }));
    expect(JSON.stringify(requests[1])).not.toContain("4111");
  });

  test("a stream that fails ends with an error, not a hang", async () => {
    setModelTransportForTests(() => {
      throw new Error("provider down");
    });
    expect(() => withPiiScope(scopeWith(), () => models.stream(HOSTED, { messages: [user("x")] }, { apiKey: "x" }))).toThrow("provider down");
  });
});

// ---------------------------------------------------------------------------

describe("settings", () => {
  test("the defaults: on everywhere, every type on, strict, local models not masked", () => {
    const s = parsePiiSettings(undefined);
    expect(s).toEqual(DEFAULT_PII_SETTINGS);
    expect(envDefaultOn(s, "prod")).toBe(true);
    expect(envDefaultOn(s, null)).toBe(true);
    expect(defaultToolPolicy("sql")).toBe("local");
    expect(defaultToolPolicy("jira")).toBe("outbound");
    expect(defaultToolPolicy("aws")).toBe("outbound");
    expect(defaultToolPolicy("code")).toBe("outbound");
    expect(defaultToolPolicy("mcp:grafana")).toBe("outbound");
    expect(defaultToolPolicy("history")).toBe("none");
  });

  test("the store writes nothing until something changes, and refuses bad values whole", () => {
    const dir = tempDir();
    const store = new PiiSettingsStore(join(dir, "pii-settings.json"));
    expect(store.read()).toEqual(DEFAULT_PII_SETTINGS);
    expect(store.exists()).toBe(false);
    expect(() => store.update({ strictness: "maybe" })).toThrow(PiiSettingsError);
    expect(() => store.update({ patterns: { prod: [{ name: "Bad", pattern: "(" }] } })).toThrow(/regular expression/);
    expect(() => store.update({ tools: { groups: { sql: "sometimes" }, mcp: {} } })).toThrow(PiiSettingsError);
    expect(() => store.update({ columns: { crm: { email: "email" } } })).toThrow(/not a column/);
    expect(() => store.update({ defaults: { prod: "yes" } })).toThrow(/true or false/);
    expect(store.exists()).toBe(false);

    const saved = store.update({
      defaults: { prod: true, default: false },
      types: { ip: false },
      dates: "birth",
      strictness: "warn",
      maskLocalModels: true,
      patterns: { default: [{ name: "Order ref", pattern: "ORD-\\d+" }], prod: [{ name: "Customer id", pattern: "CUS-\\d{6}", ignoreCase: true }] },
      columns: { crm: { "Customers.Notes": "none", "shop.orders.reference": "other" } },
      tools: { groups: { jira: "local" }, mcp: { grafana: "local" } },
    });
    expect(store.exists()).toBe(true);
    expect(store.read()).toEqual(saved);
    // Off is kept: it is what differs from the default.
    expect(saved.defaults).toEqual({ prod: true, default: false });
    expect(saved.types.ip).toBe(false);
    expect(saved.types.email).toBe(true);
    expect(envDefaultOn(saved, "prod")).toBe(true);
    expect(envDefaultOn(saved, null)).toBe(false);
    expect(envDefaultOn(saved, "staging")).toBe(true);
    expect(patternsForEnv(saved, "prod").map((p) => p.name)).toEqual(["Order ref", "Customer id"]);
    expect(patternsForEnv(saved, "default").map((p) => p.name)).toEqual(["Order ref"]);
    expect(columnOverride(saved, "crm", "shop", "customers", "notes")).toBe("none");
    expect(columnOverride(saved, "crm", "shop", "orders", "reference")).toBe("other");
    expect(columnOverride(saved, "crm", "other", "orders", "reference")).toBe(undefined);
    // A partial change keeps the rest.
    expect(store.update({ strictness: "block" }).dates).toBe("birth");
  });

  test("tool policy by group and by MCP server, with the user's changes", () => {
    setPiiToolGroups((name) => ({ sql_query_tool: "sql", jira_ticket_tool: "jira", history_search_tool: "history", start_code_session_tool: "code", mcp__grafana__query: "mcp:grafana" })[name] ?? null);
    const base = parsePiiSettings(undefined);
    expect(toolPolicy(base, "sql_query_tool")).toBe("local");
    expect(toolPolicy(base, "jira_ticket_tool")).toBe("outbound");
    expect(toolPolicy(base, "start_code_session_tool")).toBe("outbound");
    expect(toolPolicy(base, "history_search_tool")).toBe("none");
    expect(toolPolicy(base, "mcp__grafana__query")).toBe("outbound");
    // An MCP tool whose group isn't known yet still counts as its server's.
    expect(toolPolicy(base, "mcp__other__x")).toBe("outbound");
    const changed = parsePiiSettings({ tools: { groups: { jira: "local", sql: "none" }, mcp: { grafana: "local" } } });
    expect(toolPolicy(changed, "jira_ticket_tool")).toBe("local");
    expect(toolPolicy(changed, "sql_query_tool")).toBe("none");
    expect(toolPolicy(changed, "mcp__grafana__query")).toBe("local");
  });
});

// ---------------------------------------------------------------------------

describe("the service", () => {
  test("on by default, with nothing on disk until a chat uses it", () => {
    const dir = tempDir();
    const service = testPiiService(dir);
    expect(service.chatState("s1", null)).toEqual({ enabled: true, source: "environment" });
    expect(service.chatState("s1", "prod")).toEqual({ enabled: true, source: "environment" });
    expect(service.status()).toEqual({ vault: "none", key: null });
    expect(readdirSync(dir)).toEqual([]);
    expect(service.scopeForSession("s1", null)).not.toBe(null);
    service.close();
  });

  test("turned off everywhere: no vault, every chat off", () => {
    const dir = tempDir();
    const service = testPiiService(dir);
    service.updateSettings({ defaults: { default: false } });
    expect(service.chatState("s1", null)).toEqual({ enabled: false, source: "environment" });
    expect(service.scopeForSession("s1", null)).toBe(null);
    expect(service.sessionTokenized("s1")).toBe(false);
    service.setChat("s1", null);
    service.forget("s1");
    expect(service.columnList()).toEqual([]);
    expect(service.status()).toEqual({ vault: "none", key: null });
    expect(readdirSync(dir)).toEqual(["pii-settings.json"]);
    service.close();
  });

  test("a chat's switch, its environment's default, and the vault appearing on first use", () => {
    const dir = tempDir();
    const service = testPiiService(dir);
    service.updateSettings({ defaults: { staging: false } });
    expect(service.chatState("s1", "prod")).toEqual({ enabled: true, source: "environment" });
    expect(service.chatState("s1", "staging")).toEqual({ enabled: false, source: "environment" });
    expect(existsSync(service.vaultPath)).toBe(false);
    // Off for one chat in prod; on for one chat elsewhere.
    service.setChat("s1", false);
    service.setChat("s2", true);
    expect(existsSync(service.vaultPath)).toBe(true);
    expect(service.chatState("s1", "prod")).toEqual({ enabled: false, source: "chat" });
    expect(service.chatState("s2", null)).toEqual({ enabled: true, source: "chat" });
    expect(service.scopeForSession("s1", "prod")).toBe(null);
    const scope = service.scopeForSession("s2", null)!;
    // By default an address is masked in parts.
    expect(scope.tokenize(EMAIL)).toMatch(/^<EMAILPART_([a-z][a-z0-9])_1>\.<EMAILPART_\1_2>@<DOMAIN_\1_3>$/);
    // Back to the default.
    service.setChat("s1", null);
    expect(service.chatState("s1", "prod")).toEqual({ enabled: true, source: "environment" });
    expect(service.status()).toEqual({ vault: "ready", key: "memory" });
    // The same chat, a later run: the same vault, so the same token.
    expect(service.scopeForSession("s2", null)!.tokenize(`again ${EMAIL}`)).toBe(`again ${scope.tokenize(EMAIL)}`);
    service.forget("s2");
    expect(service.chatState("s2", "staging")).toEqual({ enabled: false, source: "environment" });
    service.close();
  });

  test("settings reach a chat's scope: types, patterns per environment, strictness, local models", () => {
    const service = testPiiService(tempDir());
    service.updateSettings({ defaults: { prod: true, default: true }, types: { email: false }, patterns: { prod: [{ name: "Customer id", pattern: "CUS-\\d{6}" }] }, strictness: "warn", maskLocalModels: true });
    const prod = service.scopeForSession("p", "prod")!;
    expect(prod.tokenize(`${EMAIL} CUS-004211 ${CARD}`)).toMatch(new RegExp(`^${EMAIL.replace(/\./g, "\\.")} <CUSTOMERID_.._1> <CARD_.._2>$`));
    expect(prod.config.strictness).toBe("warn");
    expect(prod.masks(LOCAL)).toBe(true);
    // The pattern belongs to prod only.
    expect(service.scopeForSession("d", null)!.tokenize("CUS-004211")).toBe("CUS-004211");
    service.close();
  });

  test("a vault that exists but won't open fails closed", () => {
    const dir = tempDir();
    const first = testPiiService(dir);
    first.setChat("s1", true);
    first.close();
    // The same file, another key: which chats are on can't be read.
    const second = testPiiService(dir);
    expect(second.chatState("anything", null)).toEqual({ enabled: true, source: "chat" });
    expect(() => second.scopeForSession("s1", null)).toThrow(/vault can't be opened/);
    expect(second.status().vault).toBe("error");
    second.updateSettings({ strictness: "warn" });
    const scope = second.scopeForSession("s1", null)!;
    expect(scope.tokenize(EMAIL)).toMatch(/^<EMAILPART_.._1>\.<EMAILPART_.._2>@<DOMAIN_.._3>$/);
    scope.guard({ messages: [] });
    expect(scope.takeStats()?.warnings[0]).toContain("couldn't be opened");
    second.close();
  });

  test("finding the scope: explicit, on the run's context, or the environment's default", () => {
    expect(currentPiiScope()).toBe(null);
    expect(ambientScope()).toBe(null);
    const scope = scopeWith();
    expect(withPiiScope(scope, () => currentPiiScope())).toBe(scope);
    expect(withPiiScope(null, () => ambientScope())).toBe(null);
    const ctx = { envKey: null, sopDraftMode: false, pendingDraftEvents: [], pii: scope };
    expect(runWithContext(ctx, () => currentPiiScope())).toBe(scope);
    expect(runWithContext({ ...ctx, pii: false as const }, () => ambientScope())).toBe(null);

    // A call that belongs to no chat takes its environment's default, with a vault of its own.
    const service = testPiiService(tempDir());
    setPiiServiceForTests(service);
    service.updateSettings({ defaults: { prod: true, default: false } });
    const inProd = runWithContext({ envKey: "prod", sopDraftMode: false, pendingDraftEvents: [] }, () => ambientScope());
    expect(inProd).not.toBe(null);
    expect(inProd!.sessionId).toBe(null);
    expect(runWithContext({ envKey: null, sopDraftMode: false, pendingDraftEvents: [] }, () => ambientScope())).toBe(null);
    // A call made for a chat outside its run uses the chat's own vault.
    service.setChat("s9", true);
    expect(withPiiForSession("s9", () => currentPiiScope())?.sessionId).toBe("s9");
    expect(withPiiForSession(undefined, () => currentPiiScope())).toBe(null);
    expect(existsSync(service.vaultPath)).toBe(true);
  });

  test("the session file is tokenized in PII mode and restored once when the chat leaves it", () => {
    const service = testPiiService(tempDir());
    setPiiServiceForTests(service);
    // Off for whichever environment is active: outside a run that is read from the config, which may not be the
    // default one on a developer's machine (this test used to fail there).
    service.updateSettings({ defaults: { [envSettingsKey(getActiveEnv())]: false } });
    const messages = [user(`About ${EMAIL}`)];
    // Not in PII mode: untouched, and nothing is created.
    expect(piiForStorage("s1", messages)).toBe(messages);
    expect(existsSync(service.vaultPath)).toBe(false);

    service.setChat("s1", true);
    const stored = piiForStorage("s1", messages);
    expect(JSON.stringify(stored)).not.toContain("canary");
    expect(service.sessionTokenized("s1")).toBe(true);
    // In PII mode a run starts from the stored history as it is.
    const scope = service.scopeForSession("s1", null)!;
    expect(withPiiScope(scope, () => piiHistory("s1", stored, () => {}))).toBe(stored);

    // The switch goes off: the next run gets the values back and writes them down, once.
    service.setChat("s1", false);
    const saves: Message[][] = [];
    const restored = withPiiScope(null, () => piiHistory("s1", stored, (m) => saves.push(m)));
    expect(restored).toEqual(messages);
    expect(saves).toEqual([messages]);
    expect(service.sessionTokenized("s1")).toBe(false);
    expect(withPiiScope(null, () => piiHistory("s1", restored, (m) => saves.push(m)))).toBe(restored);
    expect(saves).toHaveLength(1);
    // Back on: the same values get the same tokens as before.
    service.setChat("s1", true);
    expect(JSON.stringify(piiForStorage("s1", messages))).toBe(JSON.stringify(stored));
  });

  test("an outbound tool that was given tokens says so with its result", () => {
    const scope = scopeWith({ toolPolicy: (name) => (name === "jira_ticket_tool" ? "outbound" : "local") });
    scope.tokenize(EMAIL);
    expect(outboundToolNote("jira_ticket_tool", { q: "<EMAIL_k7_1>" })).toBe("");
    withPiiScope(scope, () => {
      expect(outboundToolNote("jira_ticket_tool", { q: "<EMAIL_k7_1>" })).toContain("given the tokens");
      expect(outboundToolNote("jira_ticket_tool", { q: "PROJ-12" })).toBe("");
      expect(outboundToolNote("sql_query_tool", { q: "<EMAIL_k7_1>" })).toBe("");
    });
  });
});

// ---------------------------------------------------------------------------

describe("database columns", () => {
  test("a column's name says what it holds", () => {
    const cases: Array<[string, string | undefined, string | null]> = [
      ["email", undefined, "email"],
      ["contact_email", undefined, "email"],
      ["EmailAddress", undefined, "email"],
      ["phone", undefined, "phone"],
      ["mobile_number", undefined, "phone"],
      ["first_name", undefined, "person"],
      ["customer_name", undefined, "person"],
      ["fullName", undefined, "person"],
      ["name", "customers", "person"],
      ["name", "products", null],
      ["product_name", undefined, null],
      ["file_name", undefined, null],
      ["address", undefined, "address"],
      ["address_line1", undefined, "address"],
      ["street", undefined, "address"],
      ["zip_code", undefined, "address"],
      ["ip_address", undefined, "ip"],
      ["last_login_ip", undefined, "ip"],
      ["mac_address", undefined, null],
      ["ssn", undefined, "ssn"],
      ["dob", undefined, "birthdate"],
      ["date_of_birth", undefined, "birthdate"],
      ["card_number", undefined, "card"],
      ["card_type", undefined, null],
      ["iban", undefined, "iban"],
      ["username", undefined, "other"],
      ["passport_number", undefined, "other"],
      ["email_verified", undefined, null],
      ["email_count", undefined, null],
      ["user_id", undefined, null],
      ["created_at", undefined, null],
      ["city", undefined, null],
      ["country", undefined, null],
      ["status", undefined, null],
    ];
    for (const [column, table, want] of cases) expect([column, table, classifyByName(column, table)]).toEqual([column, table, want]);
    // The type can overrule the name.
    expect(classifyByName("email", "t", "tinyint(1)")).toBe(null);
    expect(classifyByName("first_name", "t", "varchar(80)")).toBe("person");
    expect(classifyByName("dob", "t", "date")).toBe("birthdate");
  });

  test("a column's values say what it holds when its name doesn't", () => {
    expect(classifyByValues([EMAIL, "other.canary@example.invalid", "third@example.invalid", "n/a"])).toBe("email");
    expect(classifyByValues(["red", "green", "blue"])).toBe(null);
    expect(classifyByValues([EMAIL])).toBe(null); // too few to judge
  });

  test("every way a cell is printed is covered", () => {
    const long = `${"Canary Street ".repeat(12)}end`;
    for (const value of [long, "a|b|canary", new Date("1990-03-15T00:00:00Z"), 123456789]) {
      const printed = formatTable(["v"], [{ v: value }]).split("\n")[2];
      expect(cellSurfaces(value).some((s) => printed.includes(s))).toBe(true);
    }
    expect(cellSurfaces(null)).toEqual([]);
    expect(cellSurfaces(new Date("1990-03-15T00:00:00Z"))).toContain("1990-03-15T00:00:00.000Z");
  });

  test("a query's personal columns are masked wherever their values go, and the classification is kept", () => {
    const service = testPiiService(tempDir());
    setPiiServiceForTests(service);
    service.setChat("s1", true);
    const scope = service.scopeForSession("s1", null)!;
    const rows = [
      { id: 1, full_name: NAME, contact: EMAIL, plan: "gold", notes: "prefers email" },
      { id: 2, full_name: "Second Canary", contact: "second.canary@example.invalid", plan: "free", notes: "none" },
      { id: 3, full_name: "N/A", contact: "third.canary@example.invalid", plan: "gold", notes: "" },
    ];
    // Outside PII mode nothing happens at all.
    piiOnSqlRows({ connection: "crm", database: "shop", query: "SELECT * FROM customers", rows });
    expect(service.columnList()).toEqual([]);

    withPiiScope(scope, () => piiOnSqlRows({ connection: "crm", database: "shop", query: "SELECT * FROM customers", rows }));
    const table = formatTable(Object.keys(rows[0]), rows);
    const masked = scope.tokenize(table);
    for (const canary of [NAME, "Second Canary", "canary"]) expect(masked).not.toContain(canary);
    // Not personal data, and placeholders, stay readable.
    for (const kept of ["gold", "free", "prefers email", "N/A"]) expect(masked).toContain(kept);
    expect(scope.tokenize(`a later summary that names ${NAME}`)).not.toContain(NAME);
    const listed = service.columnList().map((c) => `${c.database}.${c.table}.${c.column}=${c.detected}/${c.reason}`);
    expect(listed).toEqual(["shop.customers.contact=email/values", "shop.customers.full_name=person/name"]);

    // The user says the notes are personal and the name column isn't, for this connection.
    service.updateSettings({ columns: { crm: { "customers.notes": "other", "customers.full_name": "none" } } });
    const fresh = service.scopeForSession("s2", null) ?? (service.setChat("s2", true), service.scopeForSession("s2", null)!);
    withPiiScope(fresh, () => piiOnSqlRows({ connection: "crm", database: "shop", query: "SELECT * FROM customers", rows }));
    const again = fresh.tokenize(table);
    expect(again).toContain(NAME);
    expect(again).not.toContain("prefers email");
    expect(service.columnList().find((c) => c.column === "notes")?.override).toBe("other");
    expect(service.columnList().find((c) => c.column === "full_name")?.override).toBe("none");
  });

  test("the schema tool classifies by name and type; aliases and joins fall back to name and values", () => {
    const service = testPiiService(tempDir());
    setPiiServiceForTests(service);
    service.setChat("s1", true);
    const scope = service.scopeForSession("s1", null)!;
    withPiiScope(scope, () => {
      piiOnSqlDescribe({ connection: "crm", database: "shop", table: "people", columns: [{ name: "id", type: "int" }, { name: "surname", type: "varchar(80)" }, { name: "dob", type: "date" }] });
      // An aliased expression over two tables: nobody can place "who", but its name and values still count.
      piiOnSqlRows({
        connection: "crm",
        database: "shop",
        query: "SELECT p.surname AS surname, o.total, c.email AS reach FROM people p JOIN orders o ON o.person_id = p.id JOIN contacts c ON c.person_id = p.id",
        rows: [
          { surname: "Canarysson", total: 12, reach: EMAIL },
          { surname: "Canarydottir", total: 30, reach: "b.canary@example.invalid" },
          { surname: "Canaryman", total: 7, reach: "c.canary@example.invalid" },
        ],
      });
    });
    expect(service.columnList().map((c) => `${c.table}.${c.column}=${c.detected}`)).toEqual(["people.dob=birthdate", "people.surname=person"]);
    expect(scope.tokenize("Canarysson, Canarydottir and Canaryman; 12, 30")).toMatch(/^<PERSON_.._\d+>, <PERSON_.._\d+> and <PERSON_.._\d+>; 12, 30$/);
  });
});

// ---------------------------------------------------------------------------

describe("routes", () => {
  const json = (body: unknown, origin = "http://localhost:8080") => ({ method: "PUT", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });

  test("settings and a chat's switch, from a local origin only", async () => {
    const service = testPiiService(tempDir());
    const app = piiRoutes({ service: () => service, connections: () => ["crm"], mcpServers: () => ["grafana"] });
    const overview = (await (await app.request("/")).json()) as { settings: PiiSettings; vault: { vault: string }; environments: Array<{ key: string; connections: string[] }>; mcpServers: string[] };
    expect(overview.settings).toEqual(DEFAULT_PII_SETTINGS);
    expect(overview.vault.vault).toBe("none");
    expect(overview.environments[0]).toMatchObject({ key: "default", connections: ["crm"] });
    expect(overview.mcpServers).toEqual(["grafana"]);

    expect((await app.request("/settings", json({ strictness: "warn" }, "https://evil.example.invalid"))).status).toBe(403);
    expect((await app.request("/settings", { method: "PUT", body: "strictness=warn" })).status).toBe(415);
    const bad = await app.request("/settings", json({ dates: "sometimes" }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("Dates");
    const ok = (await (await app.request("/settings", json({ strictness: "warn", defaults: { default: true } }))).json()) as { settings: PiiSettings };
    expect(ok.settings.strictness).toBe("warn");

    expect(await (await app.request("/chat/abc-123")).json()).toEqual({ enabled: true, source: "environment" });
    expect((await app.request("/chat/abc-123", json({ enabled: "yes" }))).status).toBe(400);
    expect((await app.request("/chat/..%2Fx", json({ enabled: true }))).status).toBe(400);
    expect((await app.request("/chat/abc-123", json({ enabled: false }, "https://evil.example.invalid"))).status).toBe(403);
    expect(await (await app.request("/chat/abc-123", json({ enabled: false }))).json()).toEqual({ enabled: false, source: "chat" });
    expect(await (await app.request("/chat/abc-123", json({ enabled: null }))).json()).toEqual({ enabled: true, source: "environment" });
    service.close();
  });

  test("without a service every route says so", async () => {
    const app = piiRoutes({ service: () => null });
    expect((await app.request("/")).status).toBe(503);
    expect((await app.request("/chat/abc")).status).toBe(503);
  });
});

// ---------------------------------------------------------------------------

describe("what the reply's details say", () => {
  test("the counts read as a sentence and add up across runs", () => {
    const a = { masked: { EMAIL: 8, PERSON: 3, PHONE: 1 }, lateCatches: 0, invented: ["<PERSON_k7_40>"], warnings: [] };
    expect(piiMaskedLine(a)).toBe("12 values masked (8 email, 3 name, 1 phone)");
    expect(piiMaskedLine({ masked: { CARD: 1 }, lateCatches: 0, invented: [], warnings: [] })).toBe("1 value masked (1 card)");
    expect(piiMaskedLine({ masked: {}, lateCatches: 0, invented: [], warnings: [] })).toBe("");
    const merged = mergePiiStats(a, { masked: { EMAIL: 1, CARD: 2 }, lateCatches: 2, invented: ["<PERSON_k7_40>", "<EMAIL_k7_9>"], warnings: ["w"] });
    expect(merged).toEqual({ masked: { EMAIL: 9, PERSON: 3, PHONE: 1, CARD: 2 }, lateCatches: 2, invented: ["<PERSON_k7_40>", "<EMAIL_k7_9>"], warnings: ["w"] });
    expect(mergePiiStats(undefined, a)).toBe(a);
  });

  test("a rerank server counts as local only on this machine", () => {
    for (const url of ["http://localhost:8012/v1/rerank", "http://127.0.0.1:8012", "http://[::1]:9000/rerank"]) expect(isThisMachine(url)).toBe(true);
    for (const url of ["https://rerank.example.invalid/v1/rerank", "http://192.168.1.20:8012", "not a url"]) expect(isThisMachine(url)).toBe(false);
  });
});

// Kept last: it exists to fail loudly if this file ever starts using the real data dir.
test("nothing here touched a real data dir's vault", () => {
  const service = new PiiService({ dataDir: tempDir(), keySource: memoryKeySource() });
  expect(service.vaultPath.startsWith(tmpdir()) || service.vaultPath.includes("rye-pii-")).toBe(true);
  service.close();
});
