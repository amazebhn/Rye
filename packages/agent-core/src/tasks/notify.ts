/**
 * The server's own notification, for a reminder that comes due while no Rye tab is open
 * (docs/design/tasks.md §6): browser notifications need a tab, the operating system's don't.
 *
 * - macOS: `osascript -e 'display notification "…" with title "…"'`.
 * - Linux: `notify-send`, where it is installed.
 * - Anywhere else there is none, and the reminder waits for the next tab.
 *
 * **The text is the user's (a task's title), so it is never trusted:** it reaches AppleScript as a
 * string literal with `\` and `"` escaped and control characters removed (`appleScriptString`), and
 * the command is run as an argument list, never through a shell.
 *
 * `[tasks] native_notifications = false` (or `RYE_TASKS_NATIVE_NOTIFICATIONS=0`) turns it off.
 * Tests inject their own notifier; nothing in the tests or the benchmark sends a real one.
 */

export interface NativeNotice {
  title: string;
  body: string;
}

/** Shows a notice outside the browser. False (or a rejection) means it could not be shown. */
export type NativeNotifier = (notice: NativeNotice) => boolean | Promise<boolean>;

const TITLE_MAX = 80;
const BODY_MAX = 240;

/** Control characters and the Unicode line and paragraph separators: anything that could end a line. */
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

/** One line of plain text, cut to `max`. */
export function plainLine(text: string, max: number): string {
  const line = text.replace(BREAKS, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** `text` as an AppleScript string literal: quotes and backslashes escaped, nothing else can end it. */
export function appleScriptString(text: string): string {
  return `"${text.replace(BREAKS, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The command that shows `notice` on this platform, as an argument list; null where there is none. */
export function nativeNotifyCommand(
  notice: NativeNotice,
  platform: string = process.platform,
  which: (bin: string) => string | null = (bin) => Bun.which(bin),
): string[] | null {
  const title = plainLine(notice.title, TITLE_MAX) || "Rye";
  const body = plainLine(notice.body, BODY_MAX);
  if (platform === "darwin") {
    return ["osascript", "-e", `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`];
  }
  if (platform === "linux" && which("notify-send")) {
    // "--" ends the options, so a title that starts with a dash is still a title.
    return ["notify-send", "--app-name=Rye", "--", title, body];
  }
  return null;
}

/** The real notifier for this machine, or null where the platform has none. */
export function systemNotifier(platform: string = process.platform): NativeNotifier | null {
  if (nativeNotifyCommand({ title: "Rye", body: "" }, platform) === null) return null;
  return async (notice) => {
    const command = nativeNotifyCommand(notice, platform);
    if (!command) return false;
    try {
      const proc = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const timer = setTimeout(() => proc.kill(), 5_000);
      const code = await proc.exited;
      clearTimeout(timer);
      return code === 0;
    } catch {
      return false;
    }
  };
}
