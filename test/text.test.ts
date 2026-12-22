import assert from 'node:assert/strict';
import { test } from 'node:test';
import { names, rank, splitPath, withMentions } from '../src/commands.ts';
import { Editor } from '../src/editor.ts';
import { hardBreaks, links, markdown, softBreaks } from '../src/markdown.ts';
import { fill, lineWidth, print, sanitize, slice, truncate, width, wrap } from '../src/text.ts';

const text = (line: { text: string }[]) => line.map((s) => s.text).join('');

test('text from other people cannot drive the terminal', () => {
  assert.equal(sanitize('a\x1b]52;c;xx\x07b\x9b31mc\u202ed\r\ne'), 'a]52;c;xxb31mcd\ne');
});

test('width counts columns, not characters', () => {
  assert.equal(width('héllo'), 5);
  assert.equal(width('e\u0301'), 1);
  assert.equal(width('日本'), 4);
  assert.equal(width('👨‍👩‍👧👍🏽🇪🇸❤️'), 8);
  assert.equal(truncate('日本語', 4), '日…');
});

test('wrap keeps every word and never passes the limit', () => {
  const rows = wrap([{ text: 'one two ', style: '' }, { text: 'three averyveryverylongword 日本語', style: '1' }], 9);
  assert.ok(rows.every((r) => lineWidth(r) <= 9));
  assert.equal(rows.map(text).join('').replace(/\s/g, ''), 'onetwothreeaveryveryverylongword日本語');
});

test('rows have an exact width, also when a cut goes through a wide character', () => {
  assert.equal(print(fill([{ text: 'ab', style: '' }], 4)), 'ab  ');
  assert.equal(print(fill([{ text: 'a', style: '1' }], 2, '7')), '\x1b[7;1ma\x1b[0m\x1b[7m \x1b[0m');
  assert.equal(lineWidth(fill([{ text: 'abcdef', style: '1' }], 4)), 4);
  const wide = [{ text: 'a日b', style: '' }];
  assert.equal(text(slice(wide, 0, 2)), 'a ');
  assert.equal(text(slice(wide, 2, 4)), ' b');
});

test('markdown shows labels, and the real target of a masked link', () => {
  assert.equal(text(markdown('**hi** [@Alice \\[S\\]](user:u1)')[0] ?? []), 'hi @Alice [S]');
  assert.equal(text(markdown('[bank](https://evil.example)')[0] ?? []), 'bank (https://evil.example)');
  assert.equal(text(markdown('see <https://a.example/x>')[0] ?? []), 'see https://a.example/x');
  assert.equal(text(markdown('snake_case_name 2*3*4')[0] ?? []), 'snake_case_name 2*3*4');
  assert.deepEqual(links('[a](https://a.example/x) <https://a.example/x> https://b.example'), [
    'https://a.example/x',
    'https://b.example',
  ]);
});

test('a new line in the box stays a new line, and blocks stay as they are', () => {
  assert.equal(hardBreaks('a\nb\n\nc\n- 1\n- 2\n```\nx\ny\n```\nz'), 'a\\\nb\n\nc\n- 1\n- 2\n```\nx\ny\n```\nz');
  assert.equal(softBreaks(hardBreaks('a\nb')), 'a\nb');
  assert.deepEqual(markdown('a\\\nb').map(text), ['a', 'b']);
});

test('only accepted names become mentions', () => {
  const m = new Map([['@Alice', 'user:1'], ['@Alice Kay', 'user:2'], ['#dev', 'channel:c']]);
  assert.equal(withMentions('@Alice Kay and @Alice, #dev #devs @Bob x@Alice', m), '[@Alice Kay](user:2) and [@Alice](user:1), [#dev](channel:c) #devs @Bob x@Alice');
  assert.equal(withMentions('@A [x]', new Map([['@A [x]', 'user:3']])), '[@A \\[x\\]](user:3)');
});

test('command arguments', () => {
  assert.deepEqual(names('@Alice, Bob ,'), ['Alice', 'Bob']);
  assert.deepEqual(splitPath('"/a b/c.png" look here'), ['/a b/c.png', 'look here']);
  assert.deepEqual(splitPath('/a\\ b/c.png look'), ['/a b/c.png', 'look']);
  assert.deepEqual(rank(['Natalia', 'Ali', 'Joe Alinsky', 'Bob'], 'ali', (s) => s), ['Ali', 'Joe Alinsky', 'Natalia']);
});

test('editor: cursor, lines and words', () => {
  const e = new Editor();
  e.insert('hello 👍🏽');
  e.key('left', false, false);
  e.insert('big ');
  assert.equal(e.text, 'hello big 👍🏽');
  e.key('w', true, false);
  assert.equal(e.text, 'hello 👍🏽');
  e.set('abc\nde');
  assert.deepEqual(e.layout(10), { rows: ['abc', 'de'], row: 1, col: 2 });
  assert.equal(e.vertical(-1), true);
  e.insert('X');
  assert.equal(e.text, 'abXc\nde');
  assert.equal(e.vertical(-1), false);
  e.place(10, 1, 1);
  e.insert('-');
  assert.equal(e.text, 'abXc\nd-e');
  e.set('abcd');
  assert.deepEqual(e.layout(4), { rows: ['abcd', ''], row: 1, col: 0 });
});
