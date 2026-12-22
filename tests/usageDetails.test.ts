import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { costOf, modelLabel, parseLine, readPlan, summarize, TranscriptUsage } from '../server/usageDetails.ts';

const line = (id: string, at: string, usage: Record<string, unknown>, model = 'claude-opus-5-5', sessionId = 'S1') =>
  JSON.stringify({ type: 'assistant', timestamp: at, sessionId, message: { id, model, usage } });
const U = { input_tokens: 10, output_tokens: 1000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 } };

describe('usage details', () => {
  it('prices a response at list rates: 1h writes at 2×, 5m at 1.25×, fast at 2×', () => {
    const m = parseLine(line('m1', '2026-12-21T10:00:00Z', U), 'x')!;
    expect(m).toMatchObject({ w1: 200, w5: 100, read: 1_000_000, session: 'S1' });
    // (10*4 + 100*5 + 200*8 + 1e6*0.2 + 1000*20) / 1e6
    expect(costOf(m)).toBeCloseTo((40 + 500 + 1600 + 200_000 + 20_000) / 1e6, 9);
    expect(costOf({ ...m, fast: true })).toBeCloseTo(2 * costOf(m)!, 9);
    expect(costOf({ ...m, model: 'gpt-x' })).toBeNull();
    expect(parseLine('{"type":"user"}', 'x')).toBeNull();
    expect(modelLabel('claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelLabel('claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5');
  });

  it('reads transcripts once per message, appends incrementally, and names Workstation sessions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-usage-'));
    const dir = path.join(root, '-proj'); fs.mkdirSync(path.join(dir, 'S1', 'subagents'), { recursive: true });
    const now = new Date(); const iso = now.toISOString();
    const f = path.join(dir, 'S1.jsonl');
    fs.writeFileSync(f, `${line('a', iso, U)}\n${line('a', iso, U)}\n`); // one response split over two lines
    fs.writeFileSync(path.join(dir, 'S1', 'subagents', 'agent-x.jsonl'), `${line('b', iso, U, 'claude-haiku-4-5', 'S1')}\n`);
    fs.writeFileSync(path.join(dir, 'S2.jsonl'), `${line('a', iso, U)}\n`); // a forked copy of the same response
    const t = new TranscriptUsage(() => root);
    await t.scan();
    expect(t.messages().map((m) => m.id).sort()).toEqual(['a', 'b']);
    fs.appendFileSync(f, `${line('c', iso, U)}\n`);
    await t.scan();
    const s = summarize(t.messages(), new Map([['S1', 'Checkout fix']]), now.getTime() + 1000);
    expect(s.ranges.today.totals.total).toBe(3 * 1_001_310);
    expect(s.ranges.today.models.map((m) => m.model)).toEqual(['Opus 5.5', 'Haiku 4.5']);
    expect(s.ranges.today.sessions).toMatchObject([{ name: 'Checkout fix', workstation: true }]);
    expect(s.daily).toHaveLength(30);
    expect(s.daily[29].total).toBe(3 * 1_001_310);
  });

  it('reads the plan without personal fields', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-plan-')), 'c.json');
    fs.writeFileSync(f, JSON.stringify({ cachedExtraUsageDisabledReason: 'out_of_credits', oauthAccount: { emailAddress: 'a@b.c', organizationType: 'claude_team', userRateLimitTier: 'default_claude_max_5x', hasExtraUsageEnabled: true } }));
    const p = readPlan(f);
    expect(p).toEqual({ name: 'Claude Team', limits: 'Max 5× limits', extraUsage: 'Extra usage: out of credits' });
    expect(JSON.stringify(p)).not.toContain('@');
    expect(readPlan(path.join(os.tmpdir(), 'nope.json'))).toBeNull();
  });
});
