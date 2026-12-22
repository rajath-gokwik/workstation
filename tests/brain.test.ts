import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Brain } from '../server/brain.ts';

describe('one brain', () => {
  it('keeps each fact with its source and date, redacted, and finds it by words', () => {
    const b = new Brain(new DatabaseSync(':memory:'));
    const { id } = b.write('issue:7', { text: 'Coins credit runs after order sync; ask ops@example.com, 9876543210', source: 'CHECKOUT-1', tags: ['coins'] });
    const [f] = b.search('coins credit');
    expect(f).toMatchObject({ id, source: 'CHECKOUT-1', topic: 'general' });
    expect(f.text).toBe('Coins credit runs after order sync; ask <email>, <phone>');
    expect(f.at).toMatch(/^\d{4}-/);
    expect(b.write('session:3', { text: f.text, source: 'x' })).toEqual({ id }); // same fact once
    expect(() => b.write('session:3', { text: 'no source' })).toThrow(/source/);
  });

  it('a correcting fact hides the one it replaces from search', () => {
    const b = new Brain(new DatabaseSync(':memory:'));
    const old = b.write('session:1', { text: 'UAT deploys from develop', source: 'dev-env.md' }).id;
    b.write('session:2', { text: 'UAT deploys from releases/stable', source: 'Rajath said', replaces: old });
    expect(b.search('UAT deploys').map((f) => f.text)).toEqual(['UAT deploys from releases/stable']);
  });

  it('each fact has one topic: the writer\'s, else the one its text names, else general; a retired fact leaves search', () => {
    const b = new Brain(new DatabaseSync(':memory:'));
    b.guessTopic = (t) => (/ellora/i.test(t) ? 'ellora' : null);
    const a = b.write('session:1', { text: 'Ellora reads are on for all merchants as of 21 Dec', source: 'core-api flag', topic: 'Ellora Reads' }).id;
    b.write('session:1', { text: 'Ellora writes stay off', source: 'x' });
    b.write('session:1', { text: 'Rajath works in IST', source: 'he said' });
    expect(b.facts().map((f) => f.topic)).toEqual(['general', 'ellora', 'ellora-reads']);
    expect(b.retopic('ellora-reads', 'ellora')).toBe(1);
    expect(b.topicsInUse()).toEqual(new Map([['ellora', 2], ['general', 1]]));
    expect(b.retire(a)).toBe(true);
    expect(b.search('ellora reads').map((f) => f.id)).not.toContain(a);
    b.restore(a);
    expect(b.count()).toBe(3);
    const c = b.write('session:2', { text: 'Ellora writes are on for 10 merchants', source: 'y', topic: 'ellora', replaces: 2 }).id;
    expect(b.facts().find((f) => f.id === c)!.replaces).toBe(2);
  });
});
