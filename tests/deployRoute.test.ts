import { afterEach, describe, expect, it } from 'vitest';
import { setGhExec } from '../server/github.ts';
import { readPr } from '../server/sessions/prs.ts';
import { branchesToCheck, spotOf } from '../server/sessions/route.ts';
import { setTeam, team, type RouteStation } from '../server/team.ts';
import { TEST_TEAM } from './fixtures/team.ts';

const ROUTE: RouteStation[] = [
  { name: 'Laptop' },
  { name: 'Colour env', comment: '^/deploy (?!dev\\b|/)(\\w+)', ttlHours: 48 },
  { name: 'Shared dev', branch: 'dev_deploy' },
  { name: 'UAT', branch: 'releases/stable' },
  { name: 'Prod', branch: 'main' },
];
const NOW = Date.parse('2026-12-18T12:00:00Z');
const facts = (o: object) => ({ state: 'OPEN', base: 'releases/stable', sha: 'abc', comments: [], contains: new Set<string>(), ...o });

afterEach(() => { setGhExec(null); setTeam(structuredClone(TEST_TEAM)); });

describe('deploy route', () => {
  it('places a PR at the furthest station it reached', () => {
    expect(spotOf(ROUTE, facts({}), NOW)).toEqual({ station: 0, note: 'not deployed' });
    const red = { body: '/deploy red', createdAt: '2026-12-18T09:00:00Z' };
    expect(spotOf(ROUTE, facts({ comments: [red] }), NOW)).toEqual({ station: 1, note: 'red, deployed 3 h ago' });
    // Past its 48 h, an extend or a dev deploy doesn't count as a colour env.
    expect(spotOf(ROUTE, facts({ comments: [{ body: '/deploy red', createdAt: '2026-12-15T09:00:00Z' }] }), NOW).station).toBe(0);
    expect(spotOf(ROUTE, facts({ comments: [{ body: '/deploy /extend red 500h', createdAt: '2026-12-18T11:00:00Z' }, { body: '/deploy dev', createdAt: '2026-12-18T11:00:00Z' }] }), NOW).station).toBe(0);
    expect(spotOf(ROUTE, facts({ comments: [red], contains: new Set(['dev_deploy']) }), NOW)).toEqual({ station: 2, note: 'in dev_deploy' });
    expect(spotOf(ROUTE, facts({ state: 'MERGED' }), NOW)).toEqual({ station: 3, note: 'merged into releases/stable' });
    expect(spotOf(ROUTE, facts({ state: 'MERGED', contains: new Set(['main']) }), NOW)).toEqual({ station: 4, note: 'in main' });
  });

  it('asks GitHub about branches only for open or recently merged PRs', () => {
    expect(branchesToCheck(ROUTE, 'OPEN', null, NOW)).toEqual(['dev_deploy', 'releases/stable', 'main']);
    expect(branchesToCheck(ROUTE, 'MERGED', '2026-12-01T00:00:00Z', NOW)).toEqual([]);
    expect(branchesToCheck(ROUTE, 'CLOSED', null, NOW)).toEqual([]);
  });

  it('readPr reads comments and branch containment only when the team has a route', async () => {
    const calls: string[][] = [];
    setGhExec(async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'pr') return { code: 0, stderr: '', stdout: JSON.stringify({ title: 't', state: 'OPEN', baseRefName: 'releases/stable', headRefOid: 'h1', comments: [{ body: '/deploy blue', createdAt: new Date().toISOString() }] }) };
      if (args[1].startsWith('repos/GoKwik/api/compare/dev_deploy...h1')) return { code: 0, stderr: '', stdout: 'ahead\n' };
      return { code: 1, stderr: 'no branch', stdout: '' };
    });
    const url = 'https://github.com/GoKwik/api/pull/9';
    expect((await readPr(url)).spot).toBeUndefined();
    expect(calls).toHaveLength(1);
    setTeam({ ...team(), route: ROUTE });
    expect((await readPr(url)).spot).toEqual({ station: 1, note: 'blue, deployed 1 min ago' });
    expect(calls[1][4]).toContain('comments');
  });
});
