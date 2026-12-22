import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { apply, checks, currentInput, setSetupExec, setSkillsHome } from '../server/setup.ts';
import { hasTeam, me, setTeam, team } from '../server/team.ts';
import { tmpCtx } from './helpers.ts';
import { TEST_TEAM } from './fixtures/team.ts';

/** A team plugin folder like ~/workstation-teams/checkout: workstation.json + skills/<oncall>, skills/<dev>. */
function plugin(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-team-'));
  fs.writeFileSync(path.join(dir, 'workstation.json'), JSON.stringify(TEST_TEAM));
  for (const s of [TEST_TEAM.skills.oncall, TEST_TEAM.skills.dev]) fs.mkdirSync(path.join(dir, 'skills', s), { recursive: true });
  return dir;
}

function fresh() {
  const ctx = tmpCtx();
  fs.writeFileSync(path.join(ctx.dataDir, 'config.json'), JSON.stringify({ port: 4310, executor: { live: false } }));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-'));
  const skills = path.join(home, 'skills');
  setSkillsHome(skills);
  setTeam(null);
  const input = { ...currentInput(ctx), me: { name: 'Asha', jiraAccountId: 'acc-asha', slackUserId: 'U-ASHA' }, teamDir: plugin(), workRoot: path.join(home, 'work'), notesDir: path.join(home, 'notes'), repoRoots: [home] };
  return { ctx, skills, input };
}

describe('Setup page: dry run by default', () => {
  it('a dry run lists the changes and writes nothing', () => {
    const { ctx, skills, input } = fresh();
    const r = apply(ctx, input);
    expect(r.applied).toBe(false);
    expect(r.changes.map((c) => c.what)).toEqual(expect.arrayContaining(['Name: Asha', 'Jira account id: acc-asha', expect.stringMatching(/^Link .*checkout-oncall/), expect.stringMatching(/^Create .*notes$/)]));
    expect(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'config.json'), 'utf8')).me).toBeUndefined();
    expect(fs.existsSync(skills)).toBe(false);
    expect(hasTeam()).toBe(false);
  });

  it('a real run writes config, creates folders, links the team skills and loads the team', () => {
    const { ctx, skills, input } = fresh();
    expect(apply(ctx, input, false).applied).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'config.json'), 'utf8'));
    expect(cfg).toMatchObject({ port: 4310, me: { name: 'Asha', jiraAccountId: 'acc-asha' }, team: { dir: input.teamDir }, notes: { dir: input.notesDir } });
    expect(fs.realpathSync(path.join(skills, 'checkout-dev'))).toBe(fs.realpathSync(path.join(input.teamDir, 'skills', 'checkout-dev')));
    expect(fs.existsSync(path.join(input.workRoot, 'issues'))).toBe(true);
    expect(team().team).toBe('checkout');
    expect(me().name).toBe('Asha');
    expect(ctx.config.devSkillDir).toBe(path.join(input.teamDir, 'skills', 'checkout-dev'));
    expect(apply(ctx, input).changes).toEqual([]); // nothing left to do
  });

  it('never replaces an existing skill folder: the run is blocked and writes nothing', () => {
    const { ctx, skills, input } = fresh();
    fs.mkdirSync(path.join(skills, 'checkout-oncall'), { recursive: true });
    const r = apply(ctx, input, false);
    expect(r.applied).toBe(false);
    expect(r.changes.find((c) => c.blocked)?.blocked).toMatch(/move it away first/);
    expect(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'config.json'), 'utf8')).me).toBeUndefined();
  });

  it('links the other plugin skills too, but keeps a folder of your own with the same name', async () => {
    const { ctx, skills, input } = fresh();
    for (const s of ['writing', 'pages']) fs.mkdirSync(path.join(input.teamDir, 'skills', s), { recursive: true });
    fs.mkdirSync(path.join(skills, 'pages'), { recursive: true }); // your own version
    expect(apply(ctx, input, false).applied).toBe(true);
    expect(fs.realpathSync(path.join(skills, 'writing'))).toBe(fs.realpathSync(path.join(input.teamDir, 'skills', 'writing')));
    expect(fs.lstatSync(path.join(skills, 'pages')).isSymbolicLink()).toBe(false);
    setSetupExec(async (cmd) => ({ ok: true, out: `${cmd} 1.0` }));
    const by = Object.fromEntries((await checks(ctx)).map((x) => [x.id, x]));
    expect(by['skill:pages']).toMatchObject({ ok: true, detail: expect.stringMatching(/your own version/) });
    expect(by['skill:writing'].ok).toBe(true);
  });

  it('replaces a skill link left by an old copy that was deleted', () => {
    const { ctx, skills, input } = fresh();
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync(path.join(os.tmpdir(), 'gone-old-copy', 'checkout-dev'), path.join(skills, 'checkout-dev'));
    expect(apply(ctx, input, false).applied).toBe(true);
    expect(fs.realpathSync(path.join(skills, 'checkout-dev'))).toBe(fs.realpathSync(path.join(input.teamDir, 'skills', 'checkout-dev')));
  });

  it('checks say what is missing on a fresh install', async () => {
    const { ctx } = fresh();
    setSetupExec(async (cmd) => ({ ok: cmd !== 'gh', out: `${cmd} 1.0` }));
    const c = await checks(ctx);
    const by = Object.fromEntries(c.map((x) => [x.id, x]));
    expect(by.gh.ok).toBe(false);
    expect(by.tmux.ok).toBe(true);
    expect(by.team).toMatchObject({ ok: false, detail: 'Choose the team plugin folder below' });
    expect(by.me.ok).toBe(false);
    expect(by.posting.detail).toMatch(/^Dry run/);
  });
});
