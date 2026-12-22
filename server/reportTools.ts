// Report-building tools for an issue's Ask chat, run by the console so rows never pass through the conversation:
// - saveQuery: one KwikScout read query (an exact-call helper run, only kwik-db run_query allowed) → rows written to a
//   CSV in the issue's reports folder (append for paged queries; KwikScout caps each query at 500 rows).
// - joinFiles: join two of those CSVs on a column (KwikScout allows no SQL JOINs), many matches collected as a list.
// - summarizeFile: counts (and sums) per value of a column, top N — the numbers a summary needs.
import fs from 'node:fs';
import path from 'node:path';
import { runExactCall } from './executor.ts';
import { ensureReportsDir, reportsDir } from './reports.ts';
import type { Ctx } from './runs.ts';

export class ReportToolError extends Error {}
/** Tool errors go back to Claude as the tool result (not shown in the UI), so they're not in the messages registry. */
const toolErr = (m: string) => new ReportToolError(m);
export const ROW_CAP = 500;
const RUN_QUERY = 'mcp__plugin_kwikscout_kwik-db__run_query';
/**
 * The helper run's MCP output limit. Claude Code cuts (or swaps for a saved-file pointer) any MCP result over
 * MAX_MCP_OUTPUT_TOKENS, 25,000 by default — about 170–200 order rows — so a 500-row page never reached the CSV
 * (feedback #14). The rows only pass through this one-call helper run, never the Ask conversation. Kept well
 * inside the helper model's context window: 500 wide rows are roughly 50–125k tokens.
 */
export const QUERY_OUTPUT_TOKENS = 150_000;
const LIST_SEP = '; ';
type Row = Record<string, string>;

// ---- CSV ----
const cell = (v: unknown): string => {
  const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export function toCsv(header: string[], rows: Row[], withHeader = true): string {
  const lines = rows.map((r) => header.map((h) => cell(r[h])).join(','));
  return (withHeader ? [header.join(','), ...lines] : lines).join('\n') + (rows.length || withHeader ? '\n' : '');
}

/** RFC 4180 parse: header row + records. */
export function parseCsv(text: string): { header: string[]; rows: Row[] } {
  const recs: string[][] = [];
  let rec: string[] = [];
  let f = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { rec.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      rec.push(f); f = ''; recs.push(rec); rec = [];
    } else f += c;
  }
  if (f || rec.length) { rec.push(f); recs.push(rec); }
  const [header = [], ...body] = recs.filter((r) => !(r.length === 1 && r[0] === ''));
  return { header, rows: body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))) };
}

// ---- files ----
function csvPath(ctx: Ctx, issueId: number, name: unknown, mustExist: boolean): string {
  if (typeof name !== 'string' || !/^[\w][\w .()-]{0,120}\.csv$/.test(name) || name.includes('..')) throw toolErr('file must be a plain name ending in .csv, e.g. refunds.csv');
  const p = path.join(ensureReportsDir(reportsDir(ctx.dataDir, issueId)), name);
  if (mustExist) {
    let ok = false;
    try { ok = fs.lstatSync(p).isFile(); } catch { /* missing */ }
    if (!ok) throw toolErr(`${name} isn't in this issue's reports folder`);
  }
  return p;
}
const readCsv = (p: string) => parseCsv(fs.readFileSync(p, 'utf8'));

/** Rows from a kwik-db run_query tool result: a JSON array of objects (as text content). */
export function rowsFromResult(content: unknown): Row[] {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('') : '';
  let j: unknown;
  try { j = JSON.parse(text); } catch {
    if (/exceeds maximum allowed tokens|saved to(?: a)? file|output (?:was )?(?:too large|truncated)/i.test(text)) {
      throw toolErr(`the query result was too large to pass through in one call (${text.length} characters back): select fewer columns or page in smaller id ranges. Detail: ${text.slice(0, 200)}`);
    }
    throw toolErr(`the query didn't return rows: ${text.slice(0, 300)}`);
  }
  if (!Array.isArray(j)) throw toolErr(`the query didn't return rows: ${text.slice(0, 300)}`);
  return j.map((r) => Object.fromEntries(Object.entries((r ?? {}) as Record<string, unknown>).map(([k, v]) => [k, v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)])));
}

/** Writes (or appends) rows to a CSV. Appending keeps the existing header; a column it doesn't have is refused. */
export function writeRows(p: string, rows: Row[], append: boolean): { header: string[]; total: number } {
  const exists = fs.existsSync(p);
  if (append && exists) {
    const { header, rows: old } = readCsv(p);
    const extra = [...new Set(rows.flatMap(Object.keys))].filter((k) => !header.includes(k));
    if (extra.length) throw toolErr(`appended rows have columns the file doesn't (${extra.join(', ')}): select the same columns`);
    fs.appendFileSync(p, toCsv(header, rows, false));
    return { header, total: old.length + rows.length };
  }
  const header = [...new Set(rows.flatMap(Object.keys))];
  fs.writeFileSync(p, toCsv(header, rows), { mode: 0o600 });
  return { header, total: rows.length };
}

// ---- tools ----
export interface SaveQueryArgs { source?: unknown; sql?: unknown; find?: unknown; file?: unknown; append?: unknown }

export async function saveQuery(ctx: Ctx, issueId: number, a: SaveQueryArgs) {
  if (typeof a.source !== 'string' || !a.source) throw toolErr('give the KwikScout source name (list_datasources)');
  const hasSql = typeof a.sql === 'string' && a.sql.trim() !== '';
  const hasFind = a.find != null && typeof a.find === 'object';
  if (hasSql === hasFind) throw toolErr('give exactly one of sql (postgres/trino) or find (mongo)');
  const p = csvPath(ctx, issueId, a.file, false);
  const input: Record<string, unknown> = { source: a.source, ...(hasSql ? { sql: (a.sql as string).trim() } : { find: a.find }) };
  const r = await runExactCall(ctx, issueId, RUN_QUERY, input, { env: { MAX_MCP_OUTPUT_TOKENS: String(QUERY_OUTPUT_TOKENS) } });
  if (!r.ok) throw toolErr(r.detail.replace(/^tool error: /, 'query refused: '));
  const rows = rowsFromResult(r.content);
  const { header, total } = writeRows(p, rows, a.append === true);
  return {
    file: path.basename(p), rows_written: rows.length, total_rows_in_file: total, columns: header,
    capped: rows.length >= ROW_CAP, preview: rows.slice(0, 3),
    ...(rows.length >= ROW_CAP ? { note: `Hit the ${ROW_CAP}-row cap: there are probably more. Query the rest in narrower windows with append: true.` } : {}),
  };
}

export interface JoinArgs { left?: unknown; right?: unknown; left_on?: unknown; right_on?: unknown; columns?: unknown; out?: unknown }

/** Left join: every left row once; matching right rows' chosen columns added (several matches → distinct values as a list). */
export function joinFiles(ctx: Ctx, issueId: number, a: JoinArgs) {
  const L = readCsv(csvPath(ctx, issueId, a.left, true));
  const R = readCsv(csvPath(ctx, issueId, a.right, true));
  const lk = String(a.left_on ?? ''), rk = String(a.right_on ?? '');
  if (!L.header.includes(lk)) throw toolErr(`${String(a.left)} has no column ${lk} (it has: ${L.header.join(', ')})`);
  if (!R.header.includes(rk)) throw toolErr(`${String(a.right)} has no column ${rk} (it has: ${R.header.join(', ')})`);
  const cols = Array.isArray(a.columns) && a.columns.length ? a.columns.map(String) : R.header.filter((h) => h !== rk);
  const missing = cols.filter((c) => !R.header.includes(c));
  if (missing.length) throw toolErr(`${String(a.right)} has no column ${missing.join(', ')}`);
  const index = new Map<string, Row[]>();
  for (const r of R.rows) { const k = r[rk].trim(); if (!index.has(k)) index.set(k, []); index.get(k)!.push(r); }
  let matched = 0;
  const outCols = cols.map((c) => (L.header.includes(c) ? `${c}_2` : c));
  const rows = L.rows.map((l) => {
    const m = index.get(l[lk].trim()) ?? [];
    if (m.length) matched++;
    const add = Object.fromEntries(cols.map((c, i) => [outCols[i], [...new Set(m.map((x) => x[c]).filter(Boolean))].join(LIST_SEP)]));
    return { ...l, ...add };
  });
  const out = csvPath(ctx, issueId, a.out, false);
  const header = [...L.header, ...outCols];
  fs.writeFileSync(out, toCsv(header, rows), { mode: 0o600 });
  return { file: path.basename(out), rows: rows.length, matched, unmatched: rows.length - matched, columns: header };
}

export interface SummarizeArgs { file?: unknown; group_by?: unknown; sum?: unknown; split_lists?: unknown; top?: unknown; where_column?: unknown; where_equals?: unknown }

/** Count (and optionally sum a numeric column) per value of group_by, top N by count. */
export function summarizeFile(ctx: Ctx, issueId: number, a: SummarizeArgs) {
  const { header, rows } = readCsv(csvPath(ctx, issueId, a.file, true));
  const g = String(a.group_by ?? '');
  if (!header.includes(g)) throw toolErr(`${String(a.file)} has no column ${g} (it has: ${header.join(', ')})`);
  const sumCol = typeof a.sum === 'string' && a.sum ? a.sum : null;
  if (sumCol && !header.includes(sumCol)) throw toolErr(`${String(a.file)} has no column ${sumCol}`);
  const wc = typeof a.where_column === 'string' && a.where_column ? a.where_column : null;
  if (wc && !header.includes(wc)) throw toolErr(`${String(a.file)} has no column ${wc}`);
  const top = Math.min(Math.max(Number(a.top) || 20, 1), 100);
  const groups = new Map<string, { count: number; sum: number }>();
  let considered = 0;
  for (const r of rows) {
    if (wc && r[wc] !== String(a.where_equals ?? '')) continue;
    considered++;
    const values = a.split_lists === true ? r[g].split(LIST_SEP).map((v) => v.trim()).filter(Boolean) : [r[g]];
    for (const v of values.length ? values : ['']) {
      const e = groups.get(v) ?? { count: 0, sum: 0 };
      e.count++;
      if (sumCol) e.sum += Number(r[sumCol]) || 0;
      groups.set(v, e);
    }
  }
  const all = [...groups.entries()].sort((x, y) => y[1].count - x[1].count);
  return {
    file: String(a.file), rows_considered: considered, distinct_values: all.length,
    top: all.slice(0, top).map(([value, e]) => ({ value: value || '(empty)', count: e.count, ...(sumCol ? { sum: Math.round(e.sum * 100) / 100 } : {}) })),
  };
}
