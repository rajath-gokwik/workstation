import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

const answers: string[] = [];
vi.mock('../server/runs.ts', () => ({ agentRun: vi.fn(async () => ({ ok: true, text: answers.shift() ?? '' })), policyBlock: () => null, guardReason: () => null }));
const { Twin, examples } = await import('../server/twin.ts');

function db() {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE issues (id INTEGER PRIMARY KEY, state TEXT, state_note TEXT, draft_text TEXT, result_json TEXT);
    CREATE TABLE approvals (id INTEGER PRIMARY KEY, issue_id INTEGER, text TEXT, status TEXT, draft TEXT);
    INSERT INTO issues VALUES (1,'done',null,null,'{"draft":{"text":"same"}}'),(2,'done',null,null,'{"draft":{"text":"long draft"}}'),(3,'not_ours','IGNORED by you','bad draft',null);
    INSERT INTO approvals VALUES (1,1,'same','done',null),(2,2,'short','done','long draft'),(3,2,'failed','failed','x');`);
  return d;
}

describe('twin', () => {
  it('learns from what he posted as is, what he edited and what he turned down', () => {
    expect(examples(db())).toEqual([
      { kind: 'edited', draft: 'long draft', posted: 'short' },
      { kind: 'rejected', draft: 'bad draft', posted: null },
      { kind: 'approved', draft: 'same', posted: 'same' },
    ]);
  });

  it('guesses once per draft version and keeps an edit only when it differs', async () => {
    const t = new Twin({ log: () => {} } as never, db(), () => 'short');
    answers.push('{"call":"edit","confidence":0.7,"why":"too long","edited":"shorter"}');
    expect(await t.guess(9, 1, 'a long one')).toEqual({ call: 'edit', confidence: 0.7, why: 'too long', edited: 'shorter' });
    expect(await t.guess(9, 1, 'a long one')).toMatchObject({ edited: 'shorter' }); // stored, no second run
    answers.push('{"call":"approve","confidence":2,"why":"fine","edited":"x"}');
    expect(await t.guess(9, 2, 'ok')).toEqual({ call: 'approve', confidence: 1, why: 'fine', edited: null });
  });
});
