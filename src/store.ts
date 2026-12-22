import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, byTime, type Api, type Channel, type Dm, type Message, type Scope, type User } from './api.ts';
import { autolinks, softBreaks, unescape } from './markdown.ts';
import { oneLine } from './text.ts';

export type Kind = 'channel' | Scope;
export type Section = Kind | 'unread';

export interface Conv {
  id: string;
  kind: Kind;
  title: string;
  private: boolean;
  archived: boolean;
  description?: string;
  /** The other people, for a DM. */
  people: User[];
  lastAt: number;
  unread: boolean;
  /** People to write to, when the conversation does not exist yet. */
  draftTo?: string[];
}

export interface Pane {
  messages: Message[];
  loaded: boolean;
  more: boolean;
}

interface Saved {
  seen: Record<string, number>;
  lastSync: number;
  lastConv?: string;
}

const now = () => Math.floor(Date.now() / 1000);
const dmScopes: Scope[] = ['workspace', 'external', 'support'];

/** Conversations, messages and read state, kept fresh by polling. */
export class Store {
  readonly api: Api;
  me: User = { id: '' };
  users = new Map<string, User>();
  convs = new Map<string, Conv>();
  panes = new Map<string, Pane>();
  threads = new Map<string, { parent: Message; messages: Message[] }>();
  currentId: string | null = null;
  threadId: string | null = null;
  /** Why the last background read failed. */
  problem: string | null = null;
  private added = 0;
  onChange: () => void = () => {};
  onNotify: (text: string) => void = () => {};

  private saved: Saved = { seen: {}, lastSync: 0 };
  private readonly file: string;
  private readonly dir: string;

  constructor(api: Api, dir: string) {
    this.api = api;
    this.dir = dir;
    this.file = join(dir, 'state.json');
  }

  get current(): Conv | null {
    return this.currentId ? (this.convs.get(this.currentId) ?? null) : null;
  }

  async start(): Promise<void> {
    try {
      this.saved = { ...this.saved, ...JSON.parse(await readFile(this.file, 'utf8')) };
    } catch {
      // First run, or a damaged file: start clean.
    }
    this.me = await this.api.me();
    await this.loadAll();
    const last = this.saved.lastConv;
    const first = last && this.convs.has(last) ? last : this.sidebar().find((c) => c.kind === 'workspace')?.id;
    if (first) await this.open(first);
  }

  async save(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}`;
    await writeFile(tmp, JSON.stringify(this.saved), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  /** The full lists. Archived or left conversations go away here. */
  async loadAll(): Promise<void> {
    const [channels, users, ...lists] = await Promise.all([
      this.api.channels(),
      this.api.users(),
      ...dmScopes.map((scope) => this.api.dms(scope, scope === 'support' ? { limit: 20 } : {})),
    ]);
    this.users = new Map(users.map((u) => [u.id, u]));
    const keep = new Set<string>();
    for (const c of channels) keep.add(this.putChannel(c).id);
    lists.forEach((dms, i) => {
      for (const dm of dms) keep.add(this.putDm(dm, dmScopes[i] ?? 'workspace').id);
    });
    for (const [id, conv] of this.convs) {
      if (!keep.has(id) && !conv.unread && id !== this.currentId) this.convs.delete(id);
    }
    await this.syncLists();
  }

  putChannel(c: Channel): Conv {
    const old = this.convs.get(c.id);
    const conv: Conv = {
      id: c.id,
      kind: 'channel',
      title: oneLine(c.name ?? 'channel'),
      private: c.type === 'private',
      archived: c.archivedAt !== undefined,
      description: c.description ? oneLine(c.description) : undefined,
      people: [],
      lastAt: old?.lastAt ?? 0,
      unread: old?.unread ?? false,
    };
    this.convs.set(c.id, conv);
    return conv;
  }

  putDm(dm: Dm, kind: Scope): Conv {
    const others = dm.participants.filter((p) => p.id !== this.me.id);
    const names = others.map((p) => oneLine(p.name ?? 'Unknown')).join(', ');
    const old = this.convs.get(dm.id);
    const conv: Conv = {
      id: dm.id,
      kind,
      title: dm.isSelf || others.length === 0 ? `${oneLine(this.me.name ?? 'Me')} (you)` : names,
      private: true,
      archived: false,
      people: others,
      lastAt: Math.max(dm.lastMessageAt ?? 0, old?.lastAt ?? 0),
      unread: old?.unread ?? false,
    };
    this.convs.set(dm.id, conv);
    return conv;
  }

  /** What arrived since the last time: active channels and unread DMs. */
  async syncLists(): Promise<void> {
    const started = now();
    const since = this.saved.lastSync;
    const [active, ...unread] = await Promise.all([
      // After a long absence, look back 3 days at most.
      since ? this.api.channels(Math.max(since - 5, started - 3 * 86_400)) : Promise.resolve([]),
      ...dmScopes.map((scope) => this.api.dms(scope, { unread: true, limit: scope === 'support' ? 20 : 50 })),
    ]);
    unread.forEach((dms, i) => {
      const kind = dmScopes[i] ?? 'workspace';
      const ids = new Set<string>();
      for (const dm of dms) {
        const conv = this.putDm(dm, kind);
        ids.add(dm.id);
        if (dm.lastMessage) this.arrived(conv, dm.lastMessage, since > 0);
      }
      // Read in another SoWork app.
      for (const conv of this.convs.values()) if (conv.kind === kind && !ids.has(conv.id)) conv.unread = false;
    });
    const others = active.filter((c) => c.id !== this.currentId);
    for (let i = 0; i < others.length; i += 5) {
      await Promise.all(
        others.slice(i, i + 5).map(async (c) => {
          const conv = this.putChannel(c);
          const last = (await this.api.messages(c.id, false, { limit: 1 })).messages.at(-1);
          if (last) this.arrived(conv, last, true);
        }),
      );
    }
    this.saved.lastSync = started;
  }

  private arrived(conv: Conv, message: Message, notify: boolean): void {
    conv.lastAt = Math.max(conv.lastAt, message.createdAt);
    if (message.sender.id === this.me.id || message.createdAt <= (this.saved.seen[conv.id] ?? 0)) {
      conv.unread = false;
      return;
    }
    if (conv.id === this.currentId) return;
    const fresh = !conv.unread;
    conv.unread = true;
    const mine = conv.kind !== 'channel' || message.text.includes(`(user:${this.me.id})`);
    if (fresh && notify && mine && now() - message.createdAt < 300) {
      const where = conv.kind === 'channel' ? ` in #${conv.title}` : '';
      this.onNotify(`${oneLine(message.sender.name ?? 'SoWork')}${where}: ${plain(message.text).slice(0, 120)}`);
    }
  }

  async open(id: string): Promise<void> {
    this.currentId = id;
    this.threadId = null;
    this.onChange();
    const conv = this.convs.get(id);
    if (!conv || conv.draftTo) return;
    this.saved.lastConv = id;
    await this.refresh();
  }

  /** Read the newest page of the open conversation, and its open thread. */
  async refresh(): Promise<void> {
    const conv = this.current;
    if (!conv || conv.draftTo) return;
    const threadId = this.threadId;
    const added = this.added;
    const [page, thread] = await Promise.all([
      this.api.messages(conv.id, conv.kind !== 'channel'),
      threadId ? this.api.thread(threadId) : null,
    ]);
    // A message sent during the read is not in the answer: wait for the next one.
    if (added !== this.added) return;
    if (threadId && thread) this.threads.set(threadId, thread);
    const old = this.panes.get(conv.id);
    const first = page.messages[0];
    // Keep the older pages. The new page replaces its own range, so an edit or
    // a deletion inside it shows. Without overlap there would be a gap.
    const overlaps = old && first && old.messages.some((m) => m.id === first.id);
    const older = overlaps ? old.messages.filter((m) => byTime(m, first) < 0) : [];
    this.panes.set(conv.id, {
      messages: [...older, ...page.messages],
      loaded: true,
      more: older.length > 0 ? (old?.more ?? false) : page.more,
    });
    const last = page.messages.at(-1);
    if (last && this.currentId === conv.id) {
      conv.lastAt = Math.max(conv.lastAt, last.createdAt);
      conv.unread = false;
      this.saved.seen[conv.id] = Math.max(this.saved.seen[conv.id] ?? 0, last.createdAt);
    }
  }

  async loadOlder(): Promise<boolean> {
    const conv = this.current;
    const pane = conv && this.panes.get(conv.id);
    const first = pane?.messages[0];
    if (!conv || !pane?.more || !first) return false;
    const page = await this.api.messages(conv.id, conv.kind !== 'channel', { before: first.id });
    const latest = this.panes.get(conv.id);
    if (!latest || latest.messages[0]?.id !== first.id) return false;
    this.panes.set(conv.id, { ...latest, messages: [...page.messages, ...latest.messages], more: page.more });
    return page.messages.length > 0;
  }

  async openThread(message: Message): Promise<void> {
    const root = message.parentId ?? message.id;
    this.threads.set(root, await this.api.thread(root));
    this.threadId = root;
  }

  async send(conv: Conv, threadId: string | null, text: string): Promise<void> {
    if (conv.draftTo) {
      const sent = await this.api.sendDm(conv.draftTo, text);
      const real = { ...conv, id: sent.channel.id, draftTo: undefined, lastAt: sent.createdAt };
      this.convs.delete(conv.id);
      this.convs.set(real.id, real);
      if (this.currentId === conv.id) await this.open(real.id);
      return;
    }
    this.add(conv, threadId, await this.api.send(conv.id, text, threadId ?? undefined));
  }

  add(conv: Conv, threadId: string | null, message: Message): void {
    this.added++;
    const list = threadId ? this.threads.get(threadId)?.messages : this.panes.get(conv.id)?.messages;
    if (list && !list.some((m) => m.id === message.id)) list.push(message);
    if (!threadId) conv.lastAt = message.createdAt;
  }

  /** The existing 1:1 DM or a new one that starts with the first message. */
  async openDm(ids: string[]): Promise<void> {
    const wanted = new Set(ids.filter((id) => id !== this.me.id));
    const match = (people: User[]) => people.length === wanted.size && people.every((p) => wanted.has(p.id));
    let found = [...this.convs.values()].find((c) => c.kind === 'workspace' && !c.draftTo && match(c.people));
    const [first] = wanted;
    if (!found && first) {
      const dms = await this.api.dms('workspace', { userId: first });
      const dm = dms.find((d) => match(d.participants.filter((p) => p.id !== this.me.id)));
      if (dm) found = this.putDm(dm, 'workspace');
    }
    if (found) return this.open(found.id);
    const people = [...wanted].map((id) => this.users.get(id) ?? { id });
    const id = `new:${[...wanted].sort().join(',')}`;
    this.convs.set(id, {
      id,
      kind: 'workspace',
      title: people.map((p) => oneLine(p.name ?? p.id)).join(', '),
      private: true,
      archived: false,
      people,
      lastAt: now(),
      unread: false,
      draftTo: [...wanted],
    });
    await this.open(id);
  }

  /** Unread first. Support conversations stay in their own section. */
  section(conv: Conv): Section {
    return conv.unread && conv.kind !== 'support' ? 'unread' : conv.kind;
  }

  /** The sidebar, in order. It has the recent DMs only; Ctrl+K has all of them. */
  sidebar(): Conv[] {
    const all = [...this.convs.values()].filter((c) => !c.archived || c.id === this.currentId);
    const of = (section: Section) => all.filter((c) => this.section(c) === section);
    const recent = (a: Conv, b: Conv) => b.lastAt - a.lastAt;
    const top = (list: Conv[], n: number) =>
      list.sort(recent).filter((c, i) => i < n || c.id === this.currentId);
    return [
      ...of('unread').sort(recent),
      ...top(of('workspace'), 12),
      ...of('channel').sort((a, b) => a.title.localeCompare(b.title)),
      ...top(of('external'), 5),
      ...top(of('support'), 10),
    ];
  }

  /** Run a background read. A failure only shows in the last row. */
  async quietly(work: () => Promise<void>): Promise<void> {
    try {
      await work();
      this.problem = null;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'signed_out') throw err;
      this.problem = err instanceof Error ? oneLine(err.message) : 'Unknown error';
    }
    this.onChange();
  }
}

/** Message text without Markdown links, for one-line previews. */
export function plain(text: string): string {
  return oneLine(unescape(softBreaks(autolinks(text)).replace(/\[((?:\\.|[^\]\\])*)\]\([^)\s]+\)/g, '$1')));
}
