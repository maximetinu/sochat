export const COMMANDS: { name: string; args: string; help: string }[] = [
  { name: 'search', args: '<words>', help: 'Search messages. Accepts from:@name, in:#channel, before:, after:' },
  { name: 'dm', args: '<name>[, <name>]', help: 'Open a direct message, or a group with several names' },
  { name: 'open', args: '<link>', help: 'Open a SoWork chat link' },
  { name: 'attach', args: '<path> [text]', help: 'Send a file, with an optional text' },
  { name: 'members', args: '', help: 'List the members of this channel' },
  { name: 'invite', args: '<name>[, <name>]', help: 'Add people to this channel' },
  { name: 'remove', args: '<name>', help: 'Remove a person from this channel' },
  { name: 'create', args: '<name> [private]', help: 'Create a channel (public by default)' },
  { name: 'rename', args: '<name>', help: 'Rename this channel' },
  { name: 'describe', args: '[text]', help: 'Set or clear the description of this channel' },
  { name: 'archive', args: '', help: 'Archive this channel' },
  { name: 'unarchive', args: '[link]', help: 'Bring back this channel, or the one in the link' },
  { name: 'delete', args: '', help: 'Delete this channel for everyone' },
  { name: 'refresh', args: '', help: 'Load everything again' },
  { name: 'help', args: '', help: 'Show keys and commands' },
  { name: 'quit', args: '', help: 'Exit' },
];

export const KEYS: [string, string][] = [
  ['↑ ↓', 'Move'],
  ['Enter or →', 'Go in: open, choose, show the actions'],
  ['Esc or ←', 'Go back: thread, conversation, list, menu'],
  ['Tab, Shift+Tab', 'Next or previous area: list, messages, box'],
  ['Mouse', 'Click to choose, wheel to scroll. Click a selected message for its actions'],
  ['Shift + drag', 'Select text with the mouse (Option + drag in some terminals)'],
  ['Alt+Enter, Ctrl+J', 'New line in the message'],
  ['@  #  /', 'Complete a person, a channel or a command'],
  ['Ctrl+K', 'Go to a channel or a person'],
  ['Ctrl+N, Ctrl+P', 'Next or previous conversation'],
  ['Ctrl+U', 'Next unread conversation'],
  ['Ctrl+B', 'Show or hide the list'],
  ['PgUp, PgDn', 'Scroll one page'],
  ['t  r  o  y  w', 'Selected message: thread, react, open, copy, open in SoWork'],
  ['Ctrl+C', 'Clear the box, or quit when it is empty'],
];

/** Split "a, b" into clean names, without a leading @. */
export function names(text: string): string[] {
  return text
    .split(',')
    .map((n) => n.trim().replace(/^@/, ''))
    .filter(Boolean);
}

/** Split a path from the text after it. Quotes and "\ " keep spaces in the path. */
export function splitPath(text: string): [path: string, rest: string] {
  const quoted = /^(["'])(.*?)\1\s*([\s\S]*)$/.exec(text);
  if (quoted) return [quoted[2] ?? '', quoted[3] ?? ''];
  const plain = /^((?:\\.|[^\s\\])+)\s*([\s\S]*)$/.exec(text);
  return [(plain?.[1] ?? '').replace(/\\(.)/g, '$1'), plain?.[2] ?? ''];
}

/** Names in order of quality: exact, prefix, start of a word, anywhere. */
export function rank<T>(items: T[], query: string, label: (item: T) => string): T[] {
  const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const q = fold(query.trim());
  if (!q) return items;
  const score = (text: string) => {
    const t = fold(text);
    if (t === q) return 0;
    if (t.startsWith(q)) return 1;
    if (t.split(/[\s\-_.,(]+/).some((w) => w.startsWith(q))) return 2;
    return q.split(/\s+/).every((w) => t.includes(w)) ? 3 : 9;
  };
  return items
    .map((item, i) => ({ item, i, s: score(label(item)) }))
    .filter((x) => x.s < 9)
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((x) => x.item);
}

/** Replace the accepted "@Name" and "#channel" texts with real mention links. */
export function withMentions(text: string, mentions: Map<string, string>): string {
  const labels = [...mentions.keys()].filter((l) => text.includes(l)).sort((a, b) => b.length - a.length);
  if (labels.length === 0) return text;
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_[])(?:${labels.map(escape).join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
  return text.replace(pattern, (label) => `[${label.replace(/([[\]\\])/g, '\\$1')}](${mentions.get(label)})`);
}
