/**
 * Text read from another chat for this one (a chat the user tagged, `read_chat_tool`), and PII mode.
 *
 * `chats.db` holds a chat as the user reads it: real values. When this run is in PII mode the guard masks what it
 * sends with this chat's vault, which recognises patterns (emails, phones…) but not the values the other chat came
 * to know from its database columns (a customer's name). So before such text goes to the model, the other chat's
 * known values found in it are registered in this chat's vault (`carryKnownValues`): the guard then masks them here
 * too. The other chat's vault is only read (a detached copy that is never committed).
 *
 * Pieces of an email (`EMAILPART`, `DOMAIN`) and dates are not carried: they are never matched on their own.
 *
 * Text that holds the other chat's **tokens** (the investigation log's events: session files are saved as each
 * chat's model saw them) is carried by `carryFromChat`: the known values first, as above, then each of the other
 * chat's tokens translated into this chat's, value by value through the vault (`PiiScope.translateForeign`), so no
 * value is ever written into the text, not even an email's first name, which this chat would not mask again on its
 * own. Tokens that can't be translated (a deleted chat, a value no longer in its vault) are left and reported.
 */

import { TOKEN_RE } from "../pii/tokens.js";
import { currentPiiScope, piiService } from "../pii/service.js";

const NOT_CARRIED = new Set(["EMAILPART", "DOMAIN", "DATE"]);

/** Registers in this run's vault the other chat's known values found in `text`. Does nothing outside PII mode. */
export function carryKnownValues(fromSessionId: string | undefined, text: string): void {
  const scope = currentPiiScope();
  const service = piiService();
  if (!scope || !service || !fromSessionId || !text || scope.sessionId === fromSessionId) return;
  // Only a chat that has a vault knows values; `restorerForSession` is null otherwise (and opens nothing new).
  if (!service.restorerForSession(fromSessionId)) return;
  try {
    const { scope: other } = service.detachedScope(fromSessionId, null);
    const masked = other.tokenize(text);
    const seen = new Set<string>();
    for (const m of masked.matchAll(TOKEN_RE)) {
      const token = m[0];
      if (seen.has(token) || NOT_CARRIED.has(m[1])) continue;
      seen.add(token);
      const value = other.restore(token);
      if (value !== token) scope.registerKnown(m[1], value, "column");
    }
  } catch {
    // The other chat's vault can't be read: patterns still mask what they recognise.
  }
}

/**
 * A value read from another chat (`fromSessionId`; null when it isn't known which, as for a history query that
 * didn't select the session) as this run's model may see it, every string in it: the other chat's known values
 * registered here (`carryKnownValues`), its tokens translated into this chat's, then masked as this chat masks,
 * before anything cuts it ("mask, then cut"). Tokens that can't be translated are left as written and added to
 * `unknown` (`unknownTokensNote`). Unchanged outside PII mode; this chat's own text is only masked.
 */
export function carryFromChat<T>(value: T, fromSessionId: string | null, unknown?: Set<string>): T {
  const scope = currentPiiScope();
  const service = piiService();
  if (!scope) return value;
  if (!service || fromSessionId === scope.sessionId) return scope.tokenizeDeep(value);
  if (fromSessionId) {
    // One read of the other chat's vault for all of it.
    const parts: string[] = [];
    eachString(value, (s) => parts.push(s));
    carryKnownValues(fromSessionId, parts.join("\n"));
  }
  const resolve = service.foreignResolver(fromSessionId, scope.sessionId);
  const source = fromSessionId ? service.prefixOf(fromSessionId) : null;
  const translated = scope.translateForeignDeep(value, resolve, { ...(source ? { source } : {}), unknown });
  return scope.tokenizeDeep(translated);
}

function eachString(value: unknown, fn: (s: string) => void): void {
  if (typeof value === "string") fn(value);
  else if (Array.isArray(value)) for (const v of value) eachString(v, fn);
  else if (value && typeof value === "object") for (const v of Object.values(value)) eachString(v, fn);
}

/** For the end of a result that carried another chat's text: the tokens `carryFromChat` couldn't translate. "" when none. */
export function unknownTokensNote(unknown: Set<string>): string {
  if (unknown.size === 0) return "";
  const list = [...unknown].slice(0, 12).join(", ");
  return (
    `\n\n[PII mode] Unknown tokens: ${list}${unknown.size > 12 ? ` and ${unknown.size - 12} more` : ""}. They come from another chat and stand for ` +
    "values that can no longer be found (the chat was deleted, or the value is gone), so they mean nothing here: don't use them in a query or call."
  );
}

/** Text that was stored with another chat's tokens, its values put back (the guard masks it again for this chat). */
export function restoredFromSession(sessionId: string | undefined, text: string): string {
  const service = piiService();
  if (!service || !sessionId || !text) return text;
  try {
    if (!service.sessionTokenized(sessionId)) return text;
    return service.restorerForSession(sessionId)?.restore(text) ?? text;
  } catch {
    return text;
  }
}
