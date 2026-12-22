import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The skill's read-only fetch helper lives outside this repo; only its pure guards are tested (no network).
const require = createRequire(import.meta.url);
// The checkout team plugin's copy, linked into ~/.claude/skills by Setup; skipped on a Mac without it.
const FETCH = path.join(os.homedir(), '.claude', 'skills', 'checkout-oncall', 'tools', 'fetch.js');
const f = (fs.existsSync(FETCH) ? require(FETCH) : null) as {
  checkUrl(u: string): URL;
  isBlockedIp(ip: string): boolean;
  resolveChecked(host: string, lookup: (h: string, o: object) => Promise<{ address: string; family: number }[]>): Promise<unknown>;
  parseArgs(a: string[]): { url: string; grep: string | null; maxBytes: number };
};

describe.skipIf(!f)('fetch.js URL guard', () => {
  it('allows public https URLs', () => {
    expect(f.checkUrl('https://cdn.shopify.com/s/files/app.js?v=1').hostname).toBe('cdn.shopify.com');
    expect(f.checkUrl('https://93.184.216.34/').hostname).toBe('93.184.216.34');
  });

  it('refuses non-https schemes and credentials', () => {
    for (const u of ['http://example.com', 'file:///etc/passwd', 'ftp://example.com', 'javascript:alert(1)']) expect(() => f.checkUrl(u)).toThrow(/https|valid/);
    expect(() => f.checkUrl('https://user:pw@example.com/')).toThrow(/credentials/);
  });

  it('refuses local hosts and private/loopback/link-local literals', () => {
    for (const u of [
      'https://localhost/', 'https://foo.localhost/', 'https://127.0.0.1/', 'https://127.8.9.10:8443/', 'https://10.1.2.3/',
      'https://172.16.0.1/', 'https://172.31.255.255/', 'https://192.168.1.1/', 'https://169.254.169.254/latest/meta-data',
      'https://0.0.0.0/', 'https://[::1]/', 'https://[::]/', 'https://[fc00::1]/', 'https://[fd12:3456::1]/', 'https://[fe80::1]/',
      'https://[::ffff:127.0.0.1]/', 'https://[::ffff:10.0.0.1]/',
    ]) expect(() => f.checkUrl(u), u).toThrow(/refused/);
  });

  it('classifies IPs at range edges', () => {
    expect(f.isBlockedIp('172.15.255.255')).toBe(false);
    expect(f.isBlockedIp('172.32.0.1')).toBe(false);
    expect(f.isBlockedIp('172.16.0.0')).toBe(true);
    expect(f.isBlockedIp('11.0.0.1')).toBe(false);
    expect(f.isBlockedIp('2606:4700::6810:84e5')).toBe(false);
    expect(f.isBlockedIp('not-an-ip')).toBe(true);
  });

  it('checks every resolved address, not just the first', async () => {
    const lookup = (answers: string[]) => async () => answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    await expect(f.resolveChecked('example.com', lookup(['93.184.216.34']))).resolves.toHaveLength(1);
    await expect(f.resolveChecked('evil.example', lookup(['93.184.216.34', '10.0.0.5']))).rejects.toThrow(/private or local/);
    await expect(f.resolveChecked('evil6.example', lookup(['::1']))).rejects.toThrow(/private or local/);
    await expect(f.resolveChecked('none.example', lookup([]))).rejects.toThrow(/did not resolve/);
  });

  it('accepts only --grep and --max-bytes; no headers, methods or bodies', () => {
    expect(f.parseArgs(['https://x.com', '--grep', 'gokwik'])).toMatchObject({ url: 'https://x.com', grep: 'gokwik', maxBytes: 5 * 1024 * 1024 });
    for (const bad of [['https://x.com', '-H', 'Cookie: a'], ['https://x.com', '--header', 'x'], ['https://x.com', '--data', 'x'], ['https://x.com', '-X', 'POST']]) {
      expect(() => f.parseArgs(bad)).toThrow();
    }
    expect(() => f.parseArgs(['https://x.com', '--max-bytes', '999999999'])).toThrow(/max-bytes/);
    expect(() => f.parseArgs([])).toThrow(/usage/);
  });
});
