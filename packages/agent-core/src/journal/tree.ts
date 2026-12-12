/**
 * The journal's tree (docs/design/journal.md §2): pure functions, no I/O, so folding is deterministic and can be
 * rebuilt from the lines alone.
 *
 * Each owner's lines have sequence numbers (`seq`), given in order and never reused; a chat whose line is rewritten
 * gets a new one (it is recent again) and leaves a hole. Blocks are aligned on those numbers: a level-0 block is the
 * 16 numbers [16k, 16k + 16), a level-L block the 16·2^L numbers starting at a multiple of that. A block is
 * **closed** once every number in it has been given out (`nextSeq` is past its end); only closed blocks are
 * summarised, a level-0 block from its lines and a higher one from its two halves' summaries. A summary keeps the
 * hash of what it was made from (`inputHash`): when that differs from what the block holds now (a line rewritten
 * away, deleted, changed), the summary is stale and is made again.
 */

/** Lines in a level-0 block. */
export const BLOCK = 16;

export const blockSize = (level: number) => BLOCK * 2 ** level;

export interface TreeLine {
  seq: number;
  chatId: string;
  text: string;
  /** When the chat was last active (its line's date). */
  at: number;
  /** The chat's session: whose vault a masked line's tokens are in. */
  sessionId: string;
}

export interface TreeSummary {
  level: number;
  start: number;
  text: string;
  inputHash: string;
  /** Lines it covers, and the dates of the first and last. */
  lines: number;
  firstAt: number;
  lastAt: number;
}

/** A summary that should exist, and what it is made from. */
export interface NeededSummary {
  level: number;
  start: number;
  inputHash: string;
  /** Level 0: the block's lines. Higher: empty (the halves are `children`). */
  lines: TreeLine[];
  /** Higher levels: the halves that have lines, as [level, start]. */
  children: Array<[number, number]>;
  /** Lines covered and their first and last dates. */
  count: number;
  firstAt: number;
  lastAt: number;
}

const hash = (s: string) => Bun.hash(s).toString(36);

/**
 * Every summary the tree should hold now, lowest level first (so a parent comes after its halves), each with the
 * hash of its inputs. Blocks with no lines have none. Pure: the same lines give the same list.
 */
export function neededSummaries(lines: readonly TreeLine[], nextSeq: number): NeededSummary[] {
  const sorted = [...lines].sort((a, b) => a.seq - b.seq);
  const out: NeededSummary[] = [];
  const byKey = new Map<string, NeededSummary>();
  for (let level = 0; blockSize(level) <= nextSeq; level++) {
    const size = blockSize(level);
    for (let start = 0; start + size <= nextSeq; start += size) {
      let need: NeededSummary | null = null;
      if (level === 0) {
        const inBlock = sorted.filter((l) => l.seq >= start && l.seq < start + size);
        if (inBlock.length === 0) continue;
        need = {
          level,
          start,
          inputHash: hash(inBlock.map((l) => `${l.seq}\u0000${l.chatId}\u0000${l.at}\u0000${l.text}`).join("\u0001")),
          lines: inBlock,
          children: [],
          count: inBlock.length,
          firstAt: Math.min(...inBlock.map((l) => l.at)),
          lastAt: Math.max(...inBlock.map((l) => l.at)),
        };
      } else {
        const halves = [byKey.get(`${level - 1}:${start}`), byKey.get(`${level - 1}:${start + size / 2}`)].filter((h): h is NeededSummary => Boolean(h));
        if (halves.length === 0) continue;
        need = {
          level,
          start,
          inputHash: hash(halves.map((h) => `${h.level}:${h.start}:${h.inputHash}`).join("|")),
          lines: [],
          children: halves.map((h) => [h.level, h.start]),
          count: halves.reduce((n, h) => n + h.count, 0),
          firstAt: Math.min(...halves.map((h) => h.firstAt)),
          lastAt: Math.max(...halves.map((h) => h.lastAt)),
        };
      }
      out.push(need);
      byKey.set(`${level}:${start}`, need);
    }
  }
  return out;
}

/** One piece of the read: a summary of a block, or a line word for word. */
export type CoverItem = { kind: "summary"; summary: TreeSummary } | { kind: "line"; line: TreeLine };

/**
 * The lines before `cut` (a seq) read through as few summaries as cover them: from the start, the largest aligned
 * block that ends by `cut` and has a fresh summary (`fresh` holds only summaries whose hash matches), else the lines
 * of that stretch word for word (a block not summarised yet, or one the cut falls inside). Oldest first.
 */
export function cover(lines: readonly TreeLine[], fresh: ReadonlyMap<string, TreeSummary>, cut: number): CoverItem[] {
  const sorted = [...lines].filter((l) => l.seq < cut).sort((a, b) => a.seq - b.seq);
  const items: CoverItem[] = [];
  let p = 0;
  let maxLevel = 0;
  while (blockSize(maxLevel + 1) <= cut) maxLevel++;
  while (p < cut) {
    let taken = false;
    for (let level = maxLevel; level >= 0; level--) {
      const size = blockSize(level);
      if (p % size !== 0 || p + size > cut) continue;
      const s = fresh.get(`${level}:${p}`);
      if (!s) continue;
      items.push({ kind: "summary", summary: s });
      p += size;
      taken = true;
      break;
    }
    if (taken) continue;
    // No summary starts here: this stretch of the level-0 block, line by line.
    const end = Math.min(cut, p - (p % BLOCK) + BLOCK);
    for (const line of sorted) if (line.seq >= p && line.seq < end) items.push({ kind: "line", line });
    p = end;
  }
  return items;
}
