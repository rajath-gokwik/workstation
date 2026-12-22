import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSpawner } from '../server/claude.ts';
import { listReports, renderPdfs, reportPath, reportsDir, setPdfRenderer } from '../server/reports.ts';
import { GOOD_RESULT, tmpCtx } from './helpers.ts';

afterEach(() => { setSpawner(null); setPdfRenderer(null); });

function askable() {
  const ctx = tmpCtx();
  const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-4', title: 'One8 refunds' })!;
  ctx.store.transition(id, 'investigating');
  ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(GOOD_RESULT), inv_version: 1, draft_text: 'x' });
  return { ctx, id, dir: reportsDir(ctx.dataDir, id) };
}
describe('report files', () => {
  it('serves only plain regular files in the folder', async () => {
    const { dir } = askable();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.csv'), 'x');
    fs.symlinkSync('/etc/hosts', path.join(dir, 'link.csv'));
    expect(reportPath(dir, 'a.csv')).toBe(path.join(dir, 'a.csv'));
    for (const bad of ['../a.csv', 'link.csv', '.hidden', 'sub/a.csv', '..', 'missing.csv']) expect(reportPath(dir, bad)).toBeNull();
    expect(listReports(dir).map((f) => f.name)).toEqual(['a.csv']);
    // up-to-date PDFs aren't re-rendered
    let n = 0;
    setPdfRenderer(async (_h, pdf) => { n++; fs.writeFileSync(pdf, '%PDF'); });
    fs.writeFileSync(path.join(dir, 'r.html'), '<p>x</p>');
    await renderPdfs(dir);
    await renderPdfs(dir);
    expect(n).toBe(1);
  });
});

import { lockedHtml, PRINT_CSP } from '../server/reports.ts';

describe('PDF rendering page lock', () => {
  it('puts the no-scripts/no-network CSP first in the page', () => {
    expect(lockedHtml('<html><head><title>x</title></head><body><script>alert(1)</script></body></html>')).toMatch(/^<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'/);
    expect(lockedHtml('<h1>no head</h1>').startsWith(PRINT_CSP)).toBe(true);
    expect(PRINT_CSP).not.toMatch(/script-src/); // scripts fall back to default-src 'none'
  });
});
