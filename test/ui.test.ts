import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { Handlers, Mouse, Terminal } from '../src/terminal.ts';
import { fakeSoWork } from './fake.ts';

const { state, base, close } = await fakeSoWork();
process.env.SOWORK_API_URL = `${base}/rest`;
process.env.SOWORK_MCP_URL = base;
process.env.SOCHAT_HOME = await mkdtemp(join(tmpdir(), 'sochat-'));
const { Api, KeyTransport } = await import('../src/api.ts');
const { App } = await import('../src/app.ts');
const { loadSession } = await import('../src/auth.ts');
const { Shell } = await import('../src/shell.ts');
const { Store } = await import('../src/store.ts');
const { Reports } = await import('../src/terminal.ts');
const { width } = await import('../src/text.ts');
const { Welcome } = await import('../src/welcome.ts');
after(close);

class FakeTerminal {
  cols = 100;
  height = 24;
  rows: string[] = [];
  hand = false;
  on!: Handlers;
  start(on: Handlers) {
    this.on = on;
  }
  draw(rows: string[]) {
    this.rows = rows;
  }
  pointer(hand: boolean) {
    this.hand = hand;
  }
  notify() {}
  copy() {}

  get plain() {
    return this.rows.map((r) => r.replace(/\x1b\[[\d;]*m/g, ''));
  }
  get screen() {
    return this.plain.join('\n');
  }
  find(text: string) {
    const y = this.plain.findIndex((r) => r.includes(text));
    assert.ok(y >= 0, `"${text}" is not on the screen:\n${this.screen}`);
    const row = this.plain[y] ?? '';
    return { x: width(row.slice(0, row.indexOf(text))), y };
  }
  async key(...names: string[]) {
    for (const name of names) {
      const text = name.length === 1 ? name : '';
      this.on.key({ name, text, ctrl: false, meta: false, shift: false });
      await settle();
    }
  }
  async type(text: string) {
    await this.key(...text);
  }
  async mouse(kind: 'move' | 'down', text: string) {
    this.on.mouse({ kind, ...this.find(text) });
    await settle();
  }
}

const settle = () => new Promise((r) => setTimeout(r, 25));

const users = [
  { id: 'me', name: 'Me' },
  { id: 'u2', name: 'Alice' },
  { id: 'u3', name: 'Bob' },
];
const msg = (id: string, createdAt: number, extra: object = {}) => ({
  id,
  createdAt,
  text: `text ${id}`,
  sender: users[1],
  channel: { id: 'c1', type: 'public', name: 'alpha' },
  reactions: [],
  ...extra,
});
let history: any[] = [];

beforeEach(() => {
  state.calls.length = 0;
  history = Array.from({ length: 30 }, (_, i) => msg(`m${i}`, 1_700_000_000 + i * 1000));
  history[29] = msg('m29', 1_700_029_000, { replyCount: 2, text: 'see https://a.example/x' });
  state.answer = (op, args) => {
    if (op === 'GET /me') return users[0];
    if (op === 'GET /users') return { users };
    if (op === 'GET /chat/channels') {
      return { channels: args.updatedSince ? [] : [{ id: 'c1', name: 'alpha', type: 'public' }, { id: 'c2', name: 'beta', type: 'private' }] };
    }
    if (op === 'GET /chat/dms') {
      const list = args.scope === 'workspace' && !args.unread ? [{ id: 'd1', type: 'direct', participants: [users[0], users[1]], lastMessageAt: 5 }] : [];
      return { conversations: list };
    }
    if (op.endsWith('/replies')) return { parent: history[29], messages: [msg('r1', 1_700_029_500, { parentId: 'm29', text: 'a reply' })] };
    if (op.startsWith('POST') && op.endsWith('/messages')) return msg('sent', 1_700_099_000, { ...args, sender: users[0] });
    if (op.endsWith('/messages')) return { messages: op.includes('c1') ? history : [] };
    return {};
  };
});

async function chat() {
  const term = new FakeTerminal();
  const shell = new Shell(term as unknown as Terminal);
  shell.start();
  const store = new Store(new Api(new KeyTransport('sw_x')), process.env.SOCHAT_HOME ?? '');
  let outcome: unknown;
  const app = new App(store, shell, 'key', (o) => (outcome = o));
  shell.show(app);
  app.run();
  await new Promise((r) => setTimeout(r, 120));
  return { term, store, outcome: () => outcome };
}

test('arrows go through the whole chat and back', async () => {
  const { term, store, outcome } = await chat();
  assert.equal(store.currentId, 'd1');
  await term.key('left', 'down', 'right');
  assert.equal(store.currentId, 'c1', 'the list opens a channel with →');
  await term.key('up');
  assert.match(term.screen, /▌ .*https:\/\/a\.example/);
  await term.key('right');
  assert.match(term.screen, /Open the thread/);
  await term.key('left');
  assert.doesNotMatch(term.screen, /Open the thread/);
  await term.key('return', 'return');
  assert.equal(store.threadId, 'm29');
  assert.match(term.screen, /a reply/);
  await term.key('escape');
  assert.equal(store.threadId, null);
  assert.match(term.screen, /▌ /, 'back on the message of the thread');
  await term.key('down');
  await term.type('hi');
  await term.key('return');
  assert.deepEqual(state.calls.findLast((c) => c.op.startsWith('POST'))?.args, { text: 'hi' });
  // List, menu, account, and up again one level at a time.
  await term.key('escape', 'left');
  assert.match(term.screen, /─ Menu ─/);
  for (let i = 0; i < 6; i++) await term.key('down');
  await term.key('right');
  assert.match(term.screen, /Sign out/);
  await term.key('down', 'right');
  assert.match(term.screen, /Sign out of SoWork\?/);
  await term.key('left');
  assert.match(term.screen, /─ Account ─/);
  await term.key('left');
  assert.match(term.screen, /─ Menu ─/);
  await term.key('down', 'down', 'right');
  assert.equal(outcome(), 'quit');
});

test('every row always has the width of the screen', async () => {
  const { term, store } = await chat();
  await store.open('c1');
  for (const [cols, height] of [[100, 24], [71, 12], [40, 10], [200, 50]] as const) {
    Object.assign(term, { cols, height });
    for (const key of ['up', 'right', 'left', 'left', 'right', '/', 'backspace']) {
      await term.key(key);
      assert.equal(term.rows.length, height);
      for (const row of term.plain) assert.equal(width(row), cols, `${key} at ${cols}: ${row}`);
    }
  }
});

test('mouse: hover lights a row, a click opens, chooses and closes', async () => {
  const { term, store } = await chat();
  const lit = () => term.rows.filter((r) => r.includes('48;5;236')).length;
  await term.mouse('move', 'beta');
  assert.equal(lit(), 1);
  assert.equal(term.hand, true);
  await term.key('up');
  assert.equal(lit(), 0, 'the keyboard takes over');
  await term.mouse('down', 'alpha');
  assert.equal(store.currentId, 'c1');
  await term.mouse('down', '2 replies');
  assert.equal(store.threadId, 'm29');
  await term.mouse('down', ' ‹ ');
  assert.equal(store.threadId, null);
  await term.mouse('down', 'text m28');
  await term.mouse('down', 'text m28');
  await term.mouse('down', 'React');
  await term.mouse('down', 'rocket');
  assert.deepEqual(state.calls.find((c) => c.op.endsWith('/reactions'))?.args, { type: 'rocket' });
  await term.mouse('down', '⋯');
  assert.match(term.screen, /Members/);
  term.on.mouse({ kind: 'down', x: 0, y: 0 });
  await settle();
  assert.doesNotMatch(term.screen, /Members/);
  await term.mouse('down', 'Message #alpha');
  await term.type('abcd');
  await term.mouse('down', 'bcd');
  await term.type('-');
  assert.match(term.screen, /› a-bcd/);
  await term.mouse('down', 'Send ⏎');
  assert.equal(state.calls.findLast((c) => c.op.startsWith('POST'))?.args.text, 'a-bcd');
});

test('the wheel scrolls what is under the pointer, and new messages do not move the view', async () => {
  const { term, store } = await chat();
  await store.open('c1');
  store.onChange();
  await settle();
  const at = term.find('text m28');
  for (let i = 0; i < 5; i++) term.on.mouse({ kind: 'wheel', dir: -1, ...at });
  await settle();
  const before = term.plain.slice(2, 18);
  assert.match(term.screen, /↓ Newest/);
  history = [...history, msg('m30', 1_700_030_000)];
  await store.refresh();
  store.onChange();
  await settle();
  assert.deepEqual(term.plain.slice(2, 17), before.slice(0, 15));
  await term.mouse('down', '↓ Newest');
  assert.match(term.screen, /text m30/);
});

test('sign-in: browser, cancel, a bad key and a good key', async () => {
  const term = new FakeTerminal();
  const shell = new Shell(term as unknown as Terminal);
  shell.start();
  let result: unknown = 'open';
  shell.show(new Welcome(shell, { message: { text: 'You signed out.', error: false } }, (s) => (result = s)));
  await settle();
  assert.match(term.screen, /You signed out/);
  await term.key('down', 'right');
  term.on.paste('nope');
  await settle();
  assert.doesNotMatch(term.screen, /nope/, 'the key does not show');
  await term.key('return');
  assert.equal(result, 'open');
  await term.key('escape');
  assert.match(term.screen, /Continue with the browser/);

  state.answer = () => {
    throw 'invalid_api_key';
  };
  await term.key('down', 'return');
  term.on.paste('sw_bad');
  await settle();
  await term.key('return');
  await settle();
  assert.match(term.screen, /Refused: invalid_api_key/);
  state.answer = () => users[0];
  await term.key('down', 'return');
  term.on.paste(' sw_good\n');
  await settle();
  await term.key('return');
  await settle();
  assert.deepEqual(result, { kind: 'key', key: 'sw_good' });
  assert.deepEqual(await loadSession(), result);
});

test('mouse reports are taken out of the keys, also in pieces', () => {
  const seen: (Mouse | boolean)[] = [];
  const r = new Reports({ mouse: (m) => seen.push(m), background: (l) => seen.push(l) });
  assert.equal(r.push('a\x1b[<35;3;4Mb\x1b[<0;1'), 'ab');
  assert.equal(r.push('0;2Mc\x1b[<0;10;2m\x1b[<65;1;1M\x1b]11;rgb:ffff/ffff/f0f0\x1b'), 'c');
  assert.equal(r.push('\\\x1b[A'), '\x1b[A', 'other sequences pass');
  assert.equal(r.push('\x1b'), '');
  assert.equal(r.flush(), '\x1b', 'Esc alone passes after a moment');
  assert.deepEqual(seen, [
    { kind: 'move', x: 2, y: 3 },
    { kind: 'down', x: 9, y: 1 },
    { kind: 'wheel', dir: 1, x: 0, y: 0 },
    true,
  ]);
});
