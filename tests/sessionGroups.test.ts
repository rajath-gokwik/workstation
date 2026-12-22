import { describe, expect, it } from 'vitest';
import { groupOf } from '../web/src/sessions/groups.ts';

describe('Tasks list groups (#90)', () => {
  it('needs you · working · used in the last 2 days · older · done', () => {
    const now = new Date('2026-12-10T15:00:00Z');
    const t = (o: object) => ({ done: 0, status: 'idle', claude: 'idle', created_at: '2026-12-01T00:00:00Z', used_at: '2026-12-10T09:00:00Z', ...o });
    expect(groupOf(t({ claude: 'asking' }), now)).toBe('needs');
    expect(groupOf(t({ claude: 'working' }), now)).toBe('working');
    expect(groupOf(t({ status: 'stopped' }), now)).toBe('recent');
    expect(groupOf(t({ status: 'stopped', used_at: '2026-12-08T09:00:00Z' }), now)).toBe('older');
    // never tracked: when it last resumed counts, then when it started
    expect(groupOf(t({ used_at: null, resumed_at: '2026-12-09T20:00:00Z' }), now)).toBe('recent');
    expect(groupOf(t({ used_at: null }), now)).toBe('older');
    expect(groupOf(t({ done: 1, claude: 'asking' }), now)).toBe('done');
  });
});
