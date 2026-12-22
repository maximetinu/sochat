import { emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { sanitize } from './text.ts';

export interface Key {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  /** Printable text, when the key types something. */
  text: string;
}

/** Columns and rows start at 0. */
export type Mouse = { x: number; y: number } & ({ kind: 'move' | 'down' } | { kind: 'wheel'; dir: -1 | 1 });

export interface Handlers {
  key: (key: Key) => void;
  paste: (text: string) => void;
  mouse: (event: Mouse) => void;
  /** The terminal told its background color. */
  background: (light: boolean) => void;
  resize: () => void;
}

const REPORT = /\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1b\]11;rgb:([\da-f]+)\/([\da-f]+)\/([\da-f]+)(?:\x07|\x1b\\)/gi;
/** The start of a report whose end did not arrive yet. */
const PARTIAL = /\x1b(?:\[(?:<[\d;]*)?|\](?:1(?:1(?:;[^\x07\x1b]*\x1b?)?)?)?)?$/;

/**
 * Takes mouse and color reports out of the input, and gives the rest as text.
 * A report can arrive in two pieces, so an unfinished one waits.
 */
export class Reports {
  private held = '';
  private readonly on: Pick<Handlers, 'mouse' | 'background'>;
  constructor(on: Pick<Handlers, 'mouse' | 'background'>) {
    this.on = on;
  }

  push(chunk: string): string {
    let text = (this.held + chunk).replace(REPORT, (_, b, x, y, end, r, g, blue) => {
      if (b === undefined) {
        const level = (hex: string) => parseInt(hex, 16) / (16 ** hex.length - 1);
        this.on.background(0.299 * level(r) + 0.587 * level(g) + 0.114 * level(blue) > 0.5);
      } else this.mouse(Number(b), Number(x) - 1, Number(y) - 1, end === 'M');
      return '';
    });
    const partial = PARTIAL.exec(text);
    this.held = partial?.[0] ?? '';
    if (partial) text = text.slice(0, partial.index);
    return text;
  }

  /** Nothing else came: what waited was a key, such as Esc. */
  flush(): string {
    const text = this.held;
    this.held = '';
    return text;
  }

  private mouse(button: number, x: number, y: number, pressed: boolean): void {
    if (button & 64) {
      // 66 and 67 are the sideways wheel of a trackpad.
      if (!(button & 2)) this.on.mouse({ kind: 'wheel', x, y, dir: button & 1 ? 1 : -1 });
    } else if (button & 32) this.on.mouse({ kind: 'move', x, y });
    else if (pressed && (button & 3) === 0) this.on.mouse({ kind: 'down', x, y });
  }
}

/** The full-screen terminal: keys, mouse, and only changed rows are written. */
export class Terminal {
  private last: string[] = [];
  private paste: string | null = null;
  private open = false;
  private hand = false;

  get cols(): number {
    return process.stdout.columns || 80;
  }
  get height(): number {
    return process.stdout.rows || 24;
  }

  start(on: Handlers): void {
    this.open = true;
    // Other screen, no automatic wrap (a character that is wider here than we think
    // must not scroll the screen), paste marks, mouse; then ask the background color.
    process.stdout.write('\x1b[?1049h\x1b[?7l\x1b[?2004h\x1b[?1003h\x1b[?1006h\x1b[2J\x1b]11;?\x07');
    process.stdin.setRawMode(true);

    const keys = new PassThrough();
    const reports = new Reports(on);
    const decoder = new StringDecoder('utf8');
    let timer: NodeJS.Timeout | undefined;
    process.stdin.on('data', (chunk: Buffer) => {
      clearTimeout(timer);
      const text = reports.push(decoder.write(chunk));
      if (text) keys.write(text);
      timer = setTimeout(() => {
        const rest = reports.flush();
        if (rest) keys.write(rest);
      }, 25);
    });

    // The second argument shortens the wait that tells Esc from a sequence.
    emitKeypressEvents(keys, { escapeCodeTimeout: 15 } as never);
    keys.on('keypress', (str: string | undefined, key: Partial<Key> & { sequence?: string }) => {
      if (key.name === 'paste-start') {
        this.paste = '';
        return;
      }
      if (key.name === 'paste-end') {
        const text = this.paste ?? '';
        this.paste = null;
        on.paste(sanitize(text));
        return;
      }
      if (this.paste !== null) {
        this.paste += str ?? key.sequence ?? '';
        return;
      }
      const seq = key.sequence ?? '';
      // Shift+Enter and Alt+Enter, as terminals with extended keys send them.
      if (/^\x1b\[(27;[2-4];13~|13;[2-4]u)$/.test(seq)) {
        on.key({ name: 'newline', ctrl: false, meta: false, shift: true, text: '' });
        return;
      }
      const ctrl = key.ctrl ?? false;
      const meta = key.meta ?? false;
      const text = !ctrl && !meta && str && !/[\x00-\x1f\x7f]/.test(str) ? str : '';
      on.key({ name: key.name ?? '', ctrl, meta, shift: key.shift ?? false, text });
    });
    process.stdout.on('resize', () => {
      this.last = [];
      process.stdout.write('\x1b[2J');
      on.resize();
    });
  }

  /** Each row must be as wide as the screen: nothing clears what is left of it. */
  draw(rows: string[], cursor: { x: number; y: number } | null): void {
    if (!this.open) return;
    let out = '\x1b[?2026h\x1b[?25l';
    rows.forEach((row, i) => {
      if (this.last[i] !== row) out += `\x1b[${i + 1};1H\x1b[0m${row}`;
    });
    this.last = rows;
    if (cursor) out += `\x1b[${cursor.y + 1};${cursor.x + 1}H\x1b[?25h`;
    process.stdout.write(out + '\x1b[?2026l');
  }

  /** The hand pointer over something that reacts to a click. */
  pointer(hand: boolean): void {
    if (!this.open || hand === this.hand) return;
    this.hand = hand;
    process.stdout.write(`\x1b]22;${hand ? 'pointer' : 'default'}\x07`);
  }

  /** A desktop notification (OSC 9). The text must already be safe. */
  notify(text: string): void {
    process.stdout.write(`\x1b]9;${text.replace(/;/g, ',')}\x07`);
  }

  copy(text: string): void {
    process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`);
  }

  stop(): void {
    if (!this.open) return;
    this.pointer(false);
    this.open = false;
    process.stdout.write('\x1b[?7h\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[0m\x1b[?1049l');
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
}
