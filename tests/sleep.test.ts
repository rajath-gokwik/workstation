import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

const answers: string[] = [];
vi.mock('../server/runs.ts', () => ({
  agentRun: vi.fn(async () => ({ ok: true, text: answers.shift() ?? '' })),
  policyBlock: () => null, guardReason: () => null,
}));

const { Brain } = await import('../server/brain.ts');
const { Sleep, jsonOf, pickTranscripts } = await import('../server/sleep.ts');
const { setProjectsRoot } = await import('../server/sessions/transcript.ts');
const { agentRun } = await import('../server/runs.ts');

function transcript(root: string, folder: string, msgs: [string, string][]): void {
  fs.mkdirSync(path.join(root, folder), { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(root, folder, 'a.jsonl'), msgs.map(([type, text]) => JSON.stringify({ type, timestamp: at, message: { content: text } })).join('\n'));
}

describe('the Scribe (nightly)', () => {
  afterEach(() => { setProjectsRoot(null); answers.length = 0; vi.mocked(agentRun).mockClear(); });

  it('reads the day\'s busy transcripts only, not the headless runs\' own folder', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sleep-'));
    setProjectsRoot(root);
    transcript(root, '-work-a', [['user', 'one'], ['assistant', 'ok'], ['user', 'two'], ['user', 'three']]);
    transcript(root, '-work-quiet', [['user', 'one']]);
    transcript(root, '-agent', [['user', 'a'], ['user', 'b'], ['user', 'c']]);
    const got = pickTranscripts(Date.now() - 3600_000, '-agent');
    expect(got.map((d) => path.basename(path.dirname(d.file)))).toEqual(['-work-a']);
    expect(got[0].text).toBe('U: one\nA: ok\nU: two\nU: three');
  });

  it('Haiku per transcript, one Opus merge; facts go to the brain, proposals only for the known files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sleep-'));
    setProjectsRoot(root);
    transcript(root, '-work-a', [['user', 'one'], ['user', 'two'], ['user', 'three']]);
    answers.push('{"facts":[{"text":"x","source":"CHECKOUT-1"}],"rules":[]}',
      'Here: {"facts":[{"text":"Coins post after order sync","source":"CHECKOUT-1","topic":"rewards"},{"text":"no source"}],"retire":[{"id":1,"why":"gone"}],'
      + '"topics":[{"id":"Coins","name":"Coins","sh":"Coins","sum":"GoKwik coins","rx":"coins","why":"w"}],"remap":[{"from":"made-up","to":"coins"}],'
      + '"sessions":[{"id":"a","topics":["coins","nope"]}],"proposals":[{"target":"/s/SKILL.md","change":"- rule","why":"w","quote":"q"},{"target":"/etc/passwd","change":"x"}]}');
    const db = new DatabaseSync(':memory:');
    const brain = new Brain(db);
    const meta = new Map<string, unknown>();
    const ctx = { agentCwd: '/agent', log: () => {}, store: { getMeta: (k: string) => meta.get(k) ?? null, setMeta: (k: string, v: unknown) => meta.set(k, v) } };
    const sleep = new Sleep(ctx as never, db, brain, () => ['/s/SKILL.md']);
    const did: string[] = [];
    const topics = [{ id: 'rewards', name: 'Rewards', sh: 'R', sum: '', rx: 'reward' }];
    sleep.atlas = {
      topicList: () => topics,
      saveTopic: (_by: string, t: { id: string }) => { topics.push(t as never); did.push(`topic ${t.id}`); },
      retireFact: (_by: string, id: number) => did.push(`retire ${id}`),
      tagSession: (file: string, ts: string[]) => did.push(`tag ${path.basename(file)} ${ts.join(',')}`),
    } as never;
    brain.write('session:1', { text: 'Old', source: 'x', topic: 'made-up' });
    expect(await sleep.run()).toBe('Scribe: 1 transcript(s), 1 fact(s) to the brain, 1 skill proposal(s).');
    expect(did).toEqual(['topic coins', 'retire 1', 'tag a.jsonl coins']);
    expect(brain.facts().find((f) => f.text === 'Old')!.topic).toBe('coins');
    expect(brain.facts().find((f) => f.text.startsWith('Coins'))!.topic).toBe('rewards');
    expect(sleep.lastNight()).toMatchObject({ facts: 1, retired: 1, topics: 1, skill: 1, sessions: 1 });
    expect(String(vi.mocked(agentRun).mock.calls[1][1].prompt)).toMatch(/1 \| made-up \| Old/);
    expect(vi.mocked(agentRun).mock.calls.map((c) => (c[1] as { limits: { model: string } }).limits.model)).toEqual(['haiku', 'opus']);
    expect(brain.search('coins')[0].source).toBe('CHECKOUT-1');
    expect(sleep.proposals()).toMatchObject([{ target: '/s/SKILL.md', change: '- rule', status: 'open' }]);
    expect(sleep.due(new Date(new Date().setHours(3)))).toBe(false); // ran tonight
  });

  it('reads JSON out of a chatty answer', () => {
    expect(jsonOf('sure: {"a":1} done')).toEqual({ a: 1 });
    expect(jsonOf('no json')).toBeNull();
  });
});
