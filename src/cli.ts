#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { Api } from './api.ts';
import { App, type Outcome } from './app.ts';
import { browserLogin, clearSession, CONFIG_DIR, loadSession, openUrl, revoke, saveSession, transportFor, type Session } from './auth.ts';
import { Shell } from './shell.ts';
import { Store } from './store.ts';
import { Terminal } from './terminal.ts';
import { oneLine } from './text.ts';
import { Welcome } from './welcome.ts';

const HELP = `sochat: SoWork chat in the terminal

  sochat                Open the chat. The first time, it shows the sign-in
  sochat login          Sign in with the browser
  sochat login --key    Sign in with an API key
  sochat logout         Sign out and delete the local session
  sochat status         Show who is signed in

Sign-in, sign-out and the change of account are also in the menu of the chat.
SOWORK_API_KEY, when it is set, is used in place of the saved session.`;

/** Read a secret without showing it. Also reads a pipe. */
async function askSecret(question: string): Promise<string> {
  const tty = process.stdin.isTTY;
  if (tty) process.stdout.write(question);
  const rl = createInterface({ input: process.stdin, terminal: tty });
  const line = await new Promise<string>((resolve) => {
    rl.once('line', resolve);
    rl.once('close', () => resolve(''));
  });
  rl.close();
  if (tty) process.stdout.write('\n');
  return line.trim();
}

async function login(withKey: boolean): Promise<void> {
  const old = await loadSession();
  let session: Session;
  if (withKey) {
    const key = await askSecret('Paste your SoWork API key (it does not show): ');
    if (!key.startsWith('sw_')) throw new Error('A SoWork API key starts with sw_');
    session = { kind: 'key', key };
  } else {
    session = await browserLogin((url) => {
      console.log(`Your browser opens to give access. If it does not, open this link:\n\n${url}\n`);
      openUrl(url);
    });
  }
  const me = await new Api(transportFor(session)).me();
  await saveSession(session);
  if (old) await revoke(old);
  console.log(`Signed in as ${oneLine(me.name ?? me.id)}. Run: sochat`);
}

function envSession(): Session | null {
  const key = process.env.SOWORK_API_KEY;
  return key ? { kind: 'key', key } : null;
}

/** Sign-in and chat, one after the other, until the user quits. */
async function interactive(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('The chat needs a terminal.');
  const term = new Terminal();
  const shell = new Shell(term);
  process.on('exit', () => term.stop());
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(signal, () => process.exit());

  const env = envSession();
  let session = env ?? (await loadSession());
  let message: { text: string; error: boolean } | undefined;
  shell.start();
  const signIn = (options: ConstructorParameters<typeof Welcome>[1]) =>
    new Promise<Session | null>((resolve) => shell.show(new Welcome(shell, options, resolve)));

  for (;;) {
    session ??= await signIn({ message });
    if (!session) return;
    message = undefined;
    const active = session;
    const store = new Store(new Api(transportFor(active)), CONFIG_DIR);
    const account = active === env ? 'env' : active.kind === 'key' ? 'key' : 'browser';
    const outcome = await new Promise<Outcome>((resolve) => {
      const app = new App(store, shell, account, resolve);
      shell.show(app);
      app.run();
    });
    if (store.me.id) await store.save().catch(() => {});

    if (outcome === 'quit') return;
    if (outcome === 'switch') {
      const next = await signIn({ canGoBack: true });
      if (next) {
        if (active !== env) await revoke(active);
        session = next;
      } else if (active !== env) session = await loadSession();
    } else if (outcome === 'signout') {
      shell.show(null);
      await revoke((await loadSession()) ?? active);
      await clearSession();
      session = null;
      message = { text: 'You signed out.', error: false };
    } else {
      session = null;
      message = { text: oneLine(outcome.message), error: true };
    }
  }
}

async function main(): Promise<void> {
  const [command, flag] = process.argv.slice(2);
  switch (command) {
    case undefined:
      return interactive();
    case 'login':
      return login(flag === '--key');
    case 'logout': {
      const session = await loadSession();
      if (session) await revoke(session);
      await clearSession();
      console.log(session ? 'Signed out.' : 'You were not signed in.');
      return;
    }
    case 'status': {
      const session = envSession() ?? (await loadSession());
      if (!session) {
        console.log('Not signed in. Run: sochat');
        process.exitCode = 1;
        return;
      }
      const me = await new Api(transportFor(session)).me();
      console.log(`${oneLine(me.name ?? me.id)}, with ${session.kind === 'key' ? 'an API key' : 'the browser sign-in'}`);
      return;
    }
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      process.exitCode = 2;
  }
}

main().then(
  // Do not wait for reads that are still on their way.
  () => process.exit(),
  (err: unknown) => {
    console.error(oneLine(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  },
);
