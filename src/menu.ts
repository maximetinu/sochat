import { rank } from './commands.ts';
import { Editor } from './editor.ts';
import { frame, type View, type Zone } from './shell.ts';
import type { Key } from './terminal.ts';
import { fill, lineWidth, oneLine, S, truncate, width, wrap, type Line } from './text.ts';

export interface Item {
  label: string;
  detail?: string;
  /** No `act`: a heading, or a plain row of information. */
  act?: () => void | Promise<void>;
  heading?: boolean;
  /** Shows "›": it opens another menu. */
  more?: boolean;
  danger?: boolean;
}

export interface MenuOptions {
  title: string;
  note?: string;
  /** With a function, the menu gives the typed text and does not filter. */
  items: Item[] | ((typed: string) => Item[]);
  /** `list`: typing filters, the text shows only then. `input`: a text box. */
  mode?: 'list' | 'filter' | 'input';
  placeholder?: string;
  typed?: string;
  mask?: boolean;
  empty?: string;
  start?: number;
}

/** A list to choose from, and optionally a text box over it. */
export class Menu {
  readonly options: MenuOptions;
  parent: Menu | null = null;
  private editor = new Editor();
  private at = 0;
  private top = 0;
  private follow = true;

  constructor(options: MenuOptions) {
    this.options = options;
    this.editor.set(options.typed ?? '');
    this.at = options.start ?? 0;
    this.settle(1);
  }

  get typed(): string {
    return this.editor.text;
  }

  items(): Item[] {
    const { items } = this.options;
    if (typeof items === 'function') return items(this.typed.trim());
    if (!this.typed.trim()) return items;
    return rank(items.filter((i) => !i.heading), this.typed, (i) => `${i.label} ${i.detail ?? ''}`);
  }

  paste(text: string): void {
    this.editor.insert(oneLine(text));
    this.reset();
  }

  /** `close` and a chosen item are for the owner of the menu. */
  key(key: Key): 'close' | Item | null {
    const input = this.options.mode === 'input';
    const inText = input && !this.editor.empty;
    if (key.name === 'escape' || (key.name === 'left' && !(inText && !this.editor.atStart))) return 'close';
    if (key.name === 'return' || key.name === 'enter' || (key.name === 'right' && !(inText && !this.editor.atEnd))) {
      const item = this.items()[this.at];
      return item?.act ? item : null;
    }
    if (key.name === 'up' || (key.name === 'tab' && key.shift) || (key.ctrl && key.name === 'p')) this.move(-1);
    else if (key.name === 'down' || key.name === 'tab' || (key.ctrl && key.name === 'n')) this.move(1);
    else if (key.name === 'pageup') this.jump(-10);
    else if (key.name === 'pagedown') this.jump(10);
    else if (key.text) {
      this.editor.insert(key.text);
      this.reset();
    } else if (this.editor.key(key.name, key.ctrl, key.meta) && /backspace|delete|w/.test(key.name)) this.reset();
    return null;
  }

  private reset(): void {
    this.at = 0;
    this.settle(1);
  }

  /** Go around at the ends, and skip the headings. */
  private move(dir: -1 | 1): void {
    const n = this.items().length;
    if (n === 0) return;
    this.at = (this.at + dir + n) % n;
    this.settle(dir);
  }

  private jump(by: number): void {
    this.at = Math.min(Math.max(this.at + by, 0), Math.max(0, this.items().length - 1));
    this.settle(by < 0 ? -1 : 1);
  }

  private settle(dir: -1 | 1): void {
    const items = this.items();
    for (let i = 0; i < items.length && items[this.at]?.heading; i++) {
      this.at = (this.at + dir + items.length) % items.length;
    }
    this.follow = true;
  }

  render(cols: number, rows: number, hover: string | null, choose: (item: Item) => void): View {
    const { title, note, mode = 'list', placeholder, mask, empty } = this.options;
    const items = this.items();
    this.at = Math.min(this.at, Math.max(0, items.length - 1));
    const widest = Math.max(
      width(title) + 6,
      note ? 50 : 0,
      mode === 'list' ? 30 : 56,
      ...items.map((i) => width(i.label) + (i.detail ? width(i.detail) + 3 : 0) + 10),
    );
    const w = Math.max(20, Math.min(widest, 92, cols - 4));
    const inner = w - 2;
    const head: Line[] = [];
    if (note) {
      for (const row of note.split('\n')) head.push(...wrap([{ text: row, style: S.dim }], inner - 2).map(pad));
      head.push([]);
    }
    let cursor: View['cursor'] = null;
    if (mode !== 'list' || !this.editor.empty) {
      const shown = mask ? '•'.repeat(this.typed.length) : this.typed;
      const before = mask ? '•'.repeat(this.editor.before.length) : this.editor.before;
      const space = inner - 5;
      // Keep the end of a long text in view.
      const cut = Math.max(0, width(before) - space);
      const text = cut > 0 ? [...shown].slice(cut).join('') : shown;
      const line: Line = [{ text: mode === 'input' ? ' › ' : ' ⌕ ', style: S.accentBold }, { text, style: '' }];
      if (this.editor.empty) line.push({ text: placeholder ?? 'Type to filter', style: S.dim });
      cursor = { x: 4 + width(before) - cut, y: head.length + 1 };
      head.push(line, [{ text: '─'.repeat(inner), style: S.dim }]);
    }
    const space = Math.max(1, rows - head.length - 4);
    const maxTop = Math.max(0, items.length - space);
    if (this.follow) {
      const from = items[this.at - 1]?.heading ? this.at - 1 : this.at;
      this.top = Math.min(Math.max(this.top, this.at - space + 1), from);
    }
    this.top = Math.min(Math.max(this.top, 0), maxTop);

    const zones: Zone[] = [];
    const list = items.slice(this.top, this.top + space).map((item, i): Line => {
      const index = this.top + i;
      const y = head.length + 1 + i;
      const id = `menu:${index}`;
      if (item.act) {
        zones.push({
          id,
          x: 1,
          y,
          w: inner,
          click: () => {
            this.at = index;
            choose(item);
          },
        });
      }
      return row(item, inner, index === this.at && !!item.act, hover === id);
    });
    if (items.length === 0) list.push([{ text: `  ${empty ?? 'Nothing found'}`, style: S.dim }]);
    const lines = frame([...head, ...list], w, title);
    const wheel = (dir: -1 | 1) => {
      this.follow = false;
      this.top += dir * 3;
    };
    zones.unshift(...lines.map((_, y): Zone => ({ id: '', x: 0, y, w, wheel })));
    if (items.length > space) {
      const text = ` ${this.at + 1}/${items.length} `;
      lines[lines.length - 1] = [
        { text: `╰${'─'.repeat(Math.max(0, w - 3 - width(text)))}`, style: S.accent },
        { text, style: S.dim },
        { text: '─╯', style: S.accent },
      ];
    }
    return { lines, zones, cursor };
  }
}

const pad = (line: Line): Line => [{ text: ' ', style: '' }, ...line];

function row(item: Item, cols: number, isAt: boolean, isHover: boolean): Line {
  if (item.heading) return fill([{ text: ` ${item.label}`, style: S.dim }], cols);
  const end = item.more ? ' › ' : ' ';
  const detail = truncate(oneLine(item.detail ?? ''), Math.floor(cols * 0.68));
  const label = truncate(oneLine(item.label), Math.max(8, cols - width(detail) - width(end) - 4));
  const line: Line = [
    { text: isAt ? ' ❯ ' : '   ', style: isAt ? '1' : '' },
    { text: label, style: item.danger ? S.error : isAt ? '1' : '' },
  ];
  const gap = Math.max(1, cols - lineWidth(line) - width(detail) - width(end));
  line.push({ text: ' '.repeat(gap), style: '' }, { text: detail, style: isAt ? '' : S.dim }, { text: end, style: '' });
  return fill(line, cols, isAt ? S.cursor : isHover ? S.hover : '');
}
