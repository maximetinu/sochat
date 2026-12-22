import { join, S, type Line, type Span } from './text.ts';

const INLINE =
  /`([^`\n]+)`|\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|(?<![\w*])[*_]([^*_\n]+)[*_](?!\w)|(https?:\/\/[^\s<>)]+)/g;

/** `<https://…>` to the bare address. */
export const autolinks = (s: string) => s.replace(/<(https?:\/\/[^\s<>]+)>/g, '$1');
const BLOCK = /^\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|```|\||$)/;

/**
 * Markdown joins two lines that have one line break between them. In a chat
 * box a new line is a new line, so mark it as a hard break before sending.
 */
export function hardBreaks(text: string): string {
  const lines = text.split('\n');
  let fence = false;
  return lines
    .map((line, i) => {
      const next = lines[i + 1];
      if (/^\s*```/.test(line)) fence = !fence;
      if (fence || next === undefined || BLOCK.test(next) || /^\s*(#{1,6}\s|```|\||$)/.test(line)) return line;
      return `${line.trimEnd()}\\`;
    })
    .join('\n');
}

/** The same mark, removed again to show or copy a message. */
export const softBreaks = (text: string) => text.replace(/(?<!\\)\\$/gm, '');

export const unescape = (s: string) => s.replace(/\\([\\`*_[\](){}#+\-.!~>|@])/g, '$1');

export function inline(text: string, base = ''): Span[] {
  const out: Span[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) out.push({ text: unescape(text.slice(at, m.index)), style: base });
    at = m.index + m[0].length;
    const [, code, label, target, bold, strike, italic, url] = m;
    if (code !== undefined) out.push({ text: code, style: join(base, S.code) });
    else if (label !== undefined && target !== undefined) {
      out.push(...link(unescape(label), target, base));
    } else if (bold !== undefined) out.push(...inline(bold, join(base, '1')));
    else if (strike !== undefined) out.push(...inline(strike, join(base, '9')));
    else if (italic !== undefined) out.push(...inline(italic, join(base, '3')));
    else if (url !== undefined) out.push({ text: url, style: join(base, S.link), hit: { kind: 'url', url } });
  }
  if (at < text.length) out.push({ text: unescape(text.slice(at)), style: base });
  return out;
}

function link(label: string, target: string, base: string): Span[] {
  if (/^(user|team|channel|broadcast):/.test(target)) {
    return [{ text: label, style: join(base, S.accentBold) }];
  }
  const hit = /^https?:/.test(target) ? ({ kind: 'url', url: target } as const) : undefined;
  // Show the real target when the label hides it.
  const spans: Span[] = [{ text: label, style: join(base, S.link), hit }];
  if (label !== target && `https://${label}` !== target) {
    spans.push({ text: ` (${target})`, style: join(base, S.dim) });
  }
  return spans;
}

/** Message Markdown to styled lines, not wrapped yet. */
export function markdown(text: string): Line[] {
  const lines: Line[] = [];
  let fence = false;
  for (const raw of text.split('\n')) {
    if (/^\s*```/.test(raw)) {
      fence = !fence;
      continue;
    }
    if (fence) {
      lines.push([{ text: '│ ', style: S.dim }, { text: raw, style: S.code }]);
      continue;
    }
    const row = softBreaks(autolinks(raw));
    const heading = /^#{1,6}\s+(.*)$/.exec(row);
    const quote = /^>\s?(.*)$/.exec(row);
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(row);
    if (heading) lines.push(inline(heading[1] ?? '', '1'));
    else if (quote) lines.push([{ text: '▎ ', style: S.dim }, ...inline(quote[1] ?? '', S.dim)]);
    else if (bullet) lines.push([{ text: `${bullet[1]}• `, style: '' }, ...inline(bullet[2] ?? '')]);
    else lines.push(inline(row));
  }
  return lines;
}

/** The web links in a message, in order and without repeats. */
export function links(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>)\]]+/g) ?? [];
  return [...new Set(found)];
}
