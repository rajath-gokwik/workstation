import { describe, expect, it } from 'vitest';
import { layout } from '../web/src/machine/Treemap.tsx';

describe('memory treemap', () => {
  it('gives each app an area in proportion to its memory, tiling the whole box', () => {
    const blocks = [4096, 2048, 1024, 1024].map((mb, i) => ({ key: String(i), label: String(i), mb, tone: '' }));
    const boxes = layout(blocks);
    const total = 8192;
    for (const { b, w, h } of boxes) expect(w * h).toBeCloseTo((b.mb / total) * 100 * 100, 5);
    expect(boxes.reduce((n, x) => n + x.w * x.h, 0)).toBeCloseTo(10000, 5);
  });
});
