import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

const answers: string[] = [];
const prompts: string[] = [];
vi.mock('../server/runs.ts', () => ({ agentRun: vi.fn(async (_c: unknown, o: { prompt: string }) => { prompts.push(o.prompt); return { ok: true, text: answers.shift() ?? '' }; }), policyBlock: () => null, guardReason: () => null }));
const { Ask } = await import('../server/ask.ts');
const { Sleep } = await import('../server/sleep.ts');
const { Brain } = await import('../server/brain.ts');

describe('⌘K ask and remember', () => {
  it('answers from the snapshot', async () => {
    answers.push('CHECKOUT-1 waiting 2 days');
    const a = new Ask({} as never, new DatabaseSync(':memory:'), async () => ({ issues: [{ key: 'CHECKOUT-1' }] }), () => []);
    expect(await a.ask("what's stuck?")).toBe('CHECKOUT-1 waiting 2 days');
    expect(prompts.at(-1)).toContain('CHECKOUT-1');
  });

  it('"remember …" becomes an open proposal in a known file, never elsewhere', async () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ask-')), 'SKILL.md');
    fs.writeFileSync(f, '# Skill\n## Releases\n- x\n');
    const db = new DatabaseSync(':memory:');
    const sleep = new Sleep({} as never, db, new Brain(db), () => [f]);
    const a = new Ask({} as never, db, async () => ({}), () => [f]);
    answers.push(JSON.stringify({ target: f, after: '## Releases', change: '- tag releases', why: 'he said so' }));
    expect(await a.remember('remember that releases get a tag')).toEqual({ id: 1, target: f });
    expect(sleep.proposals()[0]).toMatchObject({ change: '- tag releases', quote: 'releases get a tag', status: 'open' });
    answers.push(JSON.stringify({ target: '/etc/hosts', change: '- x' }));
    await expect(a.remember('remember x')).rejects.toThrow(/no answer/);
  });
});
