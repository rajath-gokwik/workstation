import { describe, expect, it } from 'vitest';
import { extractLastJson, parseInvestigation, stateForResult } from '../server/contract.ts';
import { GOOD_RESULT } from './helpers.ts';

const fenced = (o: unknown) => '```json\n' + JSON.stringify(o, null, 2) + '\n```';

describe('JSON contract parser', () => {
  it('parses the last fenced block', () => {
    const t = `Looked at things.\n${fenced({ summary: 'old' })}\nMore work.\n${fenced(GOOD_RESULT)}`;
    const r = parseInvestigation(t);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.summary).toBe(GOOD_RESULT.summary);
  });

  it('parses a bare trailing object with braces inside strings', () => {
    const o = { ...GOOD_RESULT, summary: 'uses {curly} and "quotes"' };
    const r = parseInvestigation(`prose with a stray { brace\n${JSON.stringify(o)}`);
    expect(r.ok).toBe(true);
  });

  it('returns the outer object, not a nested one', () => {
    expect(extractLastJson('x {"a": {"b": 1}} y')).toEqual({ a: { b: 1 } });
  });

  it('rejects malformed output', () => {
    expect(parseInvestigation('no json here').ok).toBe(false);
    expect(parseInvestigation('```json\n{"summary": "x",\n```').ok).toBe(false);
    const bad = parseInvestigation(fenced({ ...GOOD_RESULT, verdict: 'maybe' }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('verdict');
  });

  it('drops a malformed optional chart instead of failing', () => {
    const r = parseInvestigation(fenced({ ...GOOD_RESULT, chart: { title: 'x', series: [{ t: 'a', v: 'NaN' }] } }));
    expect(r.ok && r.value.chart).toBeNull();
  });

  it('maps results to board states', () => {
    const base = parseInvestigation(fenced(GOOD_RESULT));
    if (!base.ok) throw new Error(base.error);
    expect(stateForResult(base.value)).toBe('ready');
    expect(stateForResult({ ...base.value, signal_recovered: false })).toBe('waiting');
    expect(stateForResult({ ...base.value, recommended_action: 'wait', draft: null })).toBe('waiting');
    expect(stateForResult({ ...base.value, recommended_action: 'wait' })).toBe('ready'); // a wait with a reply shows its card
    expect(stateForResult({ ...base.value, verdict: 'not_ours', draft: null })).toBe('not_ours');
  });
});

describe('contract: title, alert and writing limits', () => {
  it('parses title and action note, cleaning ticket keys, braces and FD ids from the title', async () => {
    const { cleanTitle } = await import('../server/contract.ts');
    expect(cleanTitle('{TALLOW,Vardhman Knitworld}--Upsell Issue on checkout')).toBe('Upsell Issue on checkout');
    expect(cleanTitle('CHECKOUT-30581 Upsell edits not showing FD#12345')).toBe('Upsell edits not showing');
    expect(cleanTitle('{}')).toBeNull();
    const r = parseInvestigation(fenced({ ...GOOD_RESULT, title: 'Upsell edits not showing at checkout', action_note: 'Ask Arun to redeploy.\nextra' }));
    expect(r.ok && r.value.title).toBe('Upsell edits not showing at checkout');
    expect(r.ok && r.value.action_note).toBe('Ask Arun to redeploy.');
  });

  it('a missing title is fine (the UI falls back to the source title)', () => {
    const r = parseInvestigation(fenced(GOOD_RESULT));
    expect(r.ok && r.value.title).toBeNull();
  });

  it('keeps at most 4 evidence items', () => {
    const evidence = Array.from({ length: 7 }, (_, i) => ({ src: 'SigNoz', text: `fact ${i}` }));
    const r = parseInvestigation(fenced({ ...GOOD_RESULT, evidence }));
    expect(r.ok && r.value.evidence.map((e) => e.text)).toEqual(['fact 0', 'fact 1', 'fact 2', 'fact 3']);
  });

  it('nulls signal_recovered for anything that is not an alert', async () => {
    const { normalizeForSource } = await import('../server/contract.ts');
    const parsed = parseInvestigation(fenced({ ...GOOD_RESULT, signal_recovered: false, is_alert: false }));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(normalizeForSource(parsed.value, 'jira').signal_recovered).toBeNull();
    expect(stateForResult(normalizeForSource(parsed.value, 'jira'))).toBe('ready'); // not parked as "still firing"
    const alert = parseInvestigation(fenced({ ...GOOD_RESULT, signal_recovered: false, is_alert: true }));
    if (!alert.ok) throw new Error(alert.error);
    expect(normalizeForSource(alert.value, 'jira').signal_recovered).toBe(false);
    expect(normalizeForSource(alert.value, 'fire')).toMatchObject({ is_alert: false, signal_recovered: null });
  });
});

describe('draft attachments and unverified claims', () => {
  const parse = (draft: object) => parseInvestigation('```json\n' + JSON.stringify({ ...GOOD_RESULT, draft: { ...GOOD_RESULT.draft, ...draft } }) + '\n```');
  it('keeps plain file names for a Jira draft and drops paths', () => {
    const r = parse({ attachments: ['a.csv', '../x.db', 'a.csv', 7] });
    expect(r.ok && r.value.draft?.attachments).toEqual(['a.csv']);
  });
  it('carries unverified claims (trimmed, at most 5) so the card can warn; none means the field is absent', () => {
    const r = parse({ unverified: ['  same change as CHECKOUT-30551 ', '', 3] });
    expect(r.ok && r.value.draft?.unverified).toEqual(['same change as CHECKOUT-30551']);
    const none = parse({});
    expect(none.ok && 'unverified' in none.value.draft!).toBe(false);
  });
});

describe('wait blocker shape (#82)', () => {
  it('the refusal names the exact shape {kind, detail}, and the tool schema requires both keys', async () => {
    const r = parseInvestigation(JSON.stringify({ ...GOOD_RESULT, recommended_action: 'wait', blocker: { type: 'fix_in_review', detail: 'PR open' } }));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('blocker: {kind: fix_in_review | needs_you | tool_down | awaiting_answer, detail: "…"}');
    const { ISSUE_TOOLS: TOOLS } = await import('../server/sessions/mcp.ts');
    const schema = (TOOLS.find((t: { name: string }) => t.name === 'propose_reply') as { inputSchema: { properties: { blocker: { required?: string[]; additionalProperties?: boolean } } } }).inputSchema.properties.blocker;
    expect(schema).toMatchObject({ required: ['kind', 'detail'], additionalProperties: false });
  });
});
