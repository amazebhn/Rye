/**
 * What the board says about its cards for the canvas and the Read view (notes with sources, 2026-12-14), as plain
 * functions: tested from packages/agent-core/tests/boards-web.test.ts. The grouping itself (questions with their
 * answers, notes, data, files and links) is the shared `readSections`, which Copy as Markdown and the agent's
 * outline follow too.
 */

import { answersOf, cardLabel, cardRef, chartSource, needsSource, readSections, sourcesOf, type BoardCard, type BoardLink, type ReadSections } from "@rye/shared";
import type { CardFacts } from "./BoardCardView";

/** Each card's facts: its sources, "No source yet", a chart's result, a question's answers. */
export function cardFacts(cards: readonly BoardCard[], links: readonly BoardLink[]): Map<number, CardFacts> {
  const out = new Map<number, CardFacts>();
  for (const c of cards) {
    if (c.kind === "note") {
      const q = c.mark === "question" || c.mark === "answered";
      out.set(c.id, { sources: sourcesOf(c, cards, links), noSource: needsSource(c, links), ...(q ? { answers: answersOf(c, cards, links).length } : {}) });
    } else if (c.kind === "chart") {
      const from = chartSource(c, cards, links);
      out.set(c.id, { sources: [], noSource: false, ...(from ? { chartFrom: from.number } : {}) });
    }
  }
  return out;
}

/** Whether two cards' facts draw the same (the canvas's card memo). */
export function sameFacts(a: CardFacts | undefined, b: CardFacts | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.noSource === b.noSource &&
    a.chartFrom === b.chartFrom &&
    a.answers === b.answers &&
    a.sources.length === b.sources.length &&
    a.sources.every((s, i) => s.id === b.sources[i].id)
  );
}

/** The words a card is found by in the Read view's search: its number, title, text, a result's columns, a link's target. */
export function readText(card: BoardCard): string {
  const parts = [cardRef(card.number), card.title, card.body];
  if (card.data.result) parts.push(card.data.result.label, card.data.result.columns.join(" "));
  if (card.data.link) parts.push(card.data.link.label ?? "", card.data.link.ref);
  if (card.data.attachment) parts.push(card.data.attachment.name);
  return parts.filter(Boolean).join(" ").toLowerCase();
}

/**
 * The Read view's sections narrowed by a search: a card shows when every word is in its text; a question shows when
 * it or any of its answers match (with only the answers that match, unless the question itself does).
 */
export function filterSections(sections: ReadSections, query: string): ReadSections {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return sections;
  const hit = (c: BoardCard) => {
    const t = readText(c);
    return words.every((w) => t.includes(w));
  };
  return {
    questions: sections.questions.flatMap((q) => {
      if (hit(q.card)) return [q];
      const answers = q.answers.filter(hit);
      return answers.length ? [{ card: q.card, answers }] : [];
    }),
    notes: sections.notes.filter(hit),
    data: sections.data.filter(hit),
    files: sections.files.filter(hit),
  };
}

/** How many cards the sections hold (a question's answers counted once each). */
export function sectionCount(s: ReadSections): number {
  return s.questions.reduce((n, q) => n + 1 + q.answers.length, 0) + s.notes.length + s.data.length + s.files.length;
}

/** The board's stored view: "outline" (before the Read view had its name) reads as "read". */
export function readBoardView(stored: string | null): "canvas" | "read" {
  return stored === "read" || stored === "outline" ? "read" : "canvas";
}

/** At most this many table previews under one card in the Read view. */
export const READ_PREVIEWS_PER_CARD = 2;

/** The Read view's cards in the order they are shown: each question then its answers, the notes, data, files. */
export function readingOrder(sections: ReadSections): BoardCard[] {
  return [...sections.questions.flatMap((q) => [q.card, ...q.answers]), ...sections.notes, ...sections.data, ...sections.files];
}

/**
 * Where each cited result's table preview is shown in the Read view: under the first card citing it in reading order
 * (at most `READ_PREVIEWS_PER_CARD` a card), and nowhere else; later cards citing it show just its chip, "shown
 * above", which goes to that preview. Returns the source's card id → the card showing its preview.
 */
export function previewOwners(sections: ReadSections, facts: ReadonlyMap<number, CardFacts>): Map<number, number> {
  const owners = new Map<number, number>();
  for (const card of readingOrder(sections)) {
    let shown = 0;
    for (const s of facts.get(card.id)?.sources ?? []) {
      if (shown >= READ_PREVIEWS_PER_CARD) break;
      if (!s.data.result || owners.has(s.id)) continue;
      owners.set(s.id, card.id);
      shown++;
    }
  }
  return owners;
}

/** A source chip's words: "c4 Orders by region". */
export const chipLabel = (card: BoardCard): string => `${cardRef(card.number)} ${cardLabel(card, 40)}`;

export { readSections };
