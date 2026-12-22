/** Text for a terminal: safe to print, measured in columns, styled and wrapped. */

export interface Span {
  text: string;
  /** SGR parameters, for example "1;36". Empty for plain text. */
  style: string;
  /** What a click on this text does. */
  hit?: Hit;
}
export type Hit =
  | { kind: 'url'; url: string }
  | { kind: 'thread' }
  | { kind: 'file'; index: number }
  | { kind: 'reaction'; type: string };
export type Line = Span[];

export const S = {
  plain: '',
  bold: '1',
  dim: '2',
  accent: '36',
  accentBold: '1;36',
  link: '4;34',
  code: '33',
  error: '31',
  unread: '1;33',
  /** Row backgrounds. `setTheme` changes them for a light terminal. */
  hover: '48;5;236',
  current: '48;5;238',
  cursor: '48;5;24;97',
};

export function setTheme(light: boolean): void {
  S.hover = light ? '48;5;255' : '48;5;236';
  S.current = light ? '48;5;253' : '48;5;238';
  S.cursor = light ? '48;5;153;30' : '48;5;24;97';
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/**
 * Remove everything that could drive the terminal. Message text, names and
 * file names come from other people, so an escape sequence in them must never
 * reach the screen. Bidirectional overrides go too: they can disguise a link.
 */
export function sanitize(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
}

export function oneLine(text: string): string {
  return sanitize(text).replace(/\s+/g, ' ').trim();
}

const EMOJI = /\p{Emoji_Presentation}|\p{Regional_Indicator}|\ufe0f/u;
const ZERO = /^[\p{Mark}\p{Cf}]+$/u;

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2630 && cp <= 0x2637) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function graphemeWidth(g: string): number {
  const cp = g.codePointAt(0) ?? 0;
  if (cp >= 0x20 && cp < 0x7f && g.length === 1) return 1;
  if (cp < 0x20) return 0;
  if (EMOJI.test(g) || isWide(cp)) return 2;
  return ZERO.test(g) ? 0 : 1;
}

export function width(text: string): number {
  let n = 0;
  for (const g of graphemes(text)) n += graphemeWidth(g);
  return n;
}

export function lineWidth(line: Line): number {
  return line.reduce((n, s) => n + width(s.text), 0);
}

/** Cut to `max` columns, with "…" when something was cut. */
export function truncate(text: string, max: number): string {
  if (max <= 0) return '';
  if (width(text) <= max) return text;
  let out = '';
  let n = 0;
  for (const g of graphemes(text)) {
    const w = graphemeWidth(g);
    if (n + w > max - 1) break;
    out += g;
    n += w;
  }
  return out + '…';
}

export function truncateLine(line: Line, max: number): Line {
  const out: Line = [];
  let left = max;
  for (const span of line) {
    if (left <= 0) break;
    const w = width(span.text);
    if (w > left) {
      out.push({ ...span, text: truncate(span.text, left) });
      break;
    }
    out.push(span);
    left -= w;
  }
  return out;
}

/** Word wrap. Breaks inside a word only when the word is wider than a line. */
export function wrap(line: Line, max: number): Line[] {
  const limit = Math.max(max, 2);
  const rows: Line[] = [];
  let row: Line = [];
  let used = 0;
  const push = (text: string, { style, hit }: Span) => {
    const last = row.at(-1);
    if (last && last.style === style && last.hit === hit) last.text += text;
    else row.push(hit ? { text, style, hit } : { text, style });
    used += width(text);
  };
  const breakRow = () => {
    rows.push(row);
    row = [];
    used = 0;
  };
  for (const span of line) {
    for (const word of span.text.split(/(\s+)/)) {
      if (word === '') continue;
      const w = width(word);
      if (used + w <= limit) {
        push(word, span);
        continue;
      }
      if (/^\s+$/.test(word)) {
        breakRow();
        continue;
      }
      if (used > 0 && w <= limit) breakRow();
      if (w <= limit) {
        push(word, span);
        continue;
      }
      for (const g of graphemes(word)) {
        if (used + graphemeWidth(g) > limit) breakRow();
        push(g, span);
      }
    }
  }
  rows.push(row);
  return rows;
}

/** Exactly `cols` columns: cut or padded, with `base` under every style. */
export function fill(line: Line, cols: number, base = ''): Line {
  const cut = truncateLine(line, cols);
  const out = cut.map((s) => ({ ...s, style: join(base, s.style) }));
  const pad = cols - lineWidth(cut);
  if (pad > 0) out.push({ text: ' '.repeat(pad), style: base });
  return out;
}

/** The columns from `from` to `to`. Half of a wide character becomes a space. */
export function slice(line: Line, from: number, to: number): Line {
  const out: Line = [];
  let at = 0;
  for (const span of line) {
    let text = '';
    for (const g of graphemes(span.text)) {
      const w = graphemeWidth(g);
      const inside = Math.min(at + w, to) - Math.max(at, from);
      if (inside === w && at >= from) text += g;
      else if (inside > 0) text += ' '.repeat(inside);
      at += w;
    }
    if (text) out.push({ ...span, text });
  }
  return out;
}

/** The escape sequences that print a line. */
export function print(line: Line): string {
  return line
    .filter((s) => s.text !== '')
    .map((s) => (s.style ? `\x1b[${s.style}m${s.text}\x1b[0m` : s.text))
    .join('');
}

export const join = (...styles: string[]) => styles.filter(Boolean).join(';');

export const SPINNER = [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'];
export const spinnerFrame = () => Math.floor(Date.now() / 100) % SPINNER.length;
