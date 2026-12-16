/**
 * Focus the chat's composer (not Quick chat's or ⌘K's) with the caret at the end of its text, once the page has drawn
 * it: after ⌘K's Tab, so what was typed in search can be written on at once; after New chat, Home and a board's
 * "Start a new chat" (2026-12-14; the user: "New chat doesn't focus input"), since the composer's own focus-on-mount
 * never takes focus from the button that was just clicked.
 *
 * The composer may only appear a few frames later (a board's new chat is loaded first), so it is looked for on each
 * frame for up to `frames` frames.
 */
export function focusComposerAtEnd(frames = 2): void {
  let left = Math.max(1, frames);
  const tryFocus = () => {
    const el = Array.from(document.querySelectorAll<HTMLElement>(".chat-input")).find((input) => !input.closest(".quick-chat, .chat-search-dialog"));
    if (!el) {
      if (--left > 0) requestAnimationFrame(tryFocus);
      return;
    }
    el.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  // Two frames first: the page draws the composer, then lays it out.
  requestAnimationFrame(() => requestAnimationFrame(tryFocus));
}
