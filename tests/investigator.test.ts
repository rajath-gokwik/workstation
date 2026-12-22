import { describe, expect, it } from 'vitest';
import { Investigator } from '../server/investigator.ts';
import { tmpCtx } from './helpers.ts';

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('investigation queue (each item goes to its session)', () => {
  it('starts every queued item in order', async () => {
    const ctx = tmpCtx();
    const inv = new Investigator(ctx, () => {});
    const started: number[] = [];
    inv.starter = async (id) => { started.push(id); return 'started'; };
    inv.enqueue([3, 1, 2]);
    await tick();
    expect(started).toEqual([3, 1, 2]);
    expect(inv.isPending(1)).toBe(false);
  });

  it('a full parallel cap keeps the rest queued until a session frees up (kick)', async () => {
    const ctx = tmpCtx();
    const inv = new Investigator(ctx, () => {});
    let free = 1;
    const started: number[] = [];
    inv.starter = async (id) => { if (free <= 0) return 'busy'; free--; started.push(id); return 'started'; };
    inv.enqueue([1, 2, 3]);
    await tick();
    expect(started).toEqual([1]);
    expect(inv.isPending(2)).toBe(true);
    free = 2;
    inv.kick();
    await tick();
    expect(started).toEqual([1, 2, 3]);
  });

  it('auto investigations stop at the usage guard; manual ones go', async () => {
    const ctx = tmpCtx();
    ctx.store.setMeta('usage', { five_hour: { utilization: 0.75, resetsAt: 9999999999 }, seven_day: null, updatedAt: null });
    const reasons: string[] = [];
    const inv = new Investigator(ctx, (r) => reasons.push(r));
    const started: number[] = [];
    inv.starter = async (id) => { started.push(id); return 'started'; };
    inv.enqueue([1], true);
    await tick();
    inv.enqueue([2], false);
    await tick();
    expect(started).toEqual([2]);
    expect(reasons.length).toBe(1);
  });
});
