import { describe, expect, it } from 'vitest';
import { fuzzy, rank } from '../web/src/palette/fuzzy.ts';
import { paletteItems, registerPaletteSource } from '../web/src/palette/registry.ts';

const items = [
  { id: '1', title: 'New workbench chat', sub: 'Full power', keywords: 'cds' },
  { id: '2', title: 'Turn the watcher on', keywords: 'toggle' },
  { id: '3', title: 'Too many auto refunds', sub: 'CHECKOUT-28982 · ready', keywords: 'CHECKOUT-28982 one8' },
  { id: '4', title: 'Flow: Workbench chat & confirmation cards' },
  { id: '5', title: 'Re-run the tool check', keywords: 'policy' },
];

describe('palette fuzzy search', () => {
  it('matches subsequences and word starts, case-insensitively', () => {
    expect(fuzzy('nwc', 'New workbench chat')).not.toBeNull();
    expect(fuzzy('xyz', 'New workbench chat')).toBeNull();
    expect(fuzzy('WATCH', 'Turn the watcher on')!.positions).toEqual([9, 10, 11, 12, 13]);
  });

  it('ranks prefix and contiguous matches above scattered ones', () => {
    expect(rank(items, 'work')[0].id).toBe('1');
    expect(rank(items, 'tool')[0].id).toBe('5');
    expect(fuzzy('new', 'New workbench chat')!.score).toBeGreaterThan(fuzzy('nwc', 'New workbench chat')!.score);
  });

  it('falls back to sub and keywords (ticket keys, merchants)', () => {
    expect(rank(items, '28982').map((r) => r.id)).toEqual(['3']);
    expect(rank(items, 'policy').map((r) => r.id)).toEqual(['5']);
  });

  it('returns everything for an empty query', () => {
    expect(rank(items, '  ')).toHaveLength(items.length);
  });

  it('collects registered sources and survives a broken one', () => {
    const off = registerPaletteSource('t', () => [{ id: 'x', group: 'Sessions', title: 'BXGY side cart', run: () => {} }]);
    const off2 = registerPaletteSource('broken', () => { throw new Error('boom'); });
    expect(paletteItems().map((i) => i.id)).toContain('x');
    off(); off2();
    expect(paletteItems().map((i) => i.id)).not.toContain('x');
  });
});
