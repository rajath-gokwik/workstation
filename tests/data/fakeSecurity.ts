// A fake `security` for tests: an in-memory keychain. Understands `security -i` (one command line on stdin, words
// double-quoted with backslash escapes — the rule the real tool follows) plus find/delete in argv.
import { setKeychainExec, type Exec } from '../../server/data/keychain.ts';

/** Splits a `security -i` line into words: "…" quoted, backslash escapes the next char inside quotes. */
export function securityWords(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ') i++;
    if (i >= line.length) break;
    let w = '';
    if (line[i] === '"') {
      i++;
      while (i < line.length && line[i] !== '"') { if (line[i] === '\\') i++; w += line[i++]; }
      i++;
    } else {
      while (i < line.length && line[i] !== ' ') w += line[i++];
    }
    out.push(w);
  }
  return out;
}

export function fakeSecurity() {
  const items = new Map<string, string>();
  const calls: { file: string; args: string[]; stdin: string | null }[] = [];
  const exec: Exec = async (file, args, stdin) => {
    calls.push({ file, args, stdin });
    const words = args[0] === '-i' ? securityWords((stdin ?? '').replace(/\n$/, '')) : args;
    const acct = words[words.indexOf('-a') + 1];
    if (words[0] === 'add-generic-password') { items.set(acct, words[words.indexOf('-w') + 1]); return { code: 0, stdout: '', stderr: '' }; }
    if (words[0] === 'find-generic-password') return items.has(acct) ? { code: 0, stdout: `${items.get(acct)}\n`, stderr: '' } : { code: 44, stdout: '', stderr: 'not found' };
    if (words[0] === 'delete-generic-password') { items.delete(acct); return { code: 0, stdout: '', stderr: '' }; }
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  setKeychainExec(exec);
  return { items, calls };
}
