import { beforeEach, describe, expect, it } from 'vitest';
import { clearBaseCache, readPr } from '../server/sessions/prs.ts';
import { setGhExec } from '../server/github.ts';

const URL = 'https://github.com/GoKwik/gokwik.pdp/pull/877';
const pr = (rollup: object[]) => JSON.stringify({ title: 't', state: 'OPEN', isDraft: false, baseRefName: 'releases/stable', statusCheckRollup: rollup });

describe('PR checks against the base branch', () => {
  beforeEach(() => clearBaseCache());

  it('a check that also fails on the base branch counts as base, not failing; the base is its newest commit that ran CI (10 Dec)', async () => {
    const calls: string[][] = [];
    setGhExec(async (args) => {
      calls.push(args);
      if (args[0] === 'pr') return { code: 0, stderr: '', stdout: pr([
        { context: 'ci/semgrep', state: 'ERROR' }, { context: 'ci/lint', state: 'FAILURE' },
        { name: 'typecheck', conclusion: 'FAILURE' }, { context: 'ci/lockfile', state: 'SUCCESS' },
      ]) };
      if (args[1].includes('/commits?sha=')) return { code: 0, stderr: '', stdout: 'merge1\nabc2\n' };
      // The merge commit ran no CI; the commit before it did.
      if (args[1] === 'repos/GoKwik/gokwik.pdp/commits/abc2/status') return { code: 0, stderr: '', stdout: 'error ci/semgrep\nfailure ci/lint\nsuccess typecheck\n' };
      return { code: 0, stderr: '', stdout: '' };
    });
    const v = await readPr(URL);
    expect(v.checks).toEqual({ pass: 1, fail: 1, pending: 0, base: 2 });
    expect(calls[1][1]).toBe('repos/GoKwik/gokwik.pdp/commits?sha=releases%2Fstable&per_page=10');
    // Cached per repo and branch: a second PR read doesn't read the base again.
    const n = calls.length;
    await readPr(URL);
    expect(calls.length).toBe(n + 1);
  });

  it('no failing checks: the base branch is not read; an unreadable base keeps every failure', async () => {
    const calls: string[][] = [];
    setGhExec(async (args) => { calls.push(args); return { code: 0, stderr: '', stdout: pr([{ context: 'ci/tests', state: 'SUCCESS' }]) }; });
    expect((await readPr(URL)).checks).toEqual({ pass: 1, fail: 0, pending: 0, base: 0 });
    expect(calls).toHaveLength(1);
    setGhExec(async (args) => (args[0] === 'pr' ? { code: 0, stderr: '', stdout: pr([{ context: 'ci/tests', state: 'ERROR' }]) } : { code: 1, stderr: 'HTTP 404', stdout: '' }));
    expect((await readPr(URL)).checks).toEqual({ pass: 0, fail: 1, pending: 0, base: 0 });
  });
});
