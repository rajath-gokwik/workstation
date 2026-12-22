// Investigation trail (issue page): the issue session's tool calls folded into stops — ticket, data, logs, code,
// browser, KwikScout, Slack, reply — each with how many calls it took, what it looked at and what Claude said next.
import type { TItem } from './sessions/transcript.ts';

export type StopKind = 'ticket' | 'data' | 'logs' | 'code' | 'browser' | 'kwikscout' | 'slack' | 'reply' | 'other';
export interface Stop { kind: StopKind; calls: number; errors: number; looked: string[]; found: string | null; at: string | null }

/** From the full tool name: the server says browser (claude-in-chrome), the tool the rest. */
export function kindOf(tool: string): StopKind {
  const t = tool.toLowerCase();
  if (/propose_reply|set_status/.test(t)) return 'reply';
  if (/investigation/.test(t)) return 'kwikscout';
  if (/jira|confluence|atlassian/.test(t)) return 'ticket';
  if (/signoz|log|trace|metric/.test(t)) return 'logs';
  if (/query|datasource|describe_table|list_tables|data_|shopify_query|call_api/.test(t)) return 'data';
  if (/chrome|browser/.test(t)) return 'browser';
  if (/slack/.test(t)) return 'slack';
  if (/^(read|grep|glob|bash)$/.test(t)) return 'code';
  return 'other';
}

/** One short line for what a call looked at: a query's start, a file, a key, a search. */
export function lookedAt(input: string): string {
  let v: Record<string, unknown> = {};
  try { v = JSON.parse(input); } catch { return input.slice(0, 80); }
  const pick = v.sql ?? v.query ?? v.file_path ?? v.pattern ?? v.issue_key ?? v.issueIdOrKey ?? v.command ?? v.url ?? v.jql ?? v.filter ?? Object.values(v).find((x) => typeof x === 'string');
  return String(pick ?? '').replace(/\s+/g, ' ').slice(0, 80);
}

export function trail(items: TItem[]): Stop[] {
  const out: Stop[] = [];
  let last: Stop | null = null;
  for (const it of items) {
    if (it.k === 'text') { if (last && !last.found) last.found = it.text.replace(/\s+/g, ' ').slice(0, 220); continue; }
    if (it.k !== 'tool' || /^(ToolSearch|TodoWrite|Skill)$/.test(it.name)) continue;
    const kind = kindOf(it.name);
    if (kind === 'other') continue;
    if (!last || last.kind !== kind || last.found) {
      last = { kind, calls: 0, errors: 0, looked: [], found: null, at: new Date(it.startedAt).toISOString() };
      out.push(last);
    }
    last.calls++;
    if (it.status === 'error') last.errors++;
    const l = lookedAt(it.input);
    if (l && last.looked.length < 4 && !last.looked.includes(l)) last.looked.push(l);
  }
  return out.slice(-40);
}
