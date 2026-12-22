import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Atlas, rulesOf, setAtlasGit, type AtlasDeps } from '../server/atlas.ts';
import { secretRun } from '../server/atlasRoutes.ts';
import { Brain } from '../server/brain.ts';

let root: string;
const line = (o: object) => JSON.stringify(o);

function make(extra: Partial<AtlasDeps> = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  const brain = new Brain(db);
  const atlas = new Atlas({
    db, log: () => {}, dataDir: path.join(root, 'data'), claudeDir: path.join(root, '.claude'), projectsRoot: () => path.join(root, '.claude', 'projects'),
    writeRoots: () => [path.join(root, 'team')], notes: () => [{ name: 'n1', title: 'Ellora read checklist', updated_at: '2026-12-01T00:00:00Z' }],
    sources: () => [{ ref: 'core', name: 'core DB (PROD)', type: 'postgres', env: 'prod', has_secret: true }],
    keySources: () => [{ name: 'core DB (PROD)', purpose: 'postgres prod password', account: 'source:x' }],
    keyServices: ['gh:github.com', 'kwikscout'], keychainHas: async (s) => s === 'gh:github.com',
    workflowDirs: () => [], crew: () => [], brain,
    sessionsById: () => new Map([['a', { id: 9, name: 'CHECKOUT-1', note: null, sub: 'Ellora parity for cart reads' }]]), ...extra,
  });
  return { db, brain, atlas };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-'));
  const c = path.join(root, '.claude');
  fs.mkdirSync(path.join(c, 'skills', 'checkout-dev'), { recursive: true });
  fs.writeFileSync(path.join(c, 'CLAUDE.md'), '# Me\n## Showing\n- **Visual first.** Build a page.\n- Short answers; lead with the answer.\nnot a rule\n');
  fs.writeFileSync(path.join(c, 'skills', 'checkout-dev', 'SKILL.md'), '---\nname: checkout-dev\ndescription: Dev workflow for CHECKOUT tasks\n---\nbody');
  const mem = path.join(c, 'projects', '-repo', 'memory');
  fs.mkdirSync(mem, { recursive: true });
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- index');
  fs.writeFileSync(path.join(mem, 'project_ellora_rollout.md'), '---\nname: Ellora rollout 12 Nov\ndescription: reads at 37.6%\nmetadata:\n  type: project\n---\nbody');
  fs.writeFileSync(path.join(mem, 'feedback_short.md'), '---\nname: Keep it short\ndescription: he says shorter\nmetadata:\n  type: feedback\n---\nx');
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(c, 'projects', '-repo', 'a.jsonl'), [line({ type: 'user', timestamp: now, cwd: '/w/repo', message: { content: 'check the ellora read parity' } }), line({ type: 'user', timestamp: now, message: { content: 'and the ellora writes' } })].join('\n'));
  fs.writeFileSync(path.join(c, 'projects', '-repo', 'b.jsonl'), line({ type: 'user', timestamp: now, message: { content: 'a BXGY discount bug' } }) + '\n' + line({ type: 'user', timestamp: now, message: { content: 'BXGY again' } }));
  fs.mkdirSync(path.join(root, 'team', 'skills', 'checkout-oncall'), { recursive: true });
  fs.writeFileSync(path.join(root, 'team', 'skills', 'checkout-oncall', 'SKILL.md'), '---\nname: checkout-oncall\ndescription: Oncall triage\n---\n## Triage\n## Closing\n');
  fs.writeFileSync(path.join(root, 'team', 'skills', 'checkout-oncall', 'alerts.md'), '# Alerts\n## PDP redirection\n');
  fs.symlinkSync(path.join(root, 'team', 'skills', 'checkout-oncall'), path.join(c, 'skills', 'checkout-oncall'));
  fs.symlinkSync('checkout-dev', path.join(c, 'skills', 'dev-alias')); // an alias lists once
  setAtlasGit(async () => { throw new Error('not a repo'); });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('Atlas index', () => {
  it('topics hold their facts and sessions; General facts and skills by owner; data, tools and keys as a reference', async () => {
    const { atlas, brain } = make();
    brain.write('session:1', { text: 'Ellora cart search reads by request_id', source: 'EL-13947', topic: 'ellora' });
    brain.write('session:1', { text: 'UAT deploys from releases/stable', source: 'dev-env.md', topic: 'general' });
    brain.write('session:1', { text: 'HUFT wallet applies as a gift card', source: 'core-db', topic: 'huft-wallet' }); // a made-up topic: shown as General until the Scribe settles it
    await atlas.index();
    await atlas.settle();
    const d = atlas.data();
    expect(d.general.map((f) => f.text)).toEqual(['HUFT wallet applies as a gift card', 'UAT deploys from releases/stable']);
    expect(d.skills.map((g) => [g.id, g.skills.map((s) => s.name)])).toEqual([['always', ['Personal']], ['yours', ['checkout-dev']], ['team', ['checkout-oncall']]]);
    expect(d.skills[0].skills[0].files[0].sections).toEqual(['Showing']);
    expect(d.skills[2].skills[0].files).toEqual([{ file: 'SKILL.md', sections: ['Triage', 'Closing'] }, { file: 'alerts.md', sections: ['PDP redirection'] }]);
    expect(d.ref.map((i) => [i.area, i.title])).toEqual(expect.arrayContaining([['data', 'core DB (PROD)'], ['keys', 'gh:github.com'], ['tools', 'workstation']]));
    expect(d.ref.some((i) => i.title === 'kwikscout')).toBe(false); // absent from the Keychain
    const ellora = d.topics.find((t) => t.id === 'ellora')!;
    expect(ellora.facts.map((f) => f.text)).toEqual(['Ellora cart search reads by request_id']);
    expect(ellora.sessions).toMatchObject([{ sid: 'a', title: 'CHECKOUT-1', sub: 'Ellora parity for cart reads', terminal: 9, cwd: '/w/repo' }]);
    expect(d.topics.find((t) => t.id === 'discounts')!.sessions).toMatchObject([{ sid: 'b', title: 'a BXGY discount bug', sub: null, terminal: null }]);
    const b = atlas.briefingFor('Ellora reads 150 → 165')!;
    expect(b).toMatch(/General:\n- HUFT wallet applies as a gift card \(core-db\)\n- UAT deploys from releases\/stable \(dev-env.md\)/);
    expect(b).toMatch(/Ellora order service:\n- Ellora cart search reads by request_id \(EL-13947\)/);
    expect(b).toMatch(/Earlier sessions on it.*\n- \d{4}-\d\d-\d\d "CHECKOUT-1 · Ellora parity for cart reads": .*a\.jsonl · folder \/w\/repo/);
    expect(atlas.briefingFor('unrelated')).not.toMatch(/Ellora/); // General only
    expect(make().atlas.briefingFor('unrelated')).toBeNull(); // nothing to say
    expect(atlas.find('ellora').length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(atlas.item('mem:' + path.join(root, '.claude/projects/-repo/memory/project_ellora_rollout.md')))).toContain('body');
  });

  it('the Scribe adds a topic, retires a fact and says what a session was about; Undo takes each back', async () => {
    const { atlas, brain } = make();
    const f = brain.write('sleep', { text: 'Ellora reads are at 37.6%', source: 'x', topic: 'ellora' }).id;
    await atlas.index(); await atlas.settle();
    atlas.saveTopic('sleep', { id: 'bxgy', name: 'BXGY offers', sh: 'BXGY', sum: 'Buy X get Y', rx: 'bxgy' }, 'two sessions today');
    expect(atlas.topics().find((t) => t.id === 'bxgy')!.sessions.map((x) => x.sid)).toEqual(['b']);
    expect(() => atlas.saveTopic('sleep', { id: 'bad', name: 'Bad', sh: 'B', sum: '', rx: '(' }, '')).toThrow(/valid pattern/);
    atlas.retireFact('sleep', f, 'now at 100%');
    expect(brain.count()).toBe(0);
    atlas.tagSession(path.join(root, '.claude/projects/-repo/a.jsonl'), ['discounts']);
    expect(atlas.topics().find((t) => t.id === 'ellora')!.sessions).toEqual([]);
    expect(atlas.topics().find((t) => t.id === 'discounts')!.sessions.map((x) => x.sid).sort()).toEqual(['a', 'b']);
    const log = atlas.decisions().filter((x) => x.status === 'auto');
    expect(log.map((x) => [x.kind, x.title])).toEqual([['fact', 'Retired fact: Ellora reads are at 37.6%'], ['topic', 'New topic: BXGY offers']]);
    for (const x of log) await atlas.undo(x.id);
    expect(brain.count()).toBe(1);
    expect(atlas.topicList().some((t) => t.id === 'bxgy')).toBe(false);
  });

  it('rules are top-level bullets, bold lead or first clause as the title', () => {
    expect(rulesOf('- **Short.** Lead with it.\n  - nested\n- Plans count too: a visual page.')).toEqual([
      { title: 'Short', sum: 'Lead with it.' }, { title: 'Plans count too', sum: 'Plans count too: a visual page.' }]);
  });
});

describe('Atlas decisions', () => {
  it('file changes: the crew\'s apply at once (rules too); a session\'s change to a CLAUDE.md or skill waits; nothing outside the knowledge folders', async () => {
    const { atlas } = make();
    await atlas.index();
    const mem = path.join(root, '.claude/projects/-repo/memory');
    const a = path.join(mem, 'project_ellora_rollout.md');
    const merged = path.join(mem, 'project_ellora_timeline.md');
    const p = await atlas.propose('sleep', { title: 'Combine rollout notes', writes: [{ path: merged, text: 'one timeline' }], removes: [a] });
    expect(p.status).toBe('auto');
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.readFileSync(merged, 'utf8')).toBe('one timeline\n');
    await atlas.undo(String(p.id));
    expect(fs.existsSync(merged)).toBe(false);
    expect(fs.readFileSync(a, 'utf8')).toMatch(/37.6%/);
    expect((await atlas.propose('sleep', { title: 'Writing skill', writes: [{ path: path.join(root, '.claude/skills/writing/SKILL.md'), text: 'rules' }] })).status).toBe('auto');
    expect((await atlas.propose('session:4', { title: 'Merge', writes: [{ path: merged, text: 'x' }] })).status).toBe('auto');
    const critic = await atlas.propose('session:4', { title: 'Rewrite my rules', why: 'Check the Visual first rule still reads right', writes: [{ path: path.join(root, '.claude/CLAUDE.md'), text: '# Me\n' }] });
    expect(critic.status).toBe('open');
    await atlas.accept(String(critic.id));
    expect(fs.readFileSync(path.join(root, '.claude/CLAUDE.md'), 'utf8')).toBe('# Me\n');
    await expect(atlas.propose('session:4', { title: 'Evil', writes: [{ path: '/etc/hosts.md', text: 'x' }] })).rejects.toThrow(/not a knowledge file/);
    await expect(atlas.propose('session:4', { title: 'Evil', writes: [{ path: path.join(root, '.claude/settings.json'), text: '{}' }] })).rejects.toThrow(/not a knowledge file/);
    await expect(atlas.accept(String(critic.id))).rejects.toThrow(/already/);
  });

  it('the autopilot applies the night\'s changes without a check; a checked one waits; Undo keeps later edits', async () => {
    const { atlas, db } = make();
    await atlas.index();
    const claude = path.join(root, '.claude/CLAUDE.md');
    const props = [
      { id: 1, at: 'x', target: claude, change: '- Lead with the verdict.', after: '- Short answers', replaces: '', why: 'he asked', kind: 'change', status: 'open', verify: '' },
      { id: 2, at: 'x', target: claude, change: '- Never show charts.', after: '', replaces: '- **Visual first.** Build a page.', why: 'reverses', kind: 'change', status: 'open', verify: 'It drops Visual first: check you want that' },
      { id: 3, at: 'x', target: claude, change: '', after: '', replaces: '', why: 'a question', kind: 'gap', status: 'open', verify: '' },
    ];
    db.exec("CREATE TABLE skill_proposals (id INTEGER PRIMARY KEY, status TEXT, decided_at TEXT)");
    for (const p of props) db.prepare('INSERT INTO skill_proposals (id, status) VALUES (?, ?)').run(p.id, p.status);
    atlas.proposals = () => props.map((p) => ({ ...p, status: (db.prepare('SELECT status FROM skill_proposals WHERE id = ?').get(p.id) as { status: string }).status }));
    expect(await atlas.autopilot()).toBe(1);
    expect(fs.readFileSync(claude, 'utf8')).toBe('# Me\n## Showing\n- **Visual first.** Build a page.\n- Short answers; lead with the answer.\n- Lead with the verdict.\nnot a rule\n');
    const open = atlas.decisions().filter((d) => d.status === 'open');
    expect(open.map((d) => [d.id, d.why])).toEqual([['p2', 'It drops Visual first: check you want that']]); // gaps are not shown
    fs.appendFileSync(claude, '- A rule added later.\n');
    const sleep = atlas.decisions().find((d) => d.by === 'sleep' && d.status === 'auto')!;
    await atlas.undo(sleep.id);
    expect(fs.readFileSync(claude, 'utf8')).toBe('# Me\n## Showing\n- **Visual first.** Build a page.\n- Short answers; lead with the answer.\nnot a rule\n- A rule added later.\n');
  });

  it('Undo refuses when the change is no longer in the file as written', async () => {
    const { atlas } = make();
    const f = path.join(root, '.claude/CLAUDE.md');
    const p = await atlas.propose('sleep', { title: 'Add', writes: [{ path: f, text: fs.readFileSync(f, 'utf8') + '- New rule.\n' }] });
    fs.writeFileSync(f, '# rewritten\n');
    await expect(atlas.undo(String(p.id))).rejects.toThrow(/undo it by hand/);
  });
});

describe('secret_run', () => {
  it('puts the key in one command\'s env and masks it in the output', async () => {
    const r = await secretRun('echo "got $WS_SECRET"; echo "$WS_SECRET" >&2; exit 3', root, 's3cr3t-value');
    expect(r).toEqual({ exit: 3, stdout: 'got ••••\n', stderr: '••••\n' });
  });
});
