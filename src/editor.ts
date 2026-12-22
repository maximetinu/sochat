import { graphemes, width } from './text.ts';

/** The message box: text and a cursor, counted in graphemes. */
export class Editor {
  private chars: string[] = [];
  private at = 0;

  get text(): string {
    return this.chars.join('');
  }
  get before(): string {
    return this.chars.slice(0, this.at).join('');
  }
  get empty(): boolean {
    return this.chars.length === 0;
  }
  get atStart(): boolean {
    return this.at === 0;
  }
  get atEnd(): boolean {
    return this.at === this.chars.length;
  }

  set(text: string): void {
    this.chars = graphemes(text);
    this.at = this.chars.length;
  }

  insert(text: string): void {
    const head = graphemes(this.before + text);
    this.chars = [...head, ...this.chars.slice(this.at)];
    this.at = head.length;
  }

  /** Replace the last `count` characters before the cursor. */
  replaceBefore(count: number, text: string): void {
    const head = graphemes(this.before.slice(0, this.before.length - count) + text);
    this.chars = [...head, ...this.chars.slice(this.at)];
    this.at = head.length;
  }

  /** Returns false when the key is not an editing key. */
  key(name: string, ctrl: boolean, meta: boolean): boolean {
    const word = ctrl || meta;
    if (name === 'backspace' && !word) this.cut(this.at - 1, this.at);
    else if ((name === 'backspace' && word) || (name === 'w' && ctrl)) this.cut(this.wordLeft(), this.at);
    else if (name === 'delete') this.cut(this.at, this.at + 1);
    else if ((name === 'left' && word) || (name === 'b' && meta)) this.at = this.wordLeft();
    else if ((name === 'right' && word) || (name === 'f' && meta)) this.at = this.wordRight();
    else if (name === 'left') this.at = Math.max(0, this.at - 1);
    else if (name === 'right') this.at = Math.min(this.chars.length, this.at + 1);
    else if (name === 'home' || (name === 'a' && ctrl)) this.at = this.lineStart(this.at);
    else if (name === 'end' || (name === 'e' && ctrl)) this.at = this.lineEnd(this.at);
    else return false;
    return true;
  }

  /** Move one line up or down. Returns false at the first or last line. */
  vertical(dir: -1 | 1): boolean {
    const start = this.lineStart(this.at);
    const col = this.at - start;
    if (dir < 0) {
      if (start === 0) return false;
      this.at = Math.min(this.lineStart(start - 1) + col, start - 1);
    } else {
      const end = this.lineEnd(this.at);
      if (end === this.chars.length) return false;
      this.at = Math.min(end + 1 + col, this.lineEnd(end + 1));
    }
    return true;
  }

  /** Rows of at most `cols` columns, and where the cursor is in them. */
  layout(cols: number): { rows: string[]; row: number; col: number } {
    const { rows, spots } = this.spots(cols);
    return { rows, ...(spots[this.at] ?? { row: 0, col: 0 }) };
  }

  /** Put the cursor at the character nearest to a clicked place. */
  place(cols: number, row: number, col: number): void {
    let best = 0;
    this.spots(cols).spots.forEach((s, i) => {
      if (s.row < row || (s.row === row && s.col <= col)) best = i;
    });
    this.at = best;
  }

  /** The place of each character, and of the end of the text. */
  private spots(cols: number): { rows: string[]; spots: { row: number; col: number }[] } {
    const rows = [''];
    const spots: { row: number; col: number }[] = [];
    let used = 0;
    const next = () => {
      rows.push('');
      used = 0;
    };
    for (const c of this.chars) {
      const w = c === '\n' ? 0 : width(c);
      if (used + w > cols) next();
      spots.push({ row: rows.length - 1, col: used });
      if (c === '\n') next();
      else {
        rows[rows.length - 1] += c;
        used += w;
      }
    }
    if (used >= cols) next();
    spots.push({ row: rows.length - 1, col: used });
    return { rows, spots };
  }

  private cut(from: number, to: number): void {
    const start = Math.max(0, from);
    this.chars.splice(start, to - start);
    this.at = start;
  }
  private lineStart(at: number): number {
    return at === 0 ? 0 : this.chars.lastIndexOf('\n', at - 1) + 1;
  }
  private lineEnd(at: number): number {
    const i = this.chars.indexOf('\n', at);
    return i < 0 ? this.chars.length : i;
  }
  private wordLeft(): number {
    let i = this.at;
    while (i > 0 && /\s/.test(this.chars[i - 1] ?? '')) i--;
    while (i > 0 && !/\s/.test(this.chars[i - 1] ?? '')) i--;
    return i;
  }
  private wordRight(): number {
    let i = this.at;
    while (i < this.chars.length && /\s/.test(this.chars[i] ?? '')) i++;
    while (i < this.chars.length && !/\s/.test(this.chars[i] ?? '')) i++;
    return i;
  }
}
