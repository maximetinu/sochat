import assert from 'node:assert/strict';
import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fakeSoWork } from './fake.ts';

const home = await mkdtemp(join(tmpdir(), 'sochat-'));
const { state, base, close } = await fakeSoWork();
process.env.SOWORK_API_URL = `${base}/rest`;
process.env.SOWORK_MCP_URL = base;
process.env.SOCHAT_HOME = home;
const { Api, KeyTransport, McpTransport } = await import('../src/api.ts');
const auth = await import('../src/auth.ts');
const { Store } = await import('../src/store.ts');
after(close);
beforeEach(() => {
  state.calls.length = 0;
  state.answer = () => ({});
});

const msg = (id: string, createdAt: number, extra: object = {}) => ({
  id,
  createdAt,
  text: id,
  sender: { id: 'u2', name: 'Alice' },
  channel: { id: 'c1', type: 'public' },
  ...extra,
});

async function signIn() {
  return auth.browserLogin((link) => {
    const url = new URL(link);
    state.challenge = url.searchParams.get('code_challenge') ?? '';
    const back = `${url.searchParams.get('redirect_uri')}?code=code_1&state=`;
    void fetch(`${back}wrong`).then((r) => {
      assert.equal(r.status, 404);
      return fetch(back + url.searchParams.get('state'));
    });
  });
}

test('browser sign-in, private storage, and renewal of a refused token', async () => {
  const session = await signIn();
  assert.equal(session.kind, 'oauth');
  await auth.saveSession(session);
  assert.equal((await stat(join(home, 'session.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await auth.loadSession(), session);

  const api = new Api(auth.transportFor(session));
  state.answer = () => ({ id: 'me', name: 'Me' });
  assert.equal((await api.me()).name, 'Me');

  state.access = 'revoked-elsewhere';
  const results = await Promise.all([api.me(), api.me(), api.me()]);
  assert.equal(results.length, 3);
  assert.equal(state.refreshes, 1, 'calls at the same time renew once');
  const stored = await auth.loadSession();
  assert.equal(stored?.kind === 'oauth' && stored.refresh, 'rt_2');

  // A second window still has the old token: it must take the stored one.
  const other = new Api(auth.transportFor(session));
  assert.equal((await other.me()).id, 'me');
  assert.equal(state.refreshes, 1);
});

test('a refused renewal ends the session', async () => {
  const tokens = new auth.OAuthTokens({ kind: 'oauth', clientId: 'x', access: 'a', refresh: 'bad', expiresAt: 0 });
  await auth.clearSession();
  await assert.rejects(new Api(new McpTransport(tokens)).me(), { code: 'signed_out' });
});

test('access denied in the browser is an error', async () => {
  const login = auth.browserLogin((link) => {
    const url = new URL(link);
    void fetch(`${url.searchParams.get('redirect_uri')}?error=access_denied&state=${url.searchParams.get('state')}`);
  });
  await assert.rejects(login, /not granted/);
});

test('REST puts ids in the path and the rest in the query or the body', async () => {
  const api = new Api(new KeyTransport('sw_x'));
  state.answer = () => ({ messages: [msg('b', 2), msg('a', 1)] });
  const page = await api.messages('c1', false, { before: 'z' });
  assert.deepEqual(page.messages.map((m) => m.id), ['a', 'b']);
  await api.send('c1', 'hi', 'root');
  await api.unreact('m1', '👍');
  assert.deepEqual(state.calls.map(({ op, args }) => [op, args]), [
    ['GET /chat/channels/c1/messages', { limit: '50', before: 'z' }],
    ['POST /chat/channels/c1/messages', { text: 'hi', parentId: 'root' }],
    ['DELETE /chat/messages/m1/reactions/%F0%9F%91%8D', {}],
  ]);
  assert.equal(state.calls[0]?.auth, 'Bearer sw_x');
});

test('MCP and REST report the message of the server', async () => {
  state.answer = () => {
    throw 'not_found';
  };
  await assert.rejects(new Api(new KeyTransport('sw_x')).me(), { message: 'Refused: not_found', code: 'not_found' });
  const mcp = new Api(new McpTransport({ get: async () => state.access }));
  await assert.rejects(mcp.me(), { message: 'Refused: not_found', code: 'not_found' });
});

test('a browser session sends a 1:1 DM, and says what needs a key', async () => {
  const mcp = new Api(new McpTransport({ get: async () => state.access }));
  await mcp.sendDm(['u2'], 'hi');
  assert.deepEqual(state.calls[0]?.args, { recipientId: 'u2', text: 'hi' });
  assert.throws(() => mcp.sendDm(['u2', 'u3'], 'hi'), /API key/);
  await assert.rejects(mcp.sendFile('c1', '/etc/hosts', ''), /API key/);
});

test('a file goes to its slot and then into a message', async () => {
  const path = join(home, 'note.txt');
  await writeFile(path, 'hello file');
  state.answer = (op, args) =>
    op.endsWith('/attachments')
      ? { attachment: { key: 'k', mime: 'text/plain', ...args }, upload: { url: `${base}/upload`, fields: { policy: 'p1' } } }
      : msg('sent', 1);
  await new Api(new KeyTransport('sw_x')).sendFile('c1', path, 'look');
  const form = state.uploads[0] ?? '';
  assert.ok(form.indexOf('policy') < form.indexOf('hello file'), 'the file is the last field');
  assert.deepEqual(state.calls[1]?.args, {
    text: 'look',
    attachments: [{ key: 'k', mime: 'text/plain', name: 'note.txt', size: 10 }],
  });
});

test('a long thread loads backward to its start', async () => {
  state.answer = (_op, args) =>
    args.before
      ? { parent: msg('root', 0), messages: [msg('a', 1)] }
      : { parent: msg('root', 0), messages: [msg('b', 2)], nextCursor: 'b' };
  const thread = await new Api(new KeyTransport('sw_x')).thread('root');
  assert.deepEqual(thread.messages.map((m) => m.id), ['a', 'b']);
});

test('refresh keeps older pages, and shows edits and deletions', async () => {
  let page = [msg('m3', 3), msg('m4', 4)];
  state.answer = (_op, args) => (args.before ? { messages: [msg('m1', 1), msg('m2', 2)] } : { messages: page, nextCursor: 'm3' });
  const store = new Store(new Api(new KeyTransport('sw_x')), home);
  store.putChannel({ id: 'c1', name: 'general', type: 'public' });
  await store.open('c1');
  await store.loadOlder();
  const ids = () => store.panes.get('c1')?.messages.map((m) => m.text);
  assert.deepEqual(ids(), ['m1', 'm2', 'm3', 'm4']);
  page = [msg('m3', 3, { text: 'edited' }), msg('m5', 5)];
  await store.refresh();
  assert.deepEqual(ids(), ['m1', 'm2', 'edited', 'm5']);
  // A page with no overlap would leave a hole, so the older part goes away.
  page = [msg('m90', 90)];
  await store.refresh();
  assert.deepEqual(ids(), ['m90']);
});

test('unread: own messages and seen messages do not count, a mention notifies', async () => {
  const now = Math.floor(Date.now() / 1000);
  const latest: Record<string, any> = {
    c1: msg('x', now),
    c2: msg('y', now, { sender: { id: 'me' } }),
    c3: msg('z', now, { text: 'hey [@Me](user:me)' }),
  };
  state.answer = (op, args) => {
    if (op === 'GET /me') return { id: 'me', name: 'Me' };
    if (op === 'GET /users') return { users: [] };
    if (op === 'GET /chat/dms') return { conversations: [] };
    if (op === 'GET /chat/channels') return { channels: ['c1', 'c2', 'c3'].map((id) => ({ id, name: id, type: 'public' })) };
    const id = op.split('/')[3] ?? '';
    return { messages: args.limit === '1' ? [latest[id]] : [msg('old', 1)] };
  };
  const store = new Store(new Api(new KeyTransport('sw_x')), await mkdtemp(join(tmpdir(), 'sochat-')));
  const notes: string[] = [];
  store.onNotify = (n) => notes.push(n);
  await store.start();
  assert.deepEqual(store.sidebar().filter((c) => c.unread), [], 'the first run does not mark old channels');
  store.currentId = null;
  await store.syncLists();
  assert.deepEqual(store.sidebar().filter((c) => c.unread).map((c) => c.id).sort(), ['c1', 'c3']);
  assert.deepEqual(notes, ['Alice in #c3: hey @Me']);
});

test('a failed read marks offline, but an ended session goes up', async () => {
  const store = new Store(new Api(new KeyTransport('sw_x')), home);
  await store.quietly(async () => {
    throw new Error('x');
  });
  assert.equal(store.problem, 'x');
  const { ApiError } = await import('../src/api.ts');
  await assert.rejects(store.quietly(async () => {
    throw new ApiError('bye', 'signed_out', 401);
  }));
});
