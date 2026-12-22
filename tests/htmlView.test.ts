import { describe, expect, it } from 'vitest';
import { PAGE_SANDBOX, sandboxedPage } from '../web/src/htmlView.ts';

describe('viewing a local HTML page', () => {
  it('runs its scripts in an opaque origin with no network, links open in a new tab', () => {
    const doc = sandboxedPage('<html><head><script src="https://cdn.example/x.js"></script></head><body>hi</body></html>');
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(doc)?.[1] ?? '';
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<script')); // before anything loads
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/https?:|\*/);
    expect(PAGE_SANDBOX.split(' ')).toEqual(expect.arrayContaining(['allow-scripts', 'allow-popups', 'allow-popups-to-escape-sandbox']));
    expect(PAGE_SANDBOX).not.toContain('allow-same-origin');
    expect(doc).toContain('<body>hi</body>');
  });
});
