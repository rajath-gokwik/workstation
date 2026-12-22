import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pageHtml } from '../server/page.ts';

describe('served page', () => {
  it('picks up a rebuilt index.html without a restart, with the token injected', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oncall-dist-'));
    const file = path.join(dir, 'index.html');
    fs.writeFileSync(file, '<html><head><script src="/assets/index-OLD.js"></script></head></html>');
    const html = pageHtml(dir, 'tok');
    expect(html()).toContain('index-OLD.js');
    expect(html()).toContain('window.__ONCALL_TOKEN__="tok"');
    fs.writeFileSync(file, '<html><head><script src="/assets/index-NEW.js"></script></head></html>');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // mtime moves on, as after a build
    expect(html()).toContain('index-NEW.js');
    fs.rmSync(file); // mid-build: keep serving the last good page
    expect(html()).toContain('index-NEW.js');
  });
});
