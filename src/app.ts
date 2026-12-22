import { open as openFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join as joinPath, resolve } from 'node:path';
import { ApiError, type Attachment, type Message, type User } from './api.ts';
import { openUrl } from './auth.ts';
import { COMMANDS, KEYS, names, rank, splitPath, withMentions } from './commands.ts';
import { Editor } from './editor.ts';
import { hardBreaks, links, markdown, softBreaks } from './markdown.ts';
import { Menu, type Item, type MenuOptions } from './menu.ts';
import { button, overlay, type Screen, type Shell, type View, type Zone } from './shell.ts';
import { plain, type Conv, type Store } from './store.ts';
import { copyText } from './system.ts';
import type { Key } from './terminal.ts';
import {
  fill, join, lineWidth, oneLine, S, sanitize, SPINNER, spinnerFrame, truncate, width, wrap,
  type Hit, type Line, type Span,
} from './text.ts';

interface Suggestion {
  label: string;
  detail: string;
  insert: string;
  /** Link target, when the text must become a mention. */
  target?: string;
}

/** Why the chat closed. */
export type Outcome = 'quit' | 'signout' | 'switch' | Error;
type Focus = 'side' | 'list' | 'box';

const REACTIONS: [emoji: string, name: string][] = [
  ['👍', '+1'], ['❤️', 'heart'], ['😂', 'joy'], ['🎉', 'tada'], ['👀', 'eyes'], ['🙏', 'pray'],
  ['🔥', 'fire'], ['🚀', 'rocket'], ['✅', 'white_check_mark'], ['💯', '100'], ['👏', 'clap'],
  ['😮', 'open_mouth'], ['😢', 'cry'], ['🤔', 'thinking_face'], ['👎', '-1'], ['👋', 'wave'],
];
const NAME_COLORS = ['36', '35', '32', '33', '34', '91', '92', '95', '96'];
const SECTIONS = { unread: 'UNREAD', channel: 'CHANNELS', workspace: 'DIRECT MESSAGES', external: 'EXTERNAL', support: 'SUPPORT' };
const OPEN_EVERY = 4_000;
const LISTS_EVERY = 15_000;
const FULL_EVERY = 5 * 60_000;
const IDLE_AFTER = 5 * 60_000;

const SEARCH = '@search';
const MENU = '@menu';

export class App implements Screen {
  private readonly store: Store;
  private readonly shell: Shell;
  private readonly account: 'browser' | 'key' | 'env';
  private readonly finish: (outcome: Outcome) => void;
  private editor = new Editor();
  private drafts = new Map<string, string>();
  private mentions = new Map<string, string>();
  private suggestAt = 0;
  private suggestOff = false;

  private focus: Focus = 'box';
  private popup: Menu | null = null;
  /** The menu that the last choice came from: "back" returns to it. */
  private cameFrom: Menu | null = null;

  private sidebarOn = true;
  /** The highlighted row of the sidebar: a conversation, SEARCH or MENU. */
  private sideAt = SEARCH;
  private sideTop = 0;
  private sideFollow = true;

  private selected: string | null = null;
  /** The message that holds the scroll place. Without it, the end shows. */
  private anchor: { id: string; row: number } | null = null;
  private view = { ids: [] as string[], starts: new Map<string, number>(), total: 0, height: 1, top: 0 };
  private cache = new WeakMap<Message, { key: string; lines: Line[] }>();
  private boxWidth = 10;

  private status: { text: string; error: boolean } | null = null;
  private statusTimer: NodeJS.Timeout | undefined;
  private busy = 1;
  private sending = 0;
  private loadingOlder = false;
  private lastKey = Date.now();
  private stopped = false;
  private timers: NodeJS.Timeout[] = [];

  constructor(store: Store, shell: Shell, account: 'browser' | 'key' | 'env', finish: (outcome: Outcome) => void) {
    this.store = store;
    this.shell = shell;
    this.account = account;
    this.finish = (outcome) => {
      if (this.stopped) return;
      this.stop();
      finish(outcome);
    };
  }

  run(): void {
    this.store.onChange = () => this.draw();
    this.store.onNotify = (text) => this.shell.term.notify(text);
    const spin = setInterval(() => {
      if (this.busy > 0 || this.sending > 0) this.draw();
    }, 100);
    this.timers.push(spin);
    this.load();
  }

  private load(): void {
    this.busy = 1;
    void this.store.start().then(
      () => {
        this.busy = 0;
        this.sideAt = this.store.currentId ?? SEARCH;
        this.draw();
        if (this.stopped) return;
        let full = Date.now();
        this.poll(OPEN_EVERY, () => this.store.refresh());
        this.poll(LISTS_EVERY, async () => {
          if (Date.now() - full > FULL_EVERY) {
            await this.store.loadAll();
            full = Date.now();
          } else await this.store.syncLists();
        });
      },
      (err: unknown) => {
        this.busy = 0;
        if (this.stopped) return;
        const error = err instanceof Error ? err : new Error(String(err));
        if (err instanceof ApiError && err.code === 'signed_out') return this.finish(error);
        this.menu('SoWork did not load', [
          { label: 'Try again', act: () => this.load() },
          { label: 'Sign in with another account', act: () => this.finish('switch') },
          { label: 'Quit', act: () => this.finish('quit') },
        ], { note: oneLine(error.message) });
      },
    );
  }

  private stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    clearTimeout(this.statusTimer);
  }

  /** Repeat a read, one at a time, and slow down when nobody is here. */
  private poll(every: number, work: () => Promise<void>): void {
    const index = this.timers.push(setTimeout(() => {}, 0)) - 1;
    const next = () => {
      if (this.stopped) return;
      const idle = Date.now() - this.lastKey > IDLE_AFTER;
      const wait = every * (idle ? 3 : 1) * (this.store.problem ? 2 : 1);
      this.timers[index] = setTimeout(async () => {
        try {
          await this.store.quietly(work);
        } catch (err) {
          this.finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        next();
      }, wait);
    };
    next();
  }

  private guard(work: () => Promise<void> | void): void {
    this.busy++;
    void (async () => {
      try {
        await work();
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (err instanceof ApiError && err.code === 'signed_out') this.finish(error);
        else this.say(oneLine(error.message), true);
      }
      this.busy--;
      this.draw();
    })();
  }

  private say(text: string, error = false): void {
    clearTimeout(this.statusTimer);
    this.status = text ? { text, error } : null;
    if (text && !text.endsWith('…')) {
      this.statusTimer = setTimeout(() => {
        this.status = null;
        this.draw();
      }, error ? 10_000 : 4_000);
    }
    this.draw();
  }

  private draw(): void {
    if (!this.stopped) this.shell.draw();
  }

  // ─── Conversations ────────────────────────────────────────────────────────

  private draftKey(): string {
    return `${this.store.currentId ?? ''}/${this.store.threadId ?? ''}`;
  }

  /** Move to another place: the text in the box stays with the old place. */
  private go(move: () => Promise<void>, focus: Focus = 'box'): void {
    this.guard(async () => {
      let key = this.draftKey();
      if (this.editor.empty) this.drafts.delete(key);
      else this.drafts.set(key, this.editor.text);
      this.selected = null;
      this.anchor = null;
      this.focus = focus;
      // The place can change now, and again when the answer arrives.
      const arrive = () => {
        if (this.draftKey() === key) return;
        key = this.draftKey();
        this.editor.set(this.drafts.get(key) ?? '');
        this.sideAt = this.store.currentId ?? SEARCH;
        this.sideFollow = true;
      };
      const done = move();
      arrive();
      await done;
      arrive();
    });
  }
  private openConv(id: string): void {
    this.go(() => this.store.open(id));
  }
  private openThread(message: Message): void {
    this.go(() => this.store.openThread(message));
  }
  private closeThread(): void {
    const root = this.store.threadId;
    this.go(async () => {
      this.store.threadId = null;
    }, 'list');
    // Back to the message that the thread belongs to.
    if (root && this.messages().some((m) => m.id === root)) {
      this.selected = root;
      this.anchor = { id: root, row: Math.floor(this.view.height / 3) };
    } else this.focus = 'box';
  }

  private step(dir: 1 | -1, unreadOnly = false): void {
    const list = this.store.sidebar();
    const at = list.findIndex((c) => c.id === this.store.currentId);
    for (let i = 1; i <= list.length; i++) {
      const conv = list[(at + dir * i + list.length * 2) % list.length];
      if (conv && (!unreadOnly || conv.unread)) return this.openConv(conv.id);
    }
    if (unreadOnly) this.say('Nothing unread');
  }

  private messages(): Message[] {
    const { threadId, currentId } = this.store;
    if (threadId) {
      const t = this.store.threads.get(threadId);
      return t ? [t.parent, ...t.messages] : [];
    }
    return (currentId && this.store.panes.get(currentId)?.messages) || [];
  }

  // ─── Keys ─────────────────────────────────────────────────────────────────

  key(key: Key): void {
    this.lastKey = Date.now();
    this.cameFrom = null;
    if (key.ctrl && key.name === 'c') {
      if (this.popup) this.popup = null;
      else if (this.editor.empty) this.finish('quit');
      else this.editor.set('');
    } else if (this.popup) {
      const result = this.popup.key(key);
      if (result === 'close') this.popup = this.popup.parent;
      else if (result) this.choose(result);
    } else if (key.ctrl && key.name === 'k') this.goTo();
    else if (key.ctrl && (key.name === 'n' || key.name === 'p')) this.step(key.name === 'n' ? 1 : -1);
    else if (key.ctrl && key.name === 'u') this.step(1, true);
    else if (key.ctrl && key.name === 'b') this.sidebarOn = !this.sidebarOn;
    else if (key.name === 'f1') this.help();
    else if (key.name === 'pageup' || key.name === 'pagedown') this.page(key.name === 'pageup' ? -1 : 1);
    else if (this.focus === 'side') this.sideKey(key);
    else if (this.focus === 'list') this.listKey(key);
    else this.boxKey(key);
  }

  paste(text: string): void {
    this.lastKey = Date.now();
    if (this.popup) this.popup.paste(text);
    else {
      this.toBox();
      this.editor.insert(text);
    }
  }

  private toBox(): void {
    this.focus = 'box';
    this.selected = null;
    this.anchor = null;
  }
  private toSide(): void {
    this.focus = 'side';
    this.selected = null;
    this.sideAt = this.store.currentId ?? SEARCH;
    this.sideFollow = true;
  }

  private sideIds(): string[] {
    return [SEARCH, ...this.store.sidebar().map((c) => c.id), MENU];
  }

  private sideKey(key: Key): void {
    const ids = this.sideIds();
    const at = Math.max(0, ids.indexOf(this.sideAt));
    const move = (to: number) => {
      this.sideAt = ids[(to + ids.length) % ids.length] ?? SEARCH;
      this.sideFollow = true;
    };
    if (key.name === 'up') move(at - 1);
    else if (key.name === 'down') move(at + 1);
    else if (key.name === 'home') move(0);
    else if (key.name === 'end') move(ids.length - 1);
    else if (key.name === 'return' || key.name === 'right') this.sideChoose(this.sideAt);
    else if (key.name === 'tab') key.shift ? this.toList() : this.toBox();
    else if (key.name === 'escape' || key.name === 'left') this.mainMenu();
    else if (key.text) this.goTo(key.text);
  }

  private sideChoose(id: string): void {
    this.sideAt = id;
    if (id === SEARCH) this.goTo();
    else if (id === MENU) this.mainMenu();
    else if (id === this.store.currentId) this.toBox();
    else this.openConv(id);
  }

  private toList(): void {
    const { ids } = this.view;
    if (ids.length === 0) return;
    this.focus = 'list';
    // The last message on the screen, also when the user scrolled up.
    const { starts, top, height } = this.view;
    this.select(ids.findLastIndex((id) => (starts.get(id) ?? 0) < top + height));
  }

  private boxKey(key: Key): void {
    const found = this.suggestions();
    if (found.length > 0) {
      const pick = found[Math.min(this.suggestAt, found.length - 1)];
      // A command that is complete runs with Enter. Anything else completes.
      const complete = pick?.insert.trim() === this.editor.text.trim();
      if (pick && (key.name === 'tab' || (key.name === 'return' && !complete) || (key.name === 'right' && this.editor.atEnd))) {
        return this.accept(pick);
      }
      if (key.name === 'up' || key.name === 'down') {
        this.suggestAt = (this.suggestAt + (key.name === 'up' ? -1 : 1) + found.length) % found.length;
        return;
      }
      if (key.name === 'escape') {
        this.suggestOff = true;
        return;
      }
    }
    if (key.name === 'return' && !key.meta) return this.submit();
    if (key.name === 'newline' || key.name === 'enter' || (key.name === 'return' && key.meta)) {
      this.editor.insert('\n');
    } else if (key.name === 'escape' || (key.name === 'left' && this.editor.empty)) {
      if (this.store.threadId) this.closeThread();
      else this.toSide();
    } else if (key.name === 'tab') key.shift ? this.toSide() : this.toList();
    else if (key.name === 'right' && this.editor.empty) this.convMenu();
    else if (key.name === 'up') {
      if (!this.editor.vertical(-1)) this.toList();
    } else if (key.name === 'down') this.editor.vertical(1);
    else if (this.editor.key(key.name, key.ctrl, key.meta)) {
      // The editor did the work.
    } else if (key.text) this.editor.insert(key.text);
    else return;
    this.suggestAt = 0;
    this.suggestOff = false;
  }

  private listKey(key: Key): void {
    const message = this.messages().find((m) => m.id === this.selected);
    if (!message) return this.toBox();
    switch (key.name) {
      case 'up':
      case 'k':
        return this.moveSelection(-1);
      case 'down':
      case 'j':
        return this.moveSelection(1);
      case 'home':
        return this.select(0);
      case 'end':
      case 'i':
        return this.toBox();
      case 'escape':
      case 'left':
        return this.store.threadId ? this.closeThread() : this.toSide();
      case 'tab':
        return key.shift ? this.toBox() : this.toSide();
      case 'return':
      case 'right':
        return this.messageMenu(message);
      case 't':
        if (!this.store.threadId) this.openThread(message);
        return;
      case 'r':
        return this.reactionMenu(message);
      case 'o':
        return this.openContent(message);
      case 'y':
        return this.copy(message);
      case 'w':
        return this.openInSoWork(message);
    }
  }

  // ─── Scrolling ────────────────────────────────────────────────────────────

  private bounds(i: number): [start: number, end: number] {
    const { ids, starts, total } = this.view;
    const start = (n: number) => starts.get(ids[n] ?? '') ?? total;
    return [start(i), start(i + 1)];
  }

  /** Scroll to a row. The anchor is a message, so new ones do not move it. */
  private scrollTo(row: number): void {
    const { ids, total, height, starts } = this.view;
    const max = Math.max(0, total - height);
    const top = clamp(row, 0, max);
    if (top === max && this.focus !== 'list') this.anchor = null;
    else {
      const id = ids.findLast((m) => (starts.get(m) ?? 0) <= top) ?? ids[0];
      if (id) this.anchor = { id, row: (starts.get(id) ?? 0) - top };
    }
    this.view.top = top;
    if (top < height) this.loadOlder();
  }

  private select(i: number): void {
    this.selected = this.view.ids[i] ?? null;
    const [start, end] = this.bounds(i);
    const { top, height } = this.view;
    if (start < top) this.scrollTo(end - start > height ? end - height : start);
    else if (end > top + height) this.scrollTo(end - start > height ? start : end - height);
    else this.scrollTo(top);
  }

  private moveSelection(dir: 1 | -1): void {
    const i = this.view.ids.indexOf(this.selected ?? '');
    const [start, end] = this.bounds(i);
    const { top, height } = this.view;
    // Read a message that is taller than the screen before leaving it.
    const hidden = dir < 0 ? top - start : end - (top + height);
    if (hidden > 0) return this.scrollTo(top + dir * Math.min(hidden, 3));
    if (dir > 0 && i === this.view.ids.length - 1) return this.toBox();
    if (i + dir >= 0) this.select(i + dir);
  }

  private page(dir: 1 | -1): void {
    const { ids, starts, height, top, total } = this.view;
    if (dir > 0 && top >= total - height) return this.toBox();
    this.scrollTo(top + dir * Math.max(1, height - 2));
    if (this.focus !== 'list') return;
    const edge = dir < 0 ? this.view.top : Math.min(this.view.top + height, total) - 1;
    this.selected = ids.findLast((id) => (starts.get(id) ?? 0) <= edge) ?? null;
  }

  private loadOlder(): void {
    const pane = this.store.panes.get(this.store.currentId ?? '');
    if (this.store.threadId || this.loadingOlder || !pane?.more) return;
    this.loadingOlder = true;
    this.guard(async () => {
      try {
        await this.store.loadOlder();
      } finally {
        this.loadingOlder = false;
      }
    });
  }

  // ─── Sending ──────────────────────────────────────────────────────────────

  private submit(): void {
    const text = this.editor.text.trim();
    const conv = this.store.current;
    if (!text || !conv) return;
    if (text.startsWith('/') && !text.startsWith('//')) {
      const [, name = '', args = ''] = /^\/(\S*)\s*([\s\S]*)$/.exec(text) ?? [];
      if (!COMMANDS.some((c) => c.name === name)) {
        return this.say(`There is no command /${oneLine(name)}. Use // to send a text that starts with /`, true);
      }
      this.editor.set('');
      this.runCommand(name, args.trim(), conv, text);
      return;
    }
    if (conv.archived) return this.say('This channel is archived. Bring it back from its menu first.', true);
    const threadId = this.store.threadId;
    const body = this.outgoing(text.replace(/^\/\//, '/'));
    this.editor.set('');
    this.anchor = null;
    this.deliver(conv, threadId, text, () => this.store.send(conv, threadId, body));
  }

  private runCommand(name: string, args: string, conv: Conv, typed = ''): void {
    this.guard(async () => {
      try {
        await this.command(name, args, conv);
      } catch (err) {
        if (typed && this.editor.empty && this.store.currentId === conv.id) this.editor.set(typed);
        throw err;
      }
    });
  }

  private async sendFile(conv: Conv, path: string, text: string): Promise<void> {
    if (conv.draftTo) throw new Error('Send a text first, then the file');
    const { threadId } = this.store;
    this.say(`Sending ${oneLine(basename(path))}…`);
    const sent = await this.store.api.sendFile(conv.id, path, this.outgoing(text), threadId ?? undefined);
    this.store.add(conv, threadId, sent);
    this.say('File sent');
  }

  private outgoing(text: string): string {
    return withMentions(hardBreaks(text), this.mentions);
  }

  /** Send, and give the text back to the box when it did not go out. */
  private deliver(conv: Conv, threadId: string | null, draft: string, send: () => Promise<void>): void {
    const key = this.draftKey();
    this.sending++;
    this.guard(async () => {
      try {
        await send();
      } catch (err) {
        if (this.draftKey() === key && this.editor.empty) this.editor.set(draft);
        else if (!this.drafts.has(key)) this.drafts.set(key, draft);
        if (err instanceof ApiError && err.code === 'network') {
          throw new Error(`${err.message}. The message may have been sent: check before you send it again.`);
        }
        const place = threadId ? 'the thread' : conv.kind === 'channel' ? `#${conv.title}` : conv.title;
        const reason = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.code === 'signed_out') throw err;
        throw new Error(`Not sent to ${place}: ${reason}`);
      } finally {
        this.sending--;
      }
    });
  }

  private async command(name: string, args: string, conv: Conv): Promise<void> {
    const { api } = this.store;
    const need = (what: string) => {
      if (!args) throw new Error(`Write ${what} after /${name}`);
    };
    const channel = () => {
      if (conv.kind !== 'channel') throw new Error('This works only in a channel');
      return conv;
    };
    const reload = async (text: string) => {
      await this.store.loadAll();
      this.say(text);
    };
    switch (name) {
      case 'quit':
        return this.finish('quit');
      case 'help':
        return this.help();
      case 'refresh':
        await this.store.loadAll();
        await this.store.refresh();
        return this.say('Everything is up to date');
      case 'search': {
        need('the words to find');
        this.say('Searching…');
        const found = await api.search(args);
        this.say(found.length ? '' : 'No messages found');
        if (found.length > 0) this.menu(`Search: ${args}`, found.map((m) => this.messageItem(m)), { mode: 'filter' });
        return;
      }
      case 'dm':
        need('one or more names');
        return this.go(() => this.store.openDm(this.people(args).map((u) => u.id)));
      case 'open': {
        need('a SoWork link');
        const link = await api.resolveLink(args);
        return this.jump(link.channel, link.parentId ?? link.messageId, link.messageId);
      }
      case 'attach': {
        need('the path of a file');
        const [path, text] = splitPath(args);
        if (conv.draftTo) throw new Error('Send a text first, then the file');
        return this.sendFile(conv, resolve(expand(path)), text);
      }
      case 'members':
        return this.members(channel());
      case 'invite': {
        need('one or more names');
        const people = this.people(args);
        await api.addMembers(channel().id, people.map((u) => u.id));
        return this.say(`Added to #${conv.title}: ${people.map(nameOf).join(', ')}`);
      }
      case 'remove': {
        need('a name');
        const [person] = this.people(args);
        if (!person) return;
        const { id } = channel();
        return this.confirm(`Remove ${nameOf(person)} from #${conv.title}?`, 'Remove', async () => {
          await api.removeMember(id, person.id);
          this.say(`${nameOf(person)} is not in #${conv.title} now`);
        });
      }
      case 'create': {
        need('a name');
        const isPrivate = / private$/.test(args);
        const title = args.replace(/^#/, '').replace(/ (private|public)$/, '');
        const made = this.store.putChannel(await api.createChannel(title, isPrivate ? 'private' : 'public'));
        this.openConv(made.id);
        return this.say(`Created #${made.title} (${isPrivate ? 'private' : 'public'})`);
      }
      case 'rename':
        need('the new name');
        this.store.putChannel(await api.updateChannel(channel().id, { name: args.replace(/^#/, '') }));
        return this.say('Renamed');
      case 'describe':
        this.store.putChannel(await api.updateChannel(channel().id, { description: args || null }));
        return this.say(args ? 'Description saved' : 'Description cleared');
      case 'archive': {
        const { id } = channel();
        return this.confirm(`Archive #${conv.title} for everyone?`, 'Archive', async () => {
          await api.archive(id);
          const now = this.store.convs.get(id);
          if (now) now.archived = true;
          await reload(`Archived #${conv.title}. /unarchive brings it back`);
        });
      }
      case 'unarchive': {
        const id = args ? (await api.resolveLink(args)).channel.id : channel().id;
        const back = this.store.putChannel(await api.unarchive(id));
        back.archived = false;
        return this.openConv(id);
      }
      case 'delete': {
        const { id } = channel();
        return this.confirm(`Delete #${conv.title} and its messages for everyone? There is no undo.`, 'Delete', async () => {
          await api.deleteChannel(id);
          this.store.convs.delete(id);
          const next = this.store.sidebar()[0];
          if (next && this.store.currentId === id) this.openConv(next.id);
          this.say(`Deleted #${conv.title}`);
        });
      }
    }
  }

  /** Exactly one person per name. A doubtful name is an error, not a guess. */
  private people(text: string): User[] {
    return names(text).map((name) => {
      const id = /^\[?.*\]?\(user:(\w+)\)$/.exec(name)?.[1];
      const all = [...this.store.users.values()].filter((u) => u.id !== this.store.me.id);
      const exact = all.filter((u) => u.id === id || nameOf(u).toLowerCase() === name.toLowerCase());
      const found = exact.length > 0 ? exact : rank(all, name, nameOf);
      if (found.length === 0) throw new Error(`Nobody here is called "${name}"`);
      if (found.length > 1) throw new Error(`"${name}" can be: ${found.slice(0, 5).map(nameOf).join(', ')}`);
      return found[0] as User;
    });
  }

  // ─── Suggestions ──────────────────────────────────────────────────────────

  private suggestions(): Suggestion[] {
    if (this.suggestOff || this.focus !== 'box') return [];
    const before = this.editor.before;
    const command = /^\/(\w*)$/.exec(before);
    if (command) {
      return COMMANDS.filter((c) => c.name.startsWith(command[1] ?? '')).map((c) => ({
        label: `/${c.name} ${c.args}`.trim(),
        detail: c.help,
        insert: `/${c.name}${c.args ? ' ' : ''}`,
      }));
    }
    const m = /(?:^|[\s(,])([@#])([\p{L}\p{N}_.-]*)$/u.exec(before);
    if (!m) return [];
    const query = m[2] ?? '';
    if (m[1] === '#') {
      const channels = [...this.store.convs.values()].filter((c) => c.kind === 'channel' && !c.archived);
      return rank(channels, query, (c) => c.title).slice(0, 6).map((c) => ({
        label: `#${c.title}`,
        detail: c.description ?? '',
        insert: `#${c.title} `,
        target: `channel:${c.id}`,
      }));
    }
    const people = rank([...this.store.users.values()], query, nameOf).slice(0, 6).map((u) => ({
      label: `@${nameOf(u)}`,
      detail: u.presence?.availability ?? '',
      insert: `@${nameOf(u)} `,
      target: `user:${u.id}`,
    }));
    if (query && 'channel'.startsWith(query.toLowerCase()) && this.store.current?.kind === 'channel') {
      people.push({
        label: '@channel',
        detail: 'notifies everyone here',
        insert: '@channel ',
        target: 'broadcast:channel',
      });
    }
    return people;
  }

  private accept(pick: Suggestion): void {
    const typed = /[@#/][\p{L}\p{N}_.-]*$/u.exec(this.editor.before)?.[0] ?? '';
    this.editor.replaceBefore(typed.length, pick.insert);
    // Commands read plain names, so only a message gets mention links.
    if (pick.target) this.mentions.set(pick.insert.trim(), pick.target);
    this.suggestAt = 0;
  }

  // ─── Menus ────────────────────────────────────────────────────────────────

  private menu(title: string, items: MenuOptions['items'], more: Partial<MenuOptions> = {}): void {
    const menu = new Menu({ title, items, ...more });
    menu.parent = this.cameFrom;
    this.popup = menu;
    this.draw();
  }

  private choose(item: Item): void {
    if (!item.act) return;
    this.cameFrom = this.popup;
    this.popup = null;
    this.guard(item.act);
  }

  private confirm(question: string, yes: string, act: () => Promise<void>): void {
    this.menu(question, [{ label: 'Cancel', act: () => {} }, { label: yes, danger: true, act }]);
  }

  private mainMenu(): void {
    const conv = this.store.current;
    const place = conv ? `${conv.kind === 'channel' ? '#' : ''}${conv.title}` : '';
    this.menu('Menu', [
      ...(conv ? [{ label: place, detail: 'this conversation', more: true, act: () => this.convMenu() }] : []),
      { label: 'Go to a channel or a person', detail: 'Ctrl+K', more: true, act: () => this.goTo() },
      { label: 'Next unread', detail: 'Ctrl+U', act: () => this.step(1, true) },
      { label: 'Search messages', more: true, act: () => this.searchPrompt() },
      { label: 'New message', more: true, act: () => this.newMessage() },
      { label: 'New channel', more: true, act: () => this.newChannel() },
      { label: 'Account', detail: oneLine(this.store.me.name ?? ''), more: true, act: () => this.accountMenu() },
      { label: 'Keys and commands', detail: 'F1', more: true, act: () => this.help() },
      { label: 'Quit', detail: 'Ctrl+C', act: () => this.finish('quit') },
    ]);
  }

  private accountMenu(): void {
    const how = { browser: 'the browser', key: 'an API key', env: 'SOWORK_API_KEY' }[this.account];
    const canSend = this.account !== 'browser';
    this.menu('Account', [
      { label: 'Sign in with another account or workspace', act: () => this.finish('switch') },
      {
        label: 'Sign out',
        danger: true,
        act: () => {
          if (this.account === 'env') throw new Error('The key comes from SOWORK_API_KEY. Remove that variable to sign out.');
          this.confirm('Sign out of SoWork?', 'Sign out', async () => this.finish('signout'));
        },
      },
    ], {
      note: `${oneLine(this.store.me.name ?? '')}\nSigned in with ${how}. ${canSend ? 'All functions are available.' : 'Files and new group messages need an API key.'}`,
    });
  }

  /** What can be done with the open conversation. */
  private convMenu(): void {
    const conv = this.store.current;
    if (!conv) return;
    const run = (name: string, args = '') => this.runCommand(name, args, conv);
    const isChannel = conv.kind === 'channel';
    const needsKey = this.store.api.transport.kind === 'oauth';
    const ask = (title: string, name: string, typed = '') => () =>
      this.menu(title, (text) => [{ label: 'Save', act: text || name === 'describe' ? () => run(name, text) : undefined }], {
        mode: 'input',
        typed,
        placeholder: 'Write here',
      });
    const items: Item[] = [
      { label: 'Send a file', detail: needsKey ? 'needs an API key' : '', more: !needsKey, act: () => (needsKey ? this.accountMenu() : this.files(joinPath(homedir(), 'Downloads'))) },
      { label: 'Search in this conversation', more: true, act: () => this.searchPrompt(conv) },
      { label: 'Load it again', act: () => run('refresh') },
    ];
    if (isChannel) {
      items.push(
        { label: 'Members', more: true, act: () => this.members(conv) },
        { label: 'Add a person', more: true, act: () => this.pickPerson(`Add to #${conv.title}`, (u) => run('invite', u.id)) },
        { label: 'Rename', more: true, act: ask('Rename the channel', 'rename', conv.title) },
        { label: 'Description', detail: conv.description ?? '', more: true, act: ask('Channel description', 'describe', conv.description) },
        conv.archived
          ? { label: 'Bring back from the archive', act: () => run('unarchive') }
          : { label: 'Archive', danger: true, more: true, act: () => run('archive') },
        { label: 'Delete', danger: true, more: true, act: () => run('delete') },
      );
    }
    this.menu(`${isChannel ? '#' : ''}${conv.title}`, items, { note: conv.description });
  }

  private messageMenu(message: Message): void {
    const files = message.attachments ?? [];
    const urls = links(message.text);
    const items: Item[] = [];
    if (!this.store.threadId) {
      const n = message.replyCount ?? 0;
      items.push({ label: n ? 'Open the thread' : 'Reply in a thread', detail: n ? `${n} ${n === 1 ? 'reply' : 'replies'}` : 't', act: () => this.openThread(message) });
    }
    items.push({ label: 'React', detail: 'r', more: true, act: () => this.reactionMenu(message) });
    for (const a of files) items.push({ label: `Download ${oneLine(a.name)}`, detail: size(a.size), act: () => this.download(message, a) });
    for (const url of urls.slice(0, 8)) items.push({ label: `Open ${url}`, act: () => openUrl(url) });
    items.push(
      { label: 'Copy the text', detail: 'y', act: () => this.copy(message) },
      { label: 'Open in SoWork', detail: 'w · edit or delete it there', act: () => this.openInSoWork(message) },
    );
    this.menu(`${nameOf(message.sender)}, ${time(message.createdAt)}`, items);
  }

  private help(): void {
    this.menu('Keys and commands', [
      { label: 'KEYS', heading: true },
      ...KEYS.map(([label, detail]) => ({ label, detail })),
      { label: 'COMMANDS, IN THE MESSAGE BOX', heading: true },
      ...COMMANDS.map((c) => ({ label: `/${c.name} ${c.args}`.trim(), detail: c.help })),
    ]);
  }

  private goTo(typed = ''): void {
    const order = (c: Conv) => (c.kind === 'support' ? 2 : c.unread ? 0 : 1);
    const convs = [...this.store.convs.values()].filter((c) => !c.archived).sort((a, b) => order(a) - order(b) || b.lastAt - a.lastAt);
    const known = new Set(convs.flatMap((c) => (c.kind === 'workspace' && c.people.length === 1 ? [c.people[0]?.id] : [])));
    const people = this.others().filter((u) => !known.has(u.id));
    this.menu('Go to', [
      ...convs.map((c) => ({
        label: `${c.kind === 'channel' ? '#' : ''}${c.title}`,
        detail: [c.unread ? '● unread' : '', c.kind === 'external' || c.kind === 'support' ? c.kind : ''].filter(Boolean).join(' · '),
        act: () => this.openConv(c.id),
      })),
      ...people.map((u) => ({ label: nameOf(u), detail: 'new message', act: () => this.go(() => this.store.openDm([u.id])) })),
    ], { mode: 'filter', typed, placeholder: 'Channel or person' });
  }

  private others(): User[] {
    return [...this.store.users.values()]
      .filter((u) => u.id !== this.store.me.id)
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  }

  private pickPerson(title: string, act: (user: User) => void): void {
    this.menu(title, this.others().map((u) => ({ label: nameOf(u), detail: u.presence?.availability ?? '', act: () => act(u) })), {
      mode: 'filter',
      placeholder: 'Name',
    });
  }

  private newMessage(): void {
    this.pickPerson('New message to', (u) => this.go(() => this.store.openDm([u.id])));
  }

  private newChannel(): void {
    const conv = this.store.current;
    if (!conv) return;
    this.menu('New channel', (name) => {
      if (!name) return [{ label: 'Write a name for the channel' }];
      return [
        { label: `Create #${name}`, detail: 'public: everybody can join', act: () => this.runCommand('create', `${name} public`, conv) },
        { label: `Create #${name}`, detail: 'private: only by invitation', act: () => this.runCommand('create', `${name} private`, conv) },
      ];
    }, { mode: 'input', placeholder: 'Name' });
  }

  private searchPrompt(conv?: Conv): void {
    const where = conv ? ` in ${conv.kind === 'channel' ? '#' : ''}${conv.title}` : '';
    this.menu(`Search messages${where}`, (words) => [
      {
        label: words ? `Search "${words}"` : 'Write the words to find',
        more: !!words,
        act: words
          ? async () => {
              const found = await this.store.api.search(words, conv?.id);
              if (found.length === 0) throw new Error(`No messages found for "${words}"`);
              this.menu(`Search: ${words}`, found.map((m) => this.messageItem(m)), { mode: 'filter' });
            }
          : undefined,
      },
    ], { mode: 'input', placeholder: 'Words, or from:@name, before:2026-12-01…' });
  }

  private async members(conv: Conv): Promise<void> {
    const members = await this.store.api.members(conv.id);
    this.menu(`Members of #${conv.title} (${members.length})`, members.map(({ user, role }) => ({
      label: nameOf(user),
      detail: role === 'owner' ? 'owner' : '',
      more: true,
      act: () =>
        this.menu(nameOf(user), [
          { label: 'Send a message', act: () => this.go(() => this.store.openDm([user.id])) },
          { label: `Remove from #${conv.title}`, danger: true, more: true, act: () => this.runCommand('remove', user.id, conv) },
        ]),
    })), { mode: 'filter' });
  }

  /** Browse the disk: a folder opens a new menu, so "back" goes up again. */
  private async files(dir: string): Promise<void> {
    const conv = this.store.current;
    if (!conv) return;
    const names = (await readdir(dir, { withFileTypes: true })).filter((e) => !e.name.startsWith('.'));
    const entries = await Promise.all(
      names.slice(0, 2000).map(async (e) => {
        const path = joinPath(dir, e.name);
        const info = await stat(path).catch(() => null);
        return info && { path, name: oneLine(e.name), folder: info.isDirectory(), size: info.size, at: info.mtimeMs };
      }),
    );
    const list = entries.filter((e) => e !== null).sort((a, b) => b.at - a.at);
    const items: Item[] = [
      ...(dirname(dir) !== dir ? [{ label: '..', detail: 'folder above', more: true, act: () => this.files(dirname(dir)) }] : []),
      ...list.map((e): Item =>
        e.folder
          ? { label: `${e.name}/`, detail: day(e.at / 1000), more: true, act: () => this.files(e.path) }
          : { label: e.name, detail: `${size(e.size)} · ${day(e.at / 1000)}`, act: () => this.filePrompt(conv, e.path) },
      ),
    ];
    this.menu(`Send a file: ${dir.replace(homedir(), '~')}`, items, { mode: 'filter', start: items.length > 1 ? 1 : 0 });
  }

  private filePrompt(conv: Conv, path: string): void {
    const place = `${this.store.threadId ? 'the thread in ' : ''}${conv.kind === 'channel' ? '#' : ''}${conv.title}`;
    this.menu(`Send ${oneLine(basename(path))}`, (text) => [
      { label: `Send to ${place}`, act: () => this.sendFile(conv, path, text) },
    ], { mode: 'input', placeholder: 'Text with the file (optional)' });
  }

  private reactionMenu(message: Message): void {
    const mine = (type: string) => this.reacted(message, type);
    const current = (message.reactions ?? []).map((r): [string, string] => [r.emoji ?? '', r.type]);
    const all = [...current, ...REACTIONS.filter(([, n]) => !current.some(([, t]) => t === n))];
    this.menu('React', (query) => {
      const items: Item[] = rank(all, query, ([, n]) => n).map(([emoji, n]) => ({
        label: sanitize(`${emoji}  ${n}`).trim(),
        detail: mine(n) ? 'remove yours' : '',
        act: () => this.toggleReaction(message, n),
      }));
      const typed = query.replace(/^:|:$/g, '');
      if (typed && !all.some(([, n]) => n === typed)) items.push({ label: `Use ${typed}`, act: () => this.toggleReaction(message, typed) });
      return items;
    }, { mode: 'filter', placeholder: 'Name or emoji' });
  }

  private reacted(message: Message, type: string): boolean {
    return message.reactions?.some((r) => r.type === type && r.users.some((u) => u.id === this.store.me.id)) ?? false;
  }

  private async toggleReaction(message: Message, type: string): Promise<void> {
    if (this.reacted(message, type)) await this.store.api.unreact(message.id, type);
    else await this.store.api.react(message.id, type);
    await this.store.refresh();
  }

  private messageItem(m: Message): Item {
    const where = m.channel.type === 'dm' ? 'DM' : `#${oneLine(m.channel.name ?? '')}`;
    return {
      label: `${nameOf(m.sender)}: ${plain(m.text)}`,
      detail: `${where} ${day(m.createdAt)}`,
      act: () => this.jump(m.channel, m.parentId ?? m.id, m.id),
    };
  }

  /** Go to a message. An old one opens as its thread, which has the message. */
  private jump(channel: Message['channel'], rootId: string | undefined, messageId = rootId): void {
    this.go(async () => {
      if (!this.store.convs.has(channel.id)) {
        if (channel.type === 'dm') {
          this.store.putDm({ id: channel.id, type: 'direct', participants: [{ id: '?', name: 'Conversation' }] }, 'workspace');
        } else this.store.putChannel(channel);
      }
      await this.store.open(channel.id);
      if (!rootId || !messageId) return;
      if (!this.messages().some((m) => m.id === messageId)) {
        const { parent, messages } = await this.store.api.thread(rootId);
        this.store.threads.set(parent.id, { parent, messages });
        this.store.threadId = parent.id;
      }
      this.focus = 'list';
      this.selected = messageId;
      this.anchor = { id: messageId, row: Math.floor(this.view.height / 3) };
    });
  }

  private openContent(message: Message): void {
    const files = (message.attachments ?? []).map((a) => ({
      label: `Download ${oneLine(a.name)}`,
      detail: size(a.size),
      act: () => this.download(message, a),
    }));
    const urls = links(message.text).map((url) => ({ label: url, detail: 'open', act: () => openUrl(url) }));
    const items = [...files, ...urls];
    const [only] = items;
    if (!only) this.say('This message has no link and no file', true);
    else if (items.length === 1) this.guard(only.act);
    else this.menu('Open', items);
  }

  private openInSoWork(message: Message): void {
    if (message.url && /^https:\/\//.test(message.url)) openUrl(message.url);
    else this.say('This message has no link', true);
  }

  private copy(message: Message): void {
    copyText(plainCopy(message.text), this.shell.term);
    this.say('Copied');
  }

  private hit(message: Message, hit: Hit): void {
    if (hit.kind === 'url') openUrl(hit.url);
    else if (hit.kind === 'thread') this.openThread(message);
    else if (hit.kind === 'reaction') this.guard(() => this.toggleReaction(message, hit.type));
    else {
      const file = message.attachments?.find((a) => a.index === hit.index);
      if (file) this.guard(() => this.download(message, file));
    }
  }

  private async download(message: Message, file: Attachment): Promise<void> {
    this.say(`Downloading ${oneLine(file.name)}…`);
    const url = await this.store.api.attachmentUrl(message.id, file.index);
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`The download failed (HTTP ${res.status})`);
    // The name comes from another person: keep only a plain, visible file name.
    const safe = oneLine(file.name).replace(/[/\\:]/g, '_').replace(/^\.+/, '') || 'file';
    const dot = safe.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ''];
    for (let n = 0; ; n++) {
      const path = joinPath(homedir(), 'Downloads', n === 0 ? safe : `${stem} (${n})${ext}`);
      try {
        const handle = await openFile(path, 'wx');
        await handle.writeFile(res.body).finally(() => handle.close());
        return this.say(`Saved ${path}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n > 99) throw err;
      }
    }
  }

  // ─── Drawing ──────────────────────────────────────────────────────────────

  render(cols: number, rows: number, hover: string | null): View {
    if (!this.store.me.id && !this.popup) return this.loadingView(cols, rows);
    const wide = this.sidebarOn && cols >= 72;
    const side = wide ? clamp(Math.floor(cols / 4), 24, 36) : this.focus === 'side' ? cols : 0;
    const main = cols - side - (wide ? 1 : 0);
    const left = side ? this.sideView(side, rows, hover) : null;
    const right = main > 0 ? this.mainView(main, rows, hover) : null;
    const dx = side + (wide ? 1 : 0);
    const edge: Line = wide ? [{ text: '│', style: S.dim }] : [];
    const view: View = {
      lines: Array.from({ length: rows }, (_, i) => [...(left?.lines[i] ?? []), ...edge, ...(right?.lines[i] ?? [])]),
      zones: [...(left?.zones ?? []), ...(right?.zones ?? []).map((z) => ({ ...z, x: z.x + dx }))],
      cursor: right?.cursor ? { x: right.cursor.x + dx, y: right.cursor.y } : null,
    };
    if (!this.popup) return view;
    const card = this.popup.render(cols, rows, hover, (item) => {
      this.lastKey = Date.now();
      this.choose(item);
    });
    return overlay(view, card, cols, () => (this.popup = null));
  }

  private loadingView(cols: number, rows: number): View {
    const text = `${SPINNER[spinnerFrame()]} Loading your conversations…`;
    const pad = ' '.repeat(Math.max(0, Math.floor((cols - width(text)) / 2)));
    const lines = Array.from({ length: rows }, (_, i) =>
      fill(i === Math.floor(rows / 2) ? [{ text: pad + text, style: S.accent }] : [], cols),
    );
    return { lines, zones: [], cursor: null };
  }

  private sideView(cols: number, rows: number, hover: string | null): View {
    const zones: Zone[] = [];
    const base = (id: string) => {
      if (this.focus === 'side' && this.sideAt === id) return S.cursor;
      if (hover === `side:${id}`) return S.hover;
      return id === this.store.currentId ? S.current : '';
    };
    const zone = (id: string, y: number) =>
      zones.push({ id: `side:${id}`, x: 0, y, w: cols, click: () => this.sideChoose(id) });

    const list: { line: Line; id: string | null }[] = [];
    let section = '';
    for (const conv of this.store.sidebar()) {
      const s = this.store.section(conv);
      if (s !== section) {
        if (section) list.push({ line: [], id: null });
        list.push({ line: [{ text: ` ${SECTIONS[s]}`, style: S.dim }], id: null });
        section = s;
      }
      const line: Line = [{ text: conv.unread ? '● ' : '  ', style: S.unread }];
      if (conv.kind === 'channel') line.push({ text: conv.private ? '⊘ ' : '# ', style: S.dim });
      else line.push(this.presence(conv));
      line.push({ text: truncate(conv.title, cols - 5), style: conv.unread ? S.bold : '' });
      list.push({ line, id: conv.id });
    }
    const height = Math.max(1, rows - 4);
    if (this.sideFollow) {
      const at = list.findIndex((r) => r.id === this.sideAt);
      // Keep one row of context, so a section title shows with its first row.
      if (at >= 0) this.sideTop = clamp(this.sideTop, at - height + 2, Math.max(0, at - 1));
      else if (this.sideAt === SEARCH) this.sideTop = 0;
    }
    this.sideTop = clamp(this.sideTop, 0, Math.max(0, list.length - height));

    const dash = fill([{ text: '─'.repeat(cols), style: S.dim }], cols);
    const lines: Line[] = [fill([{ text: ' ⌕ ', style: S.accentBold }, { text: 'Go to…', style: '' }], cols, base(SEARCH)), dash];
    zone(SEARCH, 0);
    for (let i = 0; i < height; i++) {
      const row = list[this.sideTop + i];
      if (row?.id) zone(row.id, lines.length);
      lines.push(fill(row?.line ?? [], cols, row?.id ? base(row.id) : ''));
    }
    zone(MENU, lines.length + 1);
    lines.push(dash, fill([{ text: ' ≡ ', style: S.accentBold }, { text: nameOf(this.store.me), style: '' }], cols, base(MENU)));
    const wheel = (dir: -1 | 1) => {
      this.sideFollow = false;
      this.sideTop += dir * 3;
    };
    for (let y = 0; y < rows; y++) zones.unshift({ id: '', x: 0, y, w: cols, wheel });
    return { lines, zones, cursor: null };
  }

  private mainView(cols: number, rows: number, hover: string | null): View {
    const inner = Math.max(4, cols - 6);
    this.boxWidth = inner;
    const box = this.editor.layout(inner);
    const boxRows = Math.min(box.rows.length, clamp(rows - 9, 1, 8));
    const firstRow = clamp(box.row - boxRows + 1, 0, box.rows.length - boxRows);
    const tips = this.suggestions().slice(0, Math.max(0, rows - boxRows - 8));
    const height = Math.max(1, rows - boxRows - tips.length - 5);

    const header = this.header(cols, hover);
    const pane = this.paneView(cols, height, hover);
    const zones = [...header.zones, ...pane.zones.map((z) => ({ ...z, y: z.y + 2 }))];
    const lines: Line[] = [...header.lines, ...pane.lines];

    tips.forEach((t, i) => {
      const id = `tip:${i}`;
      zones.push({ id, x: 0, y: lines.length, w: cols, click: () => this.accept(t) });
      const line = [{ text: `  ${t.label} `, style: S.accent }, { text: ` ${oneLine(t.detail)}`, style: S.dim }];
      lines.push(fill(line, cols, i === this.suggestAt ? S.cursor : hover === id ? S.hover : ''));
    });

    const color = this.focus === 'box' ? S.accent : S.dim;
    const side = { text: '│', style: color };
    lines.push([{ text: `╭${'─'.repeat(cols - 2)}╮`, style: color }]);
    const boxTop = lines.length;
    box.rows.slice(firstRow, firstRow + boxRows).forEach((row, i) => {
      const line: Line = [{ text: i + firstRow === 0 ? ' › ' : '   ', style: S.accentBold }, { text: row, style: '' }];
      if (this.editor.empty) line.push({ text: this.placeholder(), style: S.dim });
      const y = lines.length;
      zones.push({
        id: '',
        x: 0,
        y,
        w: cols,
        click: (x) => {
          this.toBox();
          // `x` is a place on the screen; the box starts after the sidebar.
          this.editor.place(this.boxWidth, firstRow + i, x - (this.shell.term.cols - cols) - 4);
        },
      });
      lines.push([side, ...fill(line, cols - 2), side]);
    });
    lines.push(this.boxEdge(cols, color, hover, zones, lines.length));
    lines.push(fill(this.footer(cols), cols));
    const cursor = this.focus === 'box' && !this.popup ? { x: 4 + box.col, y: boxTop + box.row - firstRow } : null;
    return { lines, zones, cursor };
  }

  /** The lower border of the box, with its buttons. */
  private boxEdge(cols: number, color: string, hover: string | null, zones: Zone[], y: number): Line {
    const buttons: [id: string, text: string, click: () => void][] = [
      ['box:more', ' + ', () => this.convMenu()],
      ['box:send', ' Send ⏎ ', () => this.submit()],
    ];
    const used = buttons.reduce((n, [, text]) => n + width(text) + 1, 0);
    const line: Line = [{ text: `╰${'─'.repeat(Math.max(0, cols - 2 - used))}`, style: color }];
    for (const [id, text, click] of buttons) {
      zones.push({ id, x: lineWidth(line), y, w: width(text), click });
      line.push(button(text, id, hover), { text: '─', style: color });
    }
    line.push({ text: '╯', style: color });
    return fill(line, cols);
  }

  private placeholder(): string {
    const conv = this.store.current;
    if (!conv) return '';
    if (this.store.threadId) return 'Reply in the thread';
    return `Message ${conv.kind === 'channel' ? '#' : ''}${conv.title}`;
  }

  private header(cols: number, hover: string | null): { lines: Line[]; zones: Zone[] } {
    const dash: Line = [{ text: '─'.repeat(cols), style: S.dim }];
    const conv = this.store.current;
    if (!conv) return { lines: [fill([{ text: ' SoChat', style: S.bold }], cols), dash], zones: [] };
    const zones: Zone[] = [];
    const { threadId } = this.store;
    const narrow = this.shell.term.cols === cols;
    const line: Line = [];
    if (threadId || narrow) {
      const back = () => (threadId ? this.closeThread() : this.toSide());
      zones.push({ id: 'back', x: 0, y: 0, w: 3, click: back });
      line.push(button(' ‹ ', 'back', hover, S.accentBold));
    } else line.push({ text: ' ', style: '' });
    const title = `${conv.kind === 'channel' ? '#' : ''}${conv.title}`;
    line.push({ text: threadId ? `Thread in ${title}` : title, style: S.bold });
    const marks = [
      conv.kind === 'channel' && conv.private ? 'private' : '',
      conv.archived ? 'archived' : '',
      conv.kind === 'external' || conv.kind === 'support' ? conv.kind : '',
      conv.description ?? '',
      conv.people.length === 1 ? oneLine(this.store.users.get(conv.people[0]?.id ?? '')?.presence?.textStatus ?? '') : '',
    ].filter(Boolean);
    if (marks.length > 0) line.push({ text: `  ${marks.join(' · ')}`, style: S.dim });
    zones.push({ id: 'conv', x: cols - 4, y: 0, w: 4, click: () => this.convMenu() });
    return { lines: [[...fill(line, cols - 4), button('  ⋯ ', 'conv', hover, S.accentBold)], dash], zones };
  }

  private footer(cols: number): Line {
    const spin = `${SPINNER[spinnerFrame()]} `;
    if (this.status) return [{ text: ` ${this.status.text}`, style: this.status.error ? S.error : S.accent }];
    if (this.sending > 0) return [{ text: ` ${spin}Sending`, style: S.accent }];
    if (this.busy > 0) return [{ text: ` ${spin}Loading`, style: S.accent }];
    if (this.store.problem) return [{ text: ` ${this.store.problem}. Trying again…`, style: S.error }];
    const back = this.store.threadId ? 'conversation' : 'list';
    const hint = {
      side: '↑↓ move   ⏎ → open   ⇥ message box   ← menu   type to find',
      list: `↑↓ move   ⏎ → actions   ← ${back}   ⇥ next area`,
      box: this.editor.empty ? `↑ messages   ← ${back}   → options   / commands   F1 help` : '⏎ send   ⌥⏎ new line   ⇥ messages   esc back',
    }[this.focus];
    return [{ text: ` ${truncate(hint, cols - 1)}`, style: S.dim }];
  }

  private presence(conv: Conv): Line[number] {
    if (conv.people.length > 1) return { text: `${Math.min(conv.people.length + 1, 9)} `, style: S.dim };
    const state = this.store.users.get(conv.people[0]?.id ?? this.store.me.id)?.presence?.availability;
    if (state === 'available') return { text: '• ', style: '32' };
    if (state === 'busy') return { text: '• ', style: '31' };
    if (state === 'away') return { text: '• ', style: '33' };
    return { text: '◦ ', style: S.dim };
  }

  private paneView(cols: number, height: number, hover: string | null): { lines: Line[]; zones: Zone[] } {
    const messages = this.messages();
    const starts = new Map<string, number>();
    const all: { line: Line; m: Message }[] = [];
    let previous: Message | undefined;
    for (const m of messages) {
      starts.set(m.id, all.length);
      for (const line of this.messageLines(m, previous, cols - 3)) all.push({ line, m });
      previous = m;
    }
    if (this.selected && !starts.has(this.selected)) this.toBox();
    const anchored = this.anchor && starts.has(this.anchor.id) ? this.anchor : null;
    const maxTop = Math.max(0, all.length - height);
    const top = anchored ? clamp((starts.get(anchored.id) ?? 0) - anchored.row, 0, maxTop) : maxTop;
    this.view = { ids: messages.map((m) => m.id), starts, total: all.length, height, top };

    const zones: Zone[] = [];
    const wheel = (dir: -1 | 1) => this.scrollTo(this.view.top + dir * 3);
    for (let y = 0; y < height; y++) zones.push({ id: '', x: 0, y, w: cols, wheel });

    const conv = this.store.current;
    if (all.length === 0) {
      const loaded = conv?.draftTo || (conv && this.store.panes.get(conv.id)?.loaded);
      const text = !conv ? '' : loaded ? '  No messages yet. Write the first one.' : `  ${SPINNER[spinnerFrame()]} Loading…`;
      return { lines: Array.from({ length: height }, (_, i) => fill(i === height - 1 ? [{ text, style: S.dim }] : [], cols)), zones };
    }
    // A short conversation sits at the bottom, next to the box.
    const empty = Math.max(0, height - all.length);
    const lines = Array.from({ length: height }, (_, y): Line => {
      const row = all[top + y - empty];
      if (!row) return fill([], cols);
      const { m } = row;
      const id = `msg:${m.id}`;
      const isSelected = m.id === this.selected;
      zones.push({
        id,
        x: 0,
        y,
        w: cols,
        click: () => {
          if (this.selected === m.id) return this.messageMenu(m);
          this.focus = 'list';
          this.selected = m.id;
          this.scrollTo(this.view.top);
        },
      });
      const mark = isSelected ? { text: '▌ ', style: S.accentBold } : { text: '  ', style: '' };
      let x = 2;
      const line = row.line.map((span): Span => {
        const { hit } = span;
        const at = x;
        x += width(span.text);
        if (!hit) return span;
        const hitId = `${id}/${hit.kind}/${hit.kind === 'url' ? hit.url : hit.kind === 'file' ? hit.index : hit.kind === 'reaction' ? hit.type : ''}`;
        zones.push({ id: hitId, x: at, y, w: width(span.text), click: () => this.hit(m, hit) });
        return hover === hitId ? { ...span, style: join(span.style, '1;7') } : span;
      });
      const over = hover === id || hover?.startsWith(`${id}/`);
      return fill([mark, ...line], cols, isSelected ? S.current : over ? S.hover : '');
    });
    if (top < maxTop && this.focus !== 'list') {
      const text = ' ↓ Newest ';
      const x = cols - width(text) - 2;
      zones.push({ id: 'newest', x, y: height - 1, w: width(text), click: () => this.toBox() });
      lines[height - 1] = [...fill(lines[height - 1] ?? [], x), { text, style: hover === 'newest' ? S.cursor : join(S.current, '1') }, { text: '  ', style: '' }];
    }
    return { lines, zones };
  }

  private messageLines(m: Message, previous: Message | undefined, cols: number): Line[] {
    const isRoot = this.store.threadId === m.id;
    const newDay = !previous || day(previous.createdAt) !== day(m.createdAt);
    const newBlock = newDay || previous.sender.id !== m.sender.id || m.createdAt - previous.createdAt > 300;
    const key = [cols, isRoot, newDay, newBlock, !previous, !!this.store.threadId].join();
    const cached = this.cache.get(m);
    if (cached?.key === key) return cached.lines;
    const lines: Line[] = [];
    this.cache.set(m, { key, lines });
    if (newDay) {
      const label = `── ${day(m.createdAt)} `;
      if (previous) lines.push([]);
      lines.push([{ text: label + '─'.repeat(Math.max(0, cols - width(label))), style: S.dim }]);
    }
    if (newBlock) {
      if (!newDay) lines.push([]);
      const mine = m.sender.id === this.store.me.id;
      lines.push([
        { text: nameOf(m.sender), style: `1;${mine ? S.accent : color(m.sender.id)}` },
        { text: `  ${time(m.createdAt)}`, style: S.dim },
      ]);
    }
    if (m.text) for (const line of markdown(sanitize(m.text))) lines.push(...wrap(line, cols));
    for (const a of m.attachments ?? []) {
      const hit: Hit = { kind: 'file', index: a.index };
      lines.push(...wrap([{ text: `⎙ ${oneLine(a.name)}`, style: S.link, hit }, { text: ` ${size(a.size)}`, style: S.dim }], cols));
    }
    if (m.reactions?.length) {
      const line: Line = [];
      for (const r of m.reactions) {
        const text = `${oneLine(r.emoji ?? `:${r.type}:`)} ${r.count}`;
        line.push({ text, style: this.reacted(m, r.type) ? S.accentBold : '', hit: { kind: 'reaction', type: r.type } }, { text: '   ', style: '' });
      }
      lines.push(...wrap(line, cols));
    }
    if (m.replyCount && !this.store.threadId) {
      lines.push([{ text: `↳ ${m.replyCount} ${m.replyCount === 1 ? 'reply' : 'replies'}`, style: S.accent, hit: { kind: 'thread' } }]);
    }
    if (isRoot) lines.push([{ text: '─'.repeat(cols), style: S.dim }]);
    return lines;
  }
}

const expand = (path: string) => path.replace(/^~(?=\/|$)/, homedir());
const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), Math.max(min, max));
const nameOf = (u: User) => oneLine(u.name ?? '') || 'Unknown';
const time = (s: number) => new Date(s * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = (s: number) =>
  new Date(s * 1000).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const plainCopy = (text: string) =>
  softBreaks(text).replace(/\[((?:\\.|[^\]\\])*)\]\((?:user|team|channel|broadcast):[^)\s]+\)/g, '$1');

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function color(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return NAME_COLORS[h % NAME_COLORS.length] ?? '36';
}
