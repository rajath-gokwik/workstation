// Data sources UI: types, small helpers and shared bits (env chips, icons). Look follows design/mockup-v2-terminals.
import type { CSSProperties } from 'react';
import type { SourceView as ServerSourceView } from '../../../server/data/types.ts';

export type SourceView = ServerSourceView;
export type { SourceInput, SourceType, Env, QueryResult, TableInfo, ColumnInfo } from '../../../server/data/types.ts';
export { TYPE_LABEL, DEFAULT_PORT, SOURCE_TYPES } from '../../../server/data/types.ts';

export interface SourcesResponse {
  sources: SourceView[];
  limits: { rowCap: number; timeoutSec: number };
}
export interface SourceDetail extends SourceView { limits: { rowCap: number; timeoutSec: number }; agentRowCap: number }

export interface Guard {
  ok: boolean; kind: 'read' | 'write'; statement: string; error: string | null; summary: string; lang: string; needsConfirm: boolean; confirmToken: string | null;
}
export interface DataMessage { id: number; role: 'user' | 'assistant' | 'system'; text: string; query: string | null; history_id: number | null; created_at: string }
export interface Conversation { id: number; source_ref: string; title: string; session_id: string | null; created_at: string; updated_at: string }
export interface ConversationDetail extends Conversation { messages: DataMessage[]; busy: boolean }
export interface HistoryRow {
  id: number; source_ref: string; query: string; kind: 'read' | 'write'; status: 'ok' | 'error' | 'refused'; row_count: number | null; truncated: number | null;
  ms: number | null; error: string | null; by_agent: number; created_at: string; conversation_id: number | null;
}
export interface RunResponse { historyId: number; result: import('../../../server/data/types.ts').QueryResult; guard: Guard }

export const ENV_TONE: Record<string, [string, string]> = {
  prod: ['rgba(242,107,107,.12)', '#F59A9A'], sandbox: ['rgba(142,149,255,.12)', '#AEB3FF'], local: ['rgba(180,180,188,.08)', '#B4B4BC'],
};
export const ENV_LABEL: Record<string, string> = { prod: 'Prod', sandbox: 'Sandbox', local: 'Local' };

export const chipStyle = (bg: string, fg: string, weight = 500): CSSProperties => ({
  height: 22, padding: '0 9px', borderRadius: 999, fontSize: 12, lineHeight: '22px', fontWeight: weight, background: bg, color: fg, whiteSpace: 'nowrap', display: 'inline-block',
});
export const greyChip = chipStyle('rgba(180,180,188,.08)', 'var(--t2)', 400);

export function EnvChip({ env }: { env: string }) {
  const [bg, fg] = ENV_TONE[env] ?? ENV_TONE.local;
  return <span style={chipStyle(bg, fg)}>{ENV_LABEL[env] ?? env}</span>;
}

export const accessLabel = (s: Pick<SourceView, 'env' | 'type'>) =>
  s.env === 'prod' ? (s.type === 'redis' ? 'Read commands only' : 'Read-only') : 'Read & write (confirm each)';

export function LockIcon() {
  return <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>;
}

export const fmtMs = (ms: number | null | undefined) => (ms == null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);
export const fmtCount = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('en-IN'));

export async function copyText(t: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(t); return true; } catch { return false; }
}

/** Removes the last fenced query block from Claude's text (it is shown as a query card instead). */
export function withoutQueryBlock(text: string, query: string | null): string {
  if (!query) return text;
  const fences = [...text.matchAll(/```[A-Za-z0-9_-]*[^\n]*\n([\s\S]*?)```/g)];
  for (let i = fences.length - 1; i >= 0; i--) {
    const m = fences[i];
    if (m[1].trim() === query.trim()) return (text.slice(0, m.index) + text.slice(m.index! + m[0].length)).replace(/\n{3,}/g, '\n\n').trim();
  }
  return text;
}

export const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
