// Source passwords/tokens live only in the macOS Keychain (generic passwords, service "oncall-console").
// `security` is always run with execFile and an argv array — never a shell string — and a secret is NEVER in argv:
// writes use `security -i` (interactive mode), with the command line `add-generic-password … -w "<secret>"` written to
// its stdin (double-quoted, backslash-escaped; any length). Every write is read back and compared. Secrets with
// control characters are refused (find-generic-password would print them as hex).
import { execFile as nodeExecFile } from 'node:child_process';

export const KEYCHAIN_SERVICE = 'oncall-console';
const SECURITY = '/usr/bin/security';

export interface ExecResult { code: number; stdout: string; stderr: string }
export type Exec = (file: string, args: string[], stdin: string | null) => Promise<ExecResult>;

const defaultExec: Exec = (file, args, stdin) => new Promise((resolve) => {
  const child = nodeExecFile(file, args, { timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, stdout: String(stdout), stderr: String(stderr) });
  });
  child.stdin?.on('error', () => { /* exited early */ });
  child.stdin?.end(stdin ?? '');
});

let exec: Exec = defaultExec;
/** Tests replace `security`; nothing in tests may touch the real Keychain. */
export function setKeychainExec(e: Exec | null): void { exec = e ?? defaultExec; }

export class KeychainError extends Error {}

const ACCOUNT = /^(source:[0-9a-f-]{36}|key:[a-z0-9-]{1,40})$/; // data source passwords, keys saved on Atlas
function checkAccount(account: string): void {
  if (!ACCOUNT.test(account)) throw new KeychainError('bad keychain account');
}

export function validSecret(secret: string): string | null {
  if (!secret) return 'The password is empty.';
  if (/[\r\n]/.test(secret)) return 'The password cannot contain line breaks.';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(secret)) return 'The password cannot contain control characters.';
  if (secret.length > 4096) return 'The password is too long.';
  return null;
}

/** One double-quoted word for `security -i`: backslash escapes the next character inside quotes. */
export function securityQuote(s: string): string {
  return `"${s.replace(/[\\"]/g, '\\$&')}"`;
}

/** The interactive-mode command line that stores a secret (goes to stdin, never argv). */
export function securityCommand(account: string, secret: string): string {
  return ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-l', securityQuote(account.startsWith('key:') ? 'Workstation key' : 'Workstation data source'), '-w', securityQuote(secret)].join(' ');
}

export async function getSecret(account: string): Promise<string | null> {
  checkAccount(account);
  const r = await exec(SECURITY, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], null);
  if (r.code !== 0) return null; // not found (44) or locked
  return r.stdout.replace(/\n$/, '');
}

export async function setSecret(account: string, secret: string): Promise<void> {
  checkAccount(account);
  const bad = validSecret(secret);
  if (bad) throw new KeychainError(bad);
  const r = await exec(SECURITY, ['-i'], `${securityCommand(account, secret)}\n`);
  if (r.code !== 0 || /error|failed|could not/i.test(r.stderr)) {
    throw new KeychainError(`Keychain refused to save the password (security exit ${r.code})${r.stderr ? `: ${scrub(scrub(r.stderr, securityQuote(secret).slice(1, -1)), secret).trim().slice(0, 200)}` : ''}.`);
  }
  const back = await getSecret(account);
  if (back !== secret) throw new KeychainError('The password did not read back from the Keychain correctly.');
}

/** Whether the Keychain holds a generic password for `service` (any account). Reads attributes only, never the value. */
export async function hasService(service: string): Promise<boolean> {
  return (await exec(SECURITY, ['find-generic-password', '-s', service], null)).code === 0;
}

export async function deleteSecret(account: string): Promise<void> {
  checkAccount(account);
  await exec(SECURITY, ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], null);
}

/** Removes a secret from any text before it is shown, stored or logged. */
export function scrub(text: string, secret: string | null | undefined): string {
  if (!secret || secret.length < 3) return text;
  return text.split(secret).join('••••');
}
