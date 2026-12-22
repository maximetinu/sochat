import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';

export const REST_URL = process.env.SOWORK_API_URL ?? 'https://api.sowork.com/public/v1';
export const MCP_URL = process.env.SOWORK_MCP_URL ?? 'https://mcp.sowork.com';

export interface User {
  id: string;
  name?: string;
  presence?: { availability: string; textStatus?: string };
}
export interface Attachment {
  index: number;
  name: string;
  mime: string;
  size: number;
}
export interface Reaction {
  type: string;
  emoji?: string;
  count: number;
  users: User[];
}
export interface Message {
  id: string;
  channel: { id: string; type: string; name?: string };
  text: string;
  sender: User;
  createdAt: number;
  parentId?: string;
  replyCount?: number;
  attachments?: Attachment[];
  reactions?: Reaction[];
  url?: string;
}
export interface Channel {
  id: string;
  name?: string;
  type: string;
  description?: string;
  archivedAt?: number;
}
export interface Dm {
  id: string;
  type: 'direct' | 'group' | 'support';
  isSelf?: boolean;
  participants: User[];
  lastMessage?: Message;
  lastMessageAt?: number;
  unreadCount?: number;
}
export type Scope = 'workspace' | 'external' | 'support';
type Page<K extends string, T> = Record<K, T[]> & { nextCursor?: string };
type Args = Record<string, unknown>;

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * The two ways in. A browser sign-in gives a token that only the MCP server
 * accepts, and an API key works only on the REST API. The documented operations
 * match, so each one has a single name here: the name of its MCP tool.
 */
export interface Transport {
  readonly kind: 'oauth' | 'key';
  call(op: string, args: Args): Promise<unknown>;
}

async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    const timeout = err instanceof Error && err.name === 'TimeoutError';
    throw new ApiError(timeout ? 'SoWork did not answer in time' : 'No connection to SoWork', 'network');
  }
}

async function json(res: Response): Promise<any> {
  const text = await res.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(`Unexpected answer from SoWork (HTTP ${res.status})`, 'bad_response', res.status);
  }
}

const ROUTES: Record<string, [method: string, path: string]> = {
  get_me: ['GET', '/me'],
  list_users: ['GET', '/users'],
  list_channels: ['GET', '/chat/channels'],
  list_dm_conversations: ['GET', '/chat/dms'],
  read_channel_messages: ['GET', '/chat/channels/{channelId}/messages'],
  read_direct_messages: ['GET', '/chat/dms/{channelId}/messages'],
  read_thread: ['GET', '/chat/messages/{messageId}/replies'],
  search_messages: ['GET', '/chat/search'],
  send_channel_message: ['POST', '/chat/channels/{channelId}/messages'],
  send_direct_message: ['POST', '/chat/dms'],
  add_reaction: ['POST', '/chat/messages/{messageId}/reactions'],
  remove_reaction: ['DELETE', '/chat/messages/{messageId}/reactions/{type}'],
  get_attachment_download_url: ['GET', '/chat/messages/{messageId}/attachments/{index}'],
  resolve_chat_link: ['GET', '/chat/links/resolve'],
  create_channel: ['POST', '/chat/channels'],
  update_channel: ['PATCH', '/chat/channels/{channelId}'],
  delete_channel: ['DELETE', '/chat/channels/{channelId}'],
  archive_channel: ['POST', '/chat/channels/{channelId}/archive'],
  unarchive_channel: ['DELETE', '/chat/channels/{channelId}/archive'],
  list_channel_members: ['GET', '/chat/channels/{channelId}/members'],
  add_channel_members: ['POST', '/chat/channels/{channelId}/members'],
  remove_channel_member: ['DELETE', '/chat/channels/{channelId}/members/{userId}'],
  create_channel_attachment: ['POST', '/chat/channels/{channelId}/attachments'],
};

export class KeyTransport implements Transport {
  readonly kind = 'key';
  private readonly key: string;
  constructor(key: string) {
    this.key = key;
  }

  async call(op: string, args: Args): Promise<unknown> {
    const route = ROUTES[op];
    if (!route) throw new ApiError(`Unknown operation ${op}`, 'unsupported');
    const [method, template] = route;
    const rest: Args = { ...args };
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = rest[name];
      delete rest[name];
      return encodeURIComponent(String(value));
    });
    const url = new URL(REST_URL + path);
    const headers: Record<string, string> = { authorization: `Bearer ${this.key}` };
    let body: string | undefined;
    const given = Object.entries(rest).filter(([, v]) => v !== undefined);
    if (method === 'GET') for (const [k, v] of given) url.searchParams.set(k, String(v));
    else if (given.length > 0) {
      body = JSON.stringify(Object.fromEntries(given));
      headers['content-type'] = 'application/json';
    }
    const res = await request(url.href, { method, headers, body });
    if (res.status === 401) {
      throw new ApiError('SoWork rejected the API key.', 'signed_out', 401);
    }
    const data = await json(res);
    if (!res.ok) {
      throw new ApiError(data?.error?.message ?? `HTTP ${res.status}`, data?.error?.code ?? 'http', res.status);
    }
    return data;
  }
}

export interface TokenSource {
  /** `rejected` is the token the server just refused, when there is one. */
  get(rejected?: string): Promise<string>;
}

export class McpTransport implements Transport {
  readonly kind = 'oauth';
  private readonly tokens: TokenSource;
  private id = 0;
  constructor(tokens: TokenSource) {
    this.tokens = tokens;
  }

  async call(op: string, args: Args): Promise<unknown> {
    let token = await this.tokens.get();
    let res = await this.post(token, op, args);
    if (res.status === 401) {
      token = await this.tokens.get(token);
      res = await this.post(token, op, args);
    }
    if (res.status === 401) {
      throw new ApiError('Your session ended. Sign in again.', 'signed_out', 401);
    }
    const data = await json(res);
    if (!res.ok || data?.error) {
      const e = data?.error;
      const message = typeof e === 'object' ? e?.message : data?.error_description;
      throw new ApiError(message ?? `HTTP ${res.status}`, String(e?.code ?? 'http'), res.status);
    }
    const result = data?.result;
    if (result?.isError) {
      const text: string = result.content?.[0]?.text ?? 'The operation failed';
      let envelope: { message?: string; code?: string } = {};
      try {
        envelope = JSON.parse(text);
      } catch {
        envelope = { message: text };
      }
      throw new ApiError(envelope.message ?? text, envelope.code ?? 'tool_error');
    }
    return result?.structuredContent;
  }

  private post(token: string, op: string, args: Args): Promise<Response> {
    return request(`${MCP_URL}/`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++this.id,
        method: 'tools/call',
        params: { name: op, arguments: args },
      }),
    });
  }
}

const KEY_ONLY = 'needs an API key: sign in with one from the account menu';

export class Api {
  readonly transport: Transport;
  constructor(transport: Transport) {
    this.transport = transport;
  }

  private async do<T>(op: string, args: Args = {}): Promise<T> {
    const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    return (await this.transport.call(op, given)) as T;
  }

  me = () => this.do<User>('get_me');
  users = async () => (await this.do<{ users: User[] }>('list_users')).users;

  async channels(updatedSince?: number): Promise<Channel[]> {
    const all: Channel[] = [];
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await this.do<Page<'channels', Channel>>('list_channels', { limit: 100, updatedSince, before });
      all.push(...r.channels);
      before = r.nextCursor;
      if (!before) break;
    }
    return all;
  }

  dms = async (scope: Scope, opts: { unread?: true; userId?: string; limit?: number } = {}) =>
    (await this.do<Page<'conversations', Dm>>('list_dm_conversations', { scope, limit: 50, ...opts })).conversations;

  /** One page of history, oldest first. */
  async messages(channelId: string, dm: boolean, opts: { before?: string; limit?: number } = {}) {
    const r = await this.do<Page<'messages', Message>>(dm ? 'read_direct_messages' : 'read_channel_messages', {
      channelId,
      limit: 50,
      ...opts,
    });
    return { messages: r.messages.sort(byTime), more: r.nextCursor !== undefined };
  }

  /** The whole thread, oldest first. Without a cursor the API gives the newest page. */
  async thread(messageId: string): Promise<{ parent: Message; messages: Message[] }> {
    const all: Message[] = [];
    let before: string | undefined;
    for (let page = 0; ; page++) {
      const r = await this.do<Page<'messages', Message> & { parent: Message }>('read_thread', {
        messageId,
        limit: 100,
        before,
      });
      all.push(...r.messages);
      before = r.nextCursor;
      if (!before || page >= 9) return { parent: r.parent, messages: all.sort(byTime) };
    }
  }

  search = async (query: string, channelId?: string) =>
    (await this.do<Page<'messages', Message>>('search_messages', {
      query,
      channelId,
      limit: 30,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })).messages;

  send = (channelId: string, text: string, parentId?: string) =>
    this.do<Message>('send_channel_message', { channelId, text, parentId });

  sendDm(userIds: string[], text: string): Promise<Message> {
    if (this.transport.kind === 'key') return this.do('send_direct_message', { userIds, text });
    if (userIds.length > 1) throw new ApiError(`A new group DM ${KEY_ONLY}`, 'unsupported');
    return this.do('send_direct_message', { recipientId: userIds[0], text });
  }

  react = (messageId: string, type: string) => this.do('add_reaction', { messageId, type });
  unreact = (messageId: string, type: string) => this.do('remove_reaction', { messageId, type });
  attachmentUrl = async (messageId: string, index: number) =>
    (await this.do<{ url: string }>('get_attachment_download_url', { messageId, index })).url;
  resolveLink = (url: string) =>
    this.do<{ channel: Message['channel']; messageId?: string; parentId?: string }>('resolve_chat_link', { url });

  createChannel = (name: string, type: 'public' | 'private') => this.do<Channel>('create_channel', { name, type });
  updateChannel = (channelId: string, patch: { name?: string; description?: string | null }) =>
    this.do<Channel>('update_channel', { channelId, ...patch });
  deleteChannel = (channelId: string) => this.do('delete_channel', { channelId });
  archive = (channelId: string) => this.do('archive_channel', { channelId });
  unarchive = (channelId: string) => this.do<Channel>('unarchive_channel', { channelId });
  addMembers = (channelId: string, userIds: string[]) => this.do('add_channel_members', { channelId, userIds });
  removeMember = (channelId: string, userId: string) => this.do('remove_channel_member', { channelId, userId });

  async members(channelId: string): Promise<{ user: User; role: string }[]> {
    const all: { user: User; role: string }[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.do<Page<'members', { user: User; role: string }>>('list_channel_members', {
        channelId,
        limit: 100,
        cursor,
      });
      all.push(...r.members);
      cursor = r.nextCursor;
    } while (cursor);
    return all;
  }

  /** Reserve a slot, upload the bytes to it, then send the message. */
  async sendFile(channelId: string, path: string, text: string, parentId?: string): Promise<Message> {
    if (this.transport.kind !== 'key') throw new ApiError(`A file upload ${KEY_ONLY}`, 'unsupported');
    const info = await stat(path);
    if (!info.isFile()) throw new ApiError(`${path} is not a file`, 'invalid_file');
    if (info.size > 100 * 1024 * 1024) throw new ApiError('The limit for a file is 100 MB', 'invalid_file');
    const bytes = await readFile(path);
    const slot = await this.do<{
      attachment: { key: string; name: string; mime: string; size: number };
      upload: { url: string; fields: Record<string, string> };
    }>('create_channel_attachment', { channelId, name: basename(path), size: bytes.length });
    const form = new FormData();
    for (const [k, v] of Object.entries(slot.upload.fields)) form.append(k, v);
    form.append('file', new Blob([bytes], { type: slot.attachment.mime }), slot.attachment.name);
    const res = await fetch(slot.upload.url, { method: 'POST', body: form });
    if (!res.ok) throw new ApiError(`The upload failed (HTTP ${res.status})`, 'upload', res.status);
    return this.do('send_channel_message', {
      channelId,
      text: text || undefined,
      parentId,
      attachments: [slot.attachment],
    });
  }
}

export function byTime(a: Message, b: Message): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
