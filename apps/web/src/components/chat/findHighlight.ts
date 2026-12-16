/*
 * Find in a chat, on the page: the matches in the messages MessageList has drawn, painted with the CSS Custom
 * Highlight API (`::highlight(rye-find)` / `rye-find-current`, styles/find-bar.css), so neither the text nor the DOM
 * changes. Each message's searchable text carries `data-find-index` (its index in the chat): a user's bubble, a reply
 * segment's Markdown. Parts of a reply that aren't its text (artifact cards, the pause notice, the typing dots) are
 * skipped, so the n-th occurrence on the page is the n-th the data search found (components/shared/findText.ts).
 */

import { findPattern, occurrences } from "../shared/findText";

const ALL = "rye-find";
const CURRENT = "rye-find-current";
const SKIP = ".artifact-cards, .limit-notice, .typing-indicator, .message-prompt, .error-notice, button, [data-find-skip]";

export interface FindTarget {
  index: number;
  occurrence: number;
}

function supported(): boolean {
  return typeof Highlight !== "undefined" && typeof CSS !== "undefined" && "highlights" in CSS;
}

/** The text nodes under `el` that are its readable text, with each one's offset in their joined text. */
function textOf(el: Element): { text: string; nodes: Text[]; starts: number[] } {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => (node.nodeType === Node.ELEMENT_NODE ? ((node as Element).matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT),
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const t = node as Text;
    nodes.push(t);
    starts.push(text.length);
    text += t.data;
  }
  return { text, nodes, starts };
}

/** The node and offset of a position in the joined text (the end of a node rather than the start of the next). */
function pointAt(nodes: Text[], starts: number[], at: number, end: boolean): [Text, number] {
  let i = 0;
  while (i + 1 < nodes.length && (end ? starts[i + 1] < at : starts[i + 1] <= at)) i++;
  return [nodes[i], at - starts[i]];
}

/** Every occurrence of `query` in the drawn messages under `root`, in page order, keyed by message. */
export function findRanges(root: Element, query: string): Map<number, Range[]> {
  const byMessage = new Map<number, Range[]>();
  const pattern = findPattern(query);
  if (!pattern) return byMessage;
  for (const el of root.querySelectorAll<HTMLElement>("[data-find-index]")) {
    const index = Number(el.dataset.findIndex);
    const { text, nodes, starts } = textOf(el);
    if (!nodes.length) continue;
    for (const [from, to] of occurrences(text, pattern)) {
      const range = document.createRange();
      const [startNode, startOffset] = pointAt(nodes, starts, from, false);
      const [endNode, endOffset] = pointAt(nodes, starts, to, true);
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      const list = byMessage.get(index) ?? [];
      list.push(range);
      byMessage.set(index, list);
    }
  }
  return byMessage;
}

/**
 * Paint the matches under `root` and return the current one's range (to scroll to), or null when it isn't drawn.
 * When a message reads with fewer occurrences than its Markdown holds (one in a link's address), the last drawn one
 * stands in.
 */
export function paintFind(root: Element, query: string, current: FindTarget | null): Range | null {
  const byMessage = findRanges(root, query);
  const target = current ? byMessage.get(current.index) : undefined;
  const currentRange = target?.length ? target[Math.min(current!.occurrence, target.length - 1)] : null;
  if (supported()) {
    const all = new Highlight();
    for (const ranges of byMessage.values()) for (const range of ranges) if (range !== currentRange) all.add(range);
    CSS.highlights.set(ALL, all);
    CSS.highlights.set(CURRENT, currentRange ? new Highlight(currentRange) : new Highlight());
  }
  return currentRange;
}

export function clearFind(): void {
  if (!supported()) return;
  CSS.highlights.delete(ALL);
  CSS.highlights.delete(CURRENT);
}
