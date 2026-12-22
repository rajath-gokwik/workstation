import { describe, expect, it } from 'vitest';
import { kindOf, trail } from '../server/trail.ts';
import type { TItem } from '../server/sessions/transcript.ts';

const tool = (name: string, input: unknown, status: 'ok' | 'error' = 'ok'): TItem => ({ k: 'tool', id: name, name, input: JSON.stringify(input), status, startedAt: 0 });

describe('investigation trail', () => {
  it('folds calls of one kind into a stop until Claude says what it found', () => {
    const items: TItem[] = [
      tool('mcp__plugin_kwikscout_kwik-atlassian__jira_get_issue', { issue_key: 'CHECKOUT-1' }),
      tool('ToolSearch', { query: 'x' }),
      tool('mcp__plugin_kwikscout_kwik-signoz__search_logs', { query: 'a' }),
      tool('mcp__plugin_kwikscout_kwik-signoz__search_logs', { query: 'b' }, 'error'),
      { k: 'text', text: 'The job ran too early.', at: null },
      tool('mcp__plugin_kwikscout_kwik-signoz__search_logs', { query: 'c' }),
      tool('mcp__workstation__propose_reply', { title: 'x' }),
    ];
    expect(trail(items).map((s) => [s.kind, s.calls, s.errors, s.looked, s.found])).toEqual([
      ['ticket', 1, 0, ['CHECKOUT-1'], null],
      ['logs', 2, 1, ['a', 'b'], 'The job ran too early.'],
      ['logs', 1, 0, ['c'], null],
      ['reply', 1, 0, ['x'], null],
    ]);
  });

  it('names kinds from the full tool name', () => {
    expect(['mcp__plugin_kwikscout_kwik-db__run_query', 'Read', 'mcp__claude-in-chrome__navigate', 'mcp__plugin_kwikscout_kwik-ops__record_investigation', 'mcp__claude_ai_Slack__slack_read_thread'].map(kindOf)).toEqual(['data', 'code', 'browser', 'kwikscout', 'slack']);
  });
});
