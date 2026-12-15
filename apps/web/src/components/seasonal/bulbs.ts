/**
 * The Christmas string's bulbs, as pixel sprites at the drawn-pixel scale (one character a drawn pixel, "." empty).
 * Plain data, no React, so the plan (wire.ts) and its test read the same sizes ChristmasLights draws. The user liked
 * the string and asked to try other bulbs ("we could try diff bulb"): `BULB_STYLE` in wire.ts is the one shipped, and
 * a click on a bulb hangs the next style, kept per browser in `localStorage["rye-season-bulb"]` (prefs.ts).
 *
 * Marks: S the cap, s a darker ridge on it, B the glass, D its shaded side, F a paler core (light seen through the
 * glass), W a glint or highlight streak. Each bulb's first `capRows` rows are its cap; the rest is glass, which
 * glows (the halo) and twinkles, while the cap stays lit.
 */

export type BulbStyle = "mini" | "c7" | "c9" | "vintage" | "globe";
/**
 * Every style, in the order a click on the string cycles through them (`nextBulbStyle`): the shipped default
 * (`BULB_STYLE`, c9) first, then vintage, globe, C7 and mini, then round again.
 */
export const BULB_STYLES: readonly BulbStyle[] = ["c9", "vintage", "globe", "c7", "mini"];

/** The style after `style` in `BULB_STYLES`, back to the first after the last. */
export function nextBulbStyle(style: BulbStyle): BulbStyle {
  return BULB_STYLES[(BULB_STYLES.indexOf(style) + 1) % BULB_STYLES.length];
}

export interface BulbSpec {
  /** What the user is shown. */
  label: string;
  /** The usual bulb, and now and then a larger one (only the mini string has those). */
  small: string[];
  big?: string[];
  /** Rows of cap at the top of each sprite. */
  capRows: number;
  /**
   * Rows below the wire the cap starts on. 2 is the garland's lowest full row; a taller bulb clips on a row higher
   * (over the garland's front), so it reaches no lower than the mini string's larger bulb (`LOWEST_BELOW_SAG`).
   */
  clip: number;
  /** About how far apart the lights are, in CSS pixels: the bigger bulbs hang further apart so they don't crowd. */
  gapCss: number;
  /** "round" draws the glow as a soft disc (Euclidean); otherwise it follows the glass's outline (a diamond step). */
  halo?: "round";
}

export const BULBS: Record<BulbStyle, BulbSpec> = {
  // A mini bulb hanging straight from its cap, and now and then a larger one (the user tried round fairy lights
  // beside these and chose these; then found the string "very uniform", hence the odd larger one).
  mini: {
    label: "Mini",
    small: [
      ".S.",
      "SSS",
      "BWB",
      "BBD",
      "BBD",
      ".D.",
    ],
    big: [
      ".SSS.",
      ".SSS.",
      "BWBBB",
      "BWBBD",
      "BBBBD",
      ".BBD.",
      "..D..",
    ],
    capRows: 2,
    clip: 2,
    gapCss: 34,
  },
  // C7: a smaller, rounder cone on a ridged cap, a little wider than the mini.
  c7: {
    label: "C7",
    small: [
      ".sSs.",
      ".sSs.",
      ".BBB.",
      "BWBBD",
      "BWBBD",
      ".BBD.",
      "..D..",
    ],
    capRows: 2,
    clip: 2,
    gapCss: 38,
  },
  // C9: the classic big strawberry cone, broad shoulders tapering to a point, on a wide ridged cap; hung further
  // apart so they don't crowd the garland.
  c9: {
    label: "C9",
    small: [
      ".sSsSs.",
      ".sSsSs.",
      ".BBBBB.",
      "BWBBBBD",
      "BWBBBBD",
      ".BWBBD.",
      "..BBD..",
      "...D...",
    ],
    capRows: 2,
    clip: 1,
    gapCss: 48,
  },
  // Vintage glass: a pear-shaped teardrop, narrow under its cap and round below, with a highlight streak running
  // down one side and a paler core where the filament shows through.
  vintage: {
    label: "Vintage glass",
    small: [
      ".SsS.",
      ".SsS.",
      ".BWB.",
      "BWBBD",
      "BWFBD",
      "BBFBD",
      "BBBBD",
      ".BDD.",
    ],
    capRows: 2,
    clip: 1,
    gapCss: 40,
  },
  // A G-style globe: a small round ball under a short socket, with a soft round glow.
  globe: {
    label: "Globe",
    small: [
      ".SsS.",
      ".SSS.",
      ".BBB.",
      "BWFBB",
      "BWBBD",
      "BBBBD",
      ".BDD.",
    ],
    capRows: 2,
    clip: 2,
    gapCss: 38,
    halo: "round",
  },
};

/**
 * How far below the wire's lowest point (`sag`) a bulb may reach, in rows: the mini string's larger bulb on no lead
 * at the bottom of the deepest swag (cap at `clip` 2, 7 rows). Every style keeps to it, so no bulb hangs lower than
 * the string did, on a phone too, where the first message starts close.
 */
export const LOWEST_BELOW_SAG = 9;

/** Rows a style's tallest bulb takes (cap and glass). */
export function bulbRows(spec: BulbSpec): number {
  return Math.max(spec.small.length, spec.big?.length ?? 0);
}

/** Columns a style's usual bulb takes. */
export function bulbCols(spec: BulbSpec): number {
  return spec.small[0].length;
}

/** A style by name, or undefined for anything else (a stale or mistyped override). */
export function bulbStyleFrom(raw: string | null | undefined): BulbStyle | undefined {
  return BULB_STYLES.find((s) => s === raw?.trim().toLowerCase());
}
