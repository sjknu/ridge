// The start-up banner: the R logo (grey ring, blue R) drawn with half-block characters, two pixels per
// character cell, with session facts beside it. Colours degrade from 24-bit to 256 colours to none.

type Rgb = readonly [number, number, number];

const RING_OUTER = { cx: 12.5, cy: 7, rx: 13, ry: 7.4 };
const RING_INNER = { cx: 13.6, cy: 6.6, rx: 8.4, ry: 4.1 };
const WIDTH = 30;
const HEIGHT = 18;

const LETTER_AT = { x: 12, y: 6 };
const LETTER = [
  "##########....",
  "############..",
  "####....#####.",
  "####.....####.",
  "####....#####.",
  "############..",
  "##########....",
  "####..#####...",
  "####...#####..",
  "####....#####.",
  "####.....#####",
  "####......####",
];

const GREY_TOP: Rgb = [203, 206, 208];
const GREY_BOTTOM: Rgb = [132, 131, 139];
const BLUE_TOP: Rgb = [39, 109, 195];
const BLUE_BOTTOM: Rgb = [22, 92, 170];

type Pixel = "ring" | "letter" | undefined;

function pixel(x: number, y: number): Pixel {
  const row = LETTER[y - LETTER_AT.y];
  if (row && row[x - LETTER_AT.x] === "#") return "letter";
  const within = (e: typeof RING_OUTER) => ((x + 0.5 - e.cx) / e.rx) ** 2 + ((y + 0.5 - e.cy) / e.ry) ** 2 <= 1;
  return within(RING_OUTER) && !within(RING_INNER) ? "ring" : undefined;
}

function shade(kind: Exclude<Pixel, undefined>, y: number): Rgb {
  const [from, to] = kind === "ring" ? [GREY_TOP, GREY_BOTTOM] : [BLUE_TOP, BLUE_BOTTOM];
  const t = kind === "ring" ? y / 14 : (y - LETTER_AT.y) / (LETTER.length - 1);
  const mix = (i: 0 | 1 | 2) => Math.round(from[i] + (to[i] - from[i]) * Math.min(1, Math.max(0, t)));
  return [mix(0), mix(1), mix(2)];
}

/** Nearest colour in the 256-colour cube, for terminals without 24-bit colour. */
function cube([r, g, b]: Rgb): number {
  const step = (v: number) => Math.round((v / 255) * 5);
  return 16 + 36 * step(r) + 6 * step(g) + step(b);
}

function paint(depth: number, fg: Rgb | undefined, bg: Rgb | undefined, glyph: string): string {
  if (depth < 8 || (!fg && !bg)) return glyph;
  const code = (base: number, c: Rgb) => (depth >= 24 ? `${base};2;${c[0]};${c[1]};${c[2]}` : `${base};5;${cube(c)}`);
  const codes = [fg && code(38, fg), bg && code(48, bg)].filter(Boolean).join(";");
  return `\x1b[${codes}m${glyph}\x1b[0m`;
}

/** The logo as lines of text. `depth` is the terminal's colour depth in bits (1 means no colour). */
export function logoLines(depth: number): string[] {
  const lines: string[] = [];
  for (let y = 0; y < HEIGHT; y += 2) {
    let line = "";
    for (let x = 0; x < WIDTH; x++) {
      const top = pixel(x, y);
      const bottom = pixel(x, y + 1);
      if (!top && !bottom) line += " ";
      else if (top && bottom) {
        // Without colour a cell holding two different colours is simply a full block.
        line += depth < 8 ? "█" : paint(depth, shade(top, y), shade(bottom, y + 1), "▀");
      } else if (top) line += paint(depth, shade(top, y), undefined, "▀");
      else if (bottom) line += paint(depth, shade(bottom, y + 1), undefined, "▄");
    }
    lines.push(line);
  }
  return lines;
}

export const LOGO_WIDTH = WIDTH;

/** Puts the facts to the right of the logo, vertically centred. */
export function banner(depth: number, facts: string[]): string[] {
  const logo = logoLines(depth);
  const offset = Math.max(0, Math.floor((logo.length - facts.length) / 2));
  const rows = Math.max(logo.length, facts.length + offset);
  const lines: string[] = [];
  for (let i = 0; i < rows; i++) {
    const fact = facts[i - offset];
    lines.push(`  ${logo[i] ?? " ".repeat(WIDTH)}${fact ? `   ${fact}` : ""}`.trimEnd());
  }
  return lines;
}
