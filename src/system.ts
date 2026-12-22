import { spawn } from 'node:child_process';
import type { Terminal } from './terminal.ts';

export function copyText(text: string, term: Terminal): void {
  if (process.platform !== 'darwin') return term.copy(text);
  const child = spawn('pbcopy', { stdio: ['pipe', 'ignore', 'ignore'] });
  child.on('error', () => term.copy(text));
  child.stdin.end(text);
}
