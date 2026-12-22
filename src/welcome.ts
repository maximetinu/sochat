import { Api } from './api.ts';
import { browserLogin, openUrl, saveSession, transportFor, type Session } from './auth.ts';
import { copyText } from './system.ts';
import { Menu, type Item } from './menu.ts';
import type { Screen, Shell, View } from './shell.ts';
import type { Key } from './terminal.ts';
import { fill, oneLine, S, SPINNER, spinnerFrame, width, wrap, type Line } from './text.ts';

const LOGO = ['┏━┓┏━┓┏━╸╻ ╻┏━┓╺┳╸', '┗━┓┃ ┃┃  ┣━┫┣━┫ ┃ ', '┗━┛┗━┛┗━╸╹ ╹╹ ╹ ╹ '];

/** Sign-in: with the browser or with an API key. */
export class Welcome implements Screen {
  private readonly shell: Shell;
  private readonly done: (session: Session | null) => void;
  private readonly canGoBack: boolean;
  private menu: Menu;
  private message: { text: string; error: boolean } | null;
  private wait: { text: string; cancel: AbortController } | null = null;
  private copied = false;
  private ticker: NodeJS.Timeout;

  constructor(
    shell: Shell,
    options: { message?: { text: string; error: boolean }; canGoBack?: boolean },
    done: (session: Session | null) => void,
  ) {
    this.shell = shell;
    this.message = options.message ?? null;
    this.canGoBack = options.canGoBack ?? false;
    this.done = done;
    this.menu = this.mainMenu();
    this.ticker = setInterval(() => this.wait && shell.draw(), 100);
  }

  private mainMenu(): Menu {
    return new Menu({
      title: 'Sign in',
      items: [
        { label: 'Continue with the browser', detail: 'recommended', act: () => this.browser() },
        { label: 'Use an API key', detail: 'also sends files', more: true, act: () => this.askKey() },
        this.canGoBack
          ? { label: 'Back to the chat', act: () => this.finish(null) }
          : { label: 'Quit', act: () => this.finish(null) },
      ],
    });
  }

  private finish(session: Session | null): void {
    clearInterval(this.ticker);
    this.done(session);
  }

  private back(text?: string, error = false): void {
    this.wait = null;
    this.message = text ? { text, error } : null;
    this.menu = this.mainMenu();
    this.shell.draw();
  }

  private browser(): void {
    const cancel = new AbortController();
    const wait = { text: 'Connecting to SoWork', cancel };
    this.wait = wait;
    this.message = null;
    this.copied = false;
    const stop: Item = { label: 'Cancel', act: () => cancel.abort() };
    this.menu = new Menu({ title: 'Sign in with the browser', items: [stop] });
    const login = browserLogin((url) => {
      openUrl(url);
      wait.text = 'Waiting for you to give access in the browser';
      this.menu = new Menu({
        title: 'Sign in with the browser',
        items: [
          { label: 'Open the page again', act: () => openUrl(url) },
          {
            label: 'Copy the link',
            act: () => {
              copyText(url, this.shell.term);
              this.copied = true;
            },
          },
          stop,
        ],
      });
      this.shell.draw();
    }, cancel.signal);
    this.complete(login, wait);
  }

  private askKey(): void {
    this.message = null;
    this.menu = new Menu({
      title: 'Use an API key',
      note: 'Paste a SoWork API key. It starts with sw_ and it does not show here.',
      mode: 'input',
      mask: true,
      placeholder: 'sw_…',
      items: (key) => [
        { label: key.startsWith('sw_') ? 'Sign in' : 'Paste a key that starts with sw_', act: key.startsWith('sw_') ? () => this.useKey(key) : undefined },
        { label: 'Back', act: () => this.back() },
      ],
    });
  }

  private useKey(key: string): void {
    const wait = { text: 'Checking the key', cancel: new AbortController() };
    this.wait = wait;
    this.menu = new Menu({ title: 'Use an API key', items: [{ label: 'Cancel', act: () => wait.cancel.abort() }] });
    this.complete(Promise.resolve({ kind: 'key', key }), wait);
  }

  /** Check the session, save it, and go to the chat. */
  private complete(login: Promise<Session>, wait: NonNullable<Welcome['wait']>): void {
    const cancelled = new Promise<never>((_, reject) => {
      wait.cancel.signal.addEventListener('abort', () => reject(new Error('Sign-in cancelled.')));
    });
    const work = login.then(async (session) => {
      wait.text = 'Signing in';
      await new Api(transportFor(session)).me();
      wait.cancel.signal.throwIfAborted();
      await saveSession(session);
      return session;
    });
    Promise.race([work, cancelled]).then(
      (session) => this.finish(session),
      (err: unknown) => {
        if (wait.cancel.signal.aborted) this.back();
        else this.back(oneLine(err instanceof Error ? err.message : String(err)), true);
      },
    );
  }

  private choose(item: Item): void {
    void item.act?.();
    this.shell.draw();
  }

  key(key: Key): void {
    if (key.ctrl && key.name === 'c') {
      this.wait?.cancel.abort();
      this.finish(null);
      return;
    }
    const result = this.menu.key(key);
    if (result === 'close') {
      if (this.wait) this.wait.cancel.abort();
      else if (this.menu.options.mode === 'input') this.back();
      else if (this.canGoBack) this.finish(null);
    } else if (result) this.choose(result);
  }

  paste(text: string): void {
    if (this.menu.options.mode === 'input') this.menu.paste(text);
  }

  render(cols: number, rows: number, hover: string | null): View {
    const card = this.menu.render(cols, Math.max(6, rows - 8), hover, (item) => this.choose(item));
    const top: Line[] = [
      ...LOGO.map((l): Line => [{ text: l.slice(0, 6), style: S.accentBold }, { text: l.slice(6), style: '1' }]),
      [{ text: 'SoWork chat in your terminal', style: S.dim }],
      [],
    ];
    if (this.wait) top.push([{ text: `${SPINNER[spinnerFrame()]} `, style: S.accent }, { text: `${this.wait.text}…`, style: '' }], []);
    else if (this.message) {
      const style = this.message.error ? S.error : S.accent;
      top.push(...wrap([{ text: this.message.text, style }], Math.min(70, cols - 4)), []);
    }
    const hint = this.copied ? 'Link copied' : '↑ ↓ move   Enter or → choose   Esc or ← back   or use the mouse';
    const all: Line[] = [...top, ...card.lines, [], [{ text: hint, style: S.dim }]];
    const y0 = Math.max(0, Math.floor((rows - all.length) / 2));
    const x0 = (line: Line) => Math.max(0, Math.floor((cols - line.reduce((n, s) => n + width(s.text), 0)) / 2));
    const lines = Array.from({ length: rows }, (_, i): Line => {
      const line = all[i - y0] ?? [];
      return fill([{ text: ' '.repeat(x0(line)), style: '' }, ...line], cols);
    });
    const dx = x0(card.lines[0] ?? []);
    const dy = y0 + top.length;
    return {
      lines,
      zones: card.zones.map((z) => ({ ...z, x: z.x + dx, y: z.y + dy })),
      cursor: card.cursor && { x: card.cursor.x + dx, y: card.cursor.y + dy },
    };
  }
}
