import { describe, expect, it } from 'vitest';
import { headLabel } from '../web/src/shell/listHead.ts';

describe('list column header (#95)', () => {
  it('names the first group, never a word a header button already shows', () => {
    const g = (label: string, n = 1) => ({ label, items: Array(n).fill(0) });
    expect(headLabel('Tasks', [g('Quick', 0), g('Recent')], ['Quick', 'New'])).toBe('Recent');
    expect(headLabel('Tasks', [g('Quick'), g('Recent')], ['Quick', 'New'])).toBe('Tasks');
    expect(headLabel('Tasks', [], ['New'])).toBe('Tasks');
  });
});
