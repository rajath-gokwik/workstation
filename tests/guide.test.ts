import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GUIDE_DIR, loadGuide, parseGuideMarkdown, validateFlows } from '../server/guide/content.ts';
import { stateGraph } from '../server/guide/generators.ts';
import { viewablePath } from '../server/guide/routes.ts';
import { ROOT } from '../server/paths.ts';
import { STATES, TRANSITIONS } from '../server/states.ts';
import { layered } from '../web/src/guide/layout.ts';
import { explainHref } from '../web/src/guide/explain.ts';

const guide = loadGuide();
// Every workstream is merged: no planned paths left.
const PLANNED: string[] = [];

describe('guide content', () => {
  it('has every flow the product spec lists, all valid', () => {
    expect(guide.flows.map((f) => f.id)).toEqual(['watcher-tick', 'investigate', 'approve-post', 'wrap-up', 'dev-task']);
    expect(validateFlows(guide)).toEqual([]);
  });

  it('links only to files that exist (or are planned by another workstream)', () => {
    const files = new Set([...guide.flows.flatMap((f) => f.steps.flatMap((s) => s.files ?? [])), ...guide.map.nodes.flatMap((n) => n.files)]);
    const missing = [...files].filter((f) => !fs.existsSync(path.join(ROOT, f)) && !PLANNED.some((p) => f.startsWith(p)));
    expect(missing).toEqual([]);
  });

  it('describes every state in server/states.ts', () => {
    expect(Object.keys(guide.states).sort()).toEqual([...STATES].sort());
  });
  it('has an entry in every section and unique item ids', () => {
    for (const s of ['overview', 'troubleshooting']) {
      const ids = guide.docs.filter((x) => x.section === s).flatMap((x) => x.items.map((i) => i.id));
      expect(ids.length, s).toBeGreaterThan(0);
      expect(new Set(ids).size, s).toBe(ids.length);
    }
  });

  it('parses front-matter, items, ids and meta lines', () => {
    const d = parseGuideMarkdown('x.md', '---\nsection: howtos\ntitle: How\n---\nIntro.\n\n## Do a thing {#thing}\nkeys: a.b, c.d\nproof: tests/x.test.ts › it works, really\nBody **md**.\n\n## Plain Title\nText');
    expect(d).toMatchObject({ section: 'howtos', title: 'How', intro: 'Intro.' });
    expect(d.items[0]).toEqual({ id: 'thing', title: 'Do a thing', body: 'Body **md**.', meta: { keys: ['a.b', 'c.d'], proof: ['tests/x.test.ts › it works, really'] } });
    expect(d.items[1]).toMatchObject({ id: 'plain-title', body: 'Text', meta: {} });
  });

  it('reads the guide folder from disk', () => {
    expect(fs.existsSync(path.join(GUIDE_DIR, 'flows', 'order.json'))).toBe(true);
  });
});

describe('generated guide parts', () => {
  it('states come straight from TRANSITIONS', () => {
    const g = stateGraph();
    expect(g.states).toEqual([...STATES]);
    expect(g.transitions.length).toBe(Object.values(TRANSITIONS).flat().length);
    expect(g.transitions).toContainEqual({ from: 'approved', to: 'needs_reconciliation' });
  });

  it('lays the state machine out in forward ranks', () => {
    const g = stateGraph();
    const l = layered(g.states, g.transitions);
    const rank = Object.fromEntries(l.nodes.map((n) => [n.id, n.rank]));
    expect(rank.new).toBe(0);
    expect(rank.investigating).toBe(1);
    expect(rank.done).toBe(Math.max(...Object.values(rank)));
    for (const e of l.edges.filter((x) => !x.back)) expect(rank[e.to]).toBeGreaterThan(rank[e.from]);
    expect(l.edges.find((e) => e.from === 'done' && e.to === 'investigating')!.back).toBe(true);
  });

  it('the source viewer refuses symlinks, including ones pointing outside the repo', () => {
    const outside = path.join(os.tmpdir(), `oc-guide-secret-${process.pid}.md`);
    fs.writeFileSync(outside, 'secret');
    const link = path.join(ROOT, 'tests', `zz-link-${process.pid}.md`);
    const dirLink = path.join(ROOT, 'tests', `zz-dir-${process.pid}`);
    try {
      fs.symlinkSync(outside, link);
      fs.symlinkSync(os.tmpdir(), dirLink);
      expect(viewablePath(`tests/${path.basename(link)}`)).toBeNull();
      expect(viewablePath(`tests/${path.basename(dirLink)}/${path.basename(outside)}`)).toBeNull();
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(dirLink, { force: true });
      fs.rmSync(outside, { force: true });
    }
  });

  it('the source viewer shows code and docs, never data or secrets', () => {
    expect(viewablePath('server/claude.ts')).toBe(fs.realpathSync(path.join(ROOT, 'server/claude.ts')));
    expect(viewablePath('README.md')).toBeTruthy();
    for (const bad of ['data/token', 'data/console.db', '../etc/passwd', '/etc/passwd', 'node_modules/x/index.js', '.env', 'server/../data/token', 'package-lock.json', 'data/ca.pem']) expect(viewablePath(bad), bad).toBeNull();
  });
});

describe('Explain this page', () => {
  it('every overview anchor it opens exists; the Maintainer page explains the queue and its walkthrough (#93)', () => {
    const md = fs.readFileSync(path.join(GUIDE_DIR, 'overview.md'), 'utf8');
    for (const v of ['home', 'data', 'notes', 'machine', 'dev']) {
      const h = explainHref(v)!;
      const m = h.match(/^#\/guide\/overview\/(.+)$/);
      if (m) expect(md, `${v} → ${h}`).toContain(`{#${m[1]}}`);
    }
    expect(explainHref('dev')).toBe('#/guide/overview/maintainer');
    expect(md).toMatch(/\*\*Refresh with handoff\*\*/);
    expect(md).toMatch(/\*\*Run maintenance\*\*/);
  });
});
