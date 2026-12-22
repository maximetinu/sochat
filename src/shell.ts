import type { Key, Mouse, Terminal } from './terminal.ts';
import { fill, join, lineWidth, print, S, setTheme, slice, width, type Line } from './text.ts';

/** A part of one row that reacts to the mouse. Later zones are on top. */
export interface Zone {
  /** Zones with the same id light up together. */
  id: string;
  x: number;
  y: number;
  w: number;
  click?: (x: number, y: number) => void;
  wheel?: (dir: -1 | 1) => void;
}

export interface View {
  lines: Line[];
  zones: Zone[];
  cursor: { x: number; y: number } | null;
}

export interface Screen {
  key(key: Key): void;
  paste(text: string): void;
  /** `hover` is the id of the zone under the pointer. */
  render(cols: number, rows: number, hover: string | null): View;
}

/** Shows one screen at a time and gives it the keyboard and the mouse. */
export class Shell {
  readonly term: Terminal;
  private screen: Screen | null = null;
  private zones: Zone[] = [];
  private mouse: { x: number; y: number } | null = null;
  private queued = false;

  constructor(term: Terminal) {
    this.term = term;
  }

  start(): void {
    this.term.start({
      key: (key) => {
        // The pointer stays where it was, so it must not light up a row now.
        this.mouse = null;
        this.screen?.key(key);
        this.draw();
      },
      paste: (text) => {
        this.screen?.paste(text);
        this.draw();
      },
      mouse: (event) => this.onMouse(event),
      background: (light) => {
        setTheme(light);
        this.draw();
      },
      resize: () => this.draw(),
    });
  }

  show(screen: Screen | null): void {
    this.screen = screen;
    this.zones = [];
    this.draw();
  }

  draw(): void {
    if (this.queued) return;
    this.queued = true;
    setImmediate(() => {
      this.queued = false;
      this.drawNow();
    });
  }

  private at(x: number, y: number, able: (z: Zone) => unknown): Zone | undefined {
    return this.zones.findLast((z) => z.y === y && x >= z.x && x < z.x + z.w && able(z));
  }

  private hover(): string | null {
    return (this.mouse && this.at(this.mouse.x, this.mouse.y, (z) => z.click)?.id) ?? null;
  }

  private onMouse(event: Mouse): void {
    const before = this.hover();
    this.mouse = { x: event.x, y: event.y };
    if (event.kind === 'move') {
      if (this.hover() !== before) this.draw();
      return;
    }
    if (event.kind === 'wheel') this.at(event.x, event.y, (z) => z.wheel)?.wheel?.(event.dir);
    else this.at(event.x, event.y, (z) => z.click)?.click?.(event.x, event.y);
    this.draw();
  }

  private drawNow(): void {
    if (!this.screen) return;
    const { cols, height } = this.term;
    const hover = this.hover();
    let view = this.screen.render(cols, height, hover);
    this.zones = view.zones;
    // What is under the pointer can change when the rows move.
    const now = this.hover();
    if (now !== hover) {
      view = this.screen.render(cols, height, now);
      this.zones = view.zones;
    }
    this.term.pointer(now !== null && now !== '');
    this.term.draw(view.lines.slice(0, height).map(print), view.cursor);
  }
}

/** Put a card over a view. The view behind gets dim and does not react. */
export function overlay(under: View, card: View, cols: number, outside: () => void): View {
  const w = lineWidth(card.lines[0] ?? []);
  const x = Math.max(0, Math.floor((cols - w) / 2));
  const y = Math.max(0, Math.floor((under.lines.length - card.lines.length) / 3));
  const lines = under.lines.map((line, i) => {
    const back = line.map((s) => ({ text: s.text, style: S.dim }));
    const row = card.lines[i - y];
    return row ? [...slice(back, 0, x), ...row, ...slice(back, x + w, cols)] : back;
  });
  return {
    lines,
    zones: [
      ...lines.map((_, i): Zone => ({ id: '', x: 0, y: i, w: cols, click: outside })),
      ...card.lines.map((_, i): Zone => ({ id: '', x, y: y + i, w, click: () => {} })),
      ...card.zones.map((z) => ({ ...z, x: z.x + x, y: z.y + y })),
    ],
    cursor: card.cursor && { x: card.cursor.x + x, y: card.cursor.y + y },
  };
}

/** A border with a title around rows that are `w - 2` columns wide. */
export function frame(rows: Line[], w: number, title: string, color: string = S.accent): Line[] {
  const side = { text: '│', style: color };
  const name = title ? fill([{ text: ` ${title} `, style: '1' }], Math.min(width(title) + 2, w - 4)) : [];
  const used = lineWidth(name);
  return [
    [{ text: '╭─', style: color }, ...name, { text: `${'─'.repeat(Math.max(0, w - 3 - used))}╮`, style: color }],
    ...rows.map((r) => [side, ...fill(r, w - 2), side]),
    [{ text: `╰${'─'.repeat(w - 2)}╯`, style: color }],
  ];
}

/** Text that works as a button: it lights up under the pointer. */
export function button(text: string, id: string, hover: string | null, style = S.accent): Line[number] {
  return { text, style: hover === id ? join(style, '1;7') : style };
}
