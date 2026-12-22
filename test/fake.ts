import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A small SoWork: the REST API, the MCP endpoint and its OAuth server. */
export async function fakeSoWork() {
  const calls: { op: string; args: any; auth?: string }[] = [];
  const state = {
    calls,
    challenge: '',
    redirect: '',
    access: 'at_1',
    refresh: 'rt_1',
    refreshes: 0,
    uploads: [] as string[],
    /** Answer for an operation; throw a string to answer with an error code. */
    answer: (_op: string, _args: any): any => ({}),
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    const send = (status: number, data?: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(data === undefined ? '' : JSON.stringify(data));
    const auth = req.headers.authorization;

    if (url.pathname === '/.well-known/oauth-authorization-server') {
      const at = (name: string) => `http://${req.headers.host}/oauth/${name}`;
      return send(200, {
        authorization_endpoint: at('authorize'),
        token_endpoint: at('token'),
        registration_endpoint: at('register'),
        revocation_endpoint: at('revoke'),
      });
    }
    if (url.pathname === '/oauth/register') {
      state.redirect = JSON.parse(body).redirect_uris[0];
      return send(201, { client_id: 'client_1' });
    }
    if (url.pathname === '/oauth/token') {
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'authorization_code') {
        const hash = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        const ok = form.get('code') === 'code_1' && hash === state.challenge && form.get('redirect_uri') === state.redirect;
        if (!ok) return send(400, { error: 'invalid_grant' });
      } else {
        if (form.get('refresh_token') !== state.refresh) return send(400, { error: 'invalid_grant' });
        state.refreshes++;
        state.access = `at_${state.refreshes + 1}`;
        state.refresh = `rt_${state.refreshes + 1}`;
      }
      return send(200, { access_token: state.access, refresh_token: state.refresh, expires_in: 3600 });
    }
    if (url.pathname === '/upload') {
      state.uploads.push(body);
      return send(204);
    }
    if (url.pathname.startsWith('/rest')) {
      const op = `${req.method} ${url.pathname.slice(5)}`;
      const args = body ? JSON.parse(body) : Object.fromEntries(url.searchParams);
      calls.push({ op, args, auth });
      try {
        return send(200, state.answer(op, args));
      } catch (code) {
        return send(404, { error: { code, message: `Refused: ${code}` } });
      }
    }
    // MCP
    if (auth !== `Bearer ${state.access}`) return send(401, { error: 'invalid_token' });
    const rpc = JSON.parse(body);
    const { name, arguments: args } = rpc.params;
    calls.push({ op: name, args, auth });
    try {
      const structuredContent = state.answer(name, args);
      return send(200, { jsonrpc: '2.0', id: rpc.id, result: { structuredContent, content: [] } });
    } catch (code) {
      const text = JSON.stringify({ code, message: `Refused: ${code}` });
      return send(200, { jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text }] } });
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, base, close: () => server.close() };
}
