import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ApiError, KeyTransport, McpTransport, MCP_URL, type TokenSource, type Transport } from './api.ts';

const run = promisify(execFile);
const SERVICE = 'sochat';
const ACCOUNT = 'session';

export const CONFIG_DIR =
  process.env.SOCHAT_HOME ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'sochat');
const FILE = join(CONFIG_DIR, 'session.json');

export type Session =
  | { kind: 'key'; key: string }
  | { kind: 'oauth'; clientId: string; access: string; refresh: string; expiresAt: number };

/** Session storage: the macOS Keychain, or a file only the user can read. */
const useKeychain = process.platform === 'darwin' && !process.env.SOCHAT_HOME;

export async function loadSession(): Promise<Session | null> {
  try {
    if (useKeychain) {
      const { stdout } = await run('security', ['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w']);
      return JSON.parse(Buffer.from(stdout.trim(), 'base64').toString());
    }
    return JSON.parse(await readFile(FILE, 'utf8'));
  } catch {
    return null;
  }
}

export async function saveSession(session: Session): Promise<void> {
  const text = JSON.stringify(session);
  if (!useKeychain) {
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
    await writeFile(FILE, text, { mode: 0o600 });
    return;
  }
  // The command goes through stdin, so the secret never shows in `ps`.
  const secret = Buffer.from(text).toString('base64');
  await new Promise<void>((resolve, reject) => {
    const child = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.on('close', () => resolve());
    child.stdin.end(`add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -w ${secret}\n`);
  });
  // `security -i` exits with 0 even when a command fails.
  const saved = await loadSession();
  if (JSON.stringify(saved) !== text) throw new Error('The Keychain did not save the session.');
}

export async function clearSession(): Promise<void> {
  if (useKeychain) {
    await run('security', ['delete-generic-password', '-s', SERVICE, '-a', ACCOUNT]).catch(() => {});
  } else await rm(FILE, { force: true });
}

export function openUrl(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(command, [url], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

interface AuthServer {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint: string;
}

/** The addresses that the server publishes about itself (RFC 8414). */
async function authServer(): Promise<AuthServer> {
  const res = await fetch(`${MCP_URL}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(20_000) });
  const data: any = await res.json().catch(() => ({}));
  const names = ['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'revocation_endpoint'];
  // Secrets go to these addresses, so they must be on the server we asked.
  const origin = new URL(MCP_URL).origin;
  if (!res.ok || !names.every((n) => typeof data[n] === 'string' && new URL(data[n]).origin === origin)) {
    throw new ApiError(`The sign-in service did not answer correctly (HTTP ${res.status})`, 'auth_server', res.status);
  }
  return data;
}

async function postForm(url: string, form: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(20_000),
  });
}

async function tokenRequest(clientId: string, form: Record<string, string>): Promise<Session> {
  const res = await postForm((await authServer()).token_endpoint, { client_id: clientId, resource: MCP_URL, ...form });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token || !data.refresh_token) {
    const code = data.error?.code ?? data.error ?? 'token_error';
    const message = data.error_description ?? data.error?.message ?? `HTTP ${res.status}`;
    throw new ApiError(message, String(code), res.status);
  }
  return {
    kind: 'oauth',
    clientId,
    access: data.access_token,
    refresh: data.refresh_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>SoChat</title><body style="font:16px system-ui;display:grid;place-items:center;height:90vh"><div><h1>${title}</h1><p>${text}</p></div>`;

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Browser sign-in: OAuth authorization code with PKCE. The client registers
 * itself, and a server on 127.0.0.1 gets the answer from the browser.
 */
export async function browserLogin(
  show: (url: string) => void,
  cancel?: AbortSignal,
  timeoutMs = 10 * 60_000,
): Promise<Session> {
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  let settle: { resolve: (code: string) => void; reject: (err: Error) => void };
  const answer = new Promise<string>((resolve, reject) => (settle = { resolve, reject }));
  answer.catch(() => {});
  cancel?.addEventListener('abort', () => settle.reject(new Error('Sign-in cancelled.')));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const respond = (status: number, title: string, text: string) =>
      res.writeHead(status, { 'content-type': 'text/html', connection: 'close' }).end(page(title, text));
    if (url.pathname !== '/callback' || !same(url.searchParams.get('state') ?? '', state)) {
      respond(404, 'Not found', 'This address only receives the SoWork sign-in.');
      return;
    }
    const code = url.searchParams.get('code');
    if (code) {
      respond(200, 'Connected', 'You can close this tab and go back to the terminal.');
      settle.resolve(code);
    } else {
      respond(200, 'Not connected', 'SoWork did not give access. Go back to the terminal.');
      settle.reject(new Error(url.searchParams.get('error_description') ?? 'Access was not granted.'));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const timer = setTimeout(() => settle.reject(new Error('The sign-in took too long.')), timeoutMs);

  try {
    const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
    const endpoints = await authServer();
    const registered = await fetch(endpoints.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'SoChat', redirect_uris: [redirect] }),
      signal: AbortSignal.timeout(20_000),
    });
    const client: any = await registered.json().catch(() => ({}));
    if (!registered.ok || !client.client_id) {
      throw new Error(`SoWork did not register the app (HTTP ${registered.status}).`);
    }
    const url = new URL(endpoints.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirect,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: MCP_URL,
      scope: 'mcp:tools offline_access',
    }).toString();
    cancel?.throwIfAborted();
    show(url.href);
    const code = await answer;
    return await tokenRequest(client.client_id, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    });
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** Gives a valid access token, and renews it when it is old or refused. */
export class OAuthTokens implements TokenSource {
  private session: Extract<Session, { kind: 'oauth' }>;
  private renewal: Promise<string> | null = null;
  constructor(session: Extract<Session, { kind: 'oauth' }>) {
    this.session = session;
  }

  async get(rejected?: string): Promise<string> {
    const { access, expiresAt } = this.session;
    if (access !== rejected && expiresAt - Date.now() > 60_000) return access;
    this.renewal ??= this.renew().finally(() => (this.renewal = null));
    return this.renewal;
  }

  private async renew(): Promise<string> {
    // Another window may have renewed the shared session already.
    if (await this.adoptStored()) return this.session.access;
    let next: Session;
    try {
      next = await tokenRequest(this.session.clientId, {
        grant_type: 'refresh_token',
        refresh_token: this.session.refresh,
      });
    } catch (err) {
      if (!(err instanceof ApiError)) throw new ApiError('No connection to SoWork', 'network');
      if (err.code === 'auth_server' || err.status >= 500 || err.status === 429) throw err;
      if (await this.adoptStored()) return this.session.access;
      throw new ApiError('Your session ended. Sign in again.', 'signed_out', 401);
    }
    if (next.kind === 'oauth') this.session = next;
    await saveSession(next);
    return this.session.access;
  }

  private async adoptStored(): Promise<boolean> {
    const stored = await loadSession();
    if (stored?.kind !== 'oauth' || stored.access === this.session.access) return false;
    if (stored.expiresAt - Date.now() < 60_000) return false;
    this.session = stored;
    return true;
  }
}

export function transportFor(session: Session): Transport {
  return session.kind === 'key' ? new KeyTransport(session.key) : new McpTransport(new OAuthTokens(session));
}

/** Tell SoWork to forget the session. Best effort: the local copy goes anyway. */
export async function revoke(session: Session): Promise<void> {
  if (session.kind !== 'oauth') return;
  try {
    await postForm((await authServer()).revocation_endpoint, { client_id: session.clientId, token: session.refresh });
  } catch {
    // Offline, for example.
  }
}
