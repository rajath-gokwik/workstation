import { describe, expect, it } from 'vitest';
import { sendTargets } from '../web/src/notes/targets.ts';

const t = (o: Record<string, unknown>) => ({ id: 1, slug: 's', name: 'n', pinned: 0, owner_type: null, done: 0, command: 'claude', status: 'idle', quick_at: null, ...o }) as never;

describe('Notes → Send to session targets (#86)', () => {
  it('lists the Maintainer, open tasks/reviews and running issue sessions; not done, shells or stopped issue sessions', () => {
    const all = [
      t({ id: 1, pinned: 1, name: 'Maintainer' }),
      t({ id: 2, name: 'task' }),
      t({ id: 3, name: 'stopped task', status: 'stopped' }),
      t({ id: 4, name: 'done task', done: 1 }),
      t({ id: 5, owner_type: 'issue', status: 'stopped', name: 'old issue' }),
      t({ id: 6, owner_type: 'issue', status: 'working', name: 'live issue' }),
      t({ id: 7, command: 'shell' }),
      t({ id: 8, slug: 'pm-pass-1' }),
    ];
    expect(sendTargets(all).map((x: { id: number }) => x.id)).toEqual([1, 2, 6, 3]);
  });
});
