// Query result grid: sortable columns, click a cell to copy it, CSV export, row count / time, "Ask Claude about these
// results" (the server masks personal data before Claude sees anything).
import { useMemo, useState } from 'react';
import { copyText, fmtCount, fmtMs, type QueryResult } from './shared.tsx';

const isNum = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && v !== '' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 16);
const show = (v: unknown) => (v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v));

export function toCsv(r: Pick<QueryResult, 'columns' | 'rows'>): string {
  const esc = (v: unknown) => {
    const s = show(v) ?? '';
    return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s;
  };
  return [r.columns.map(esc).join(','), ...r.rows.map((row) => row.map(esc).join(','))].join('\r\n') + '\r\n';
}

export function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (isNum(a) && isNum(b)) return Number(a) - Number(b);
  return String(show(a)).localeCompare(String(show(b)), undefined, { numeric: true });
}

export function ResultGrid({ r, sourceName, onAsk, askDisabled }: { r: QueryResult; sourceName: string; onAsk?: () => void; askDisabled?: string | null }) {
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const numCols = useMemo(() => r.columns.map((_, i) => r.rows.length > 0 && r.rows.every((row) => row[i] == null || isNum(row[i]))), [r]);
  const rows = useMemo(() => {
    if (!sort) return r.rows;
    return [...r.rows].sort((a, b) => compare(a[sort.col], b[sort.col]) * sort.dir);
  }, [r.rows, sort]);

  const flip = (i: number) => setSort((s) => (s?.col === i ? (s.dir === 1 ? { col: i, dir: -1 } : null) : { col: i, dir: 1 }));
  const copyCell = async (key: string, v: unknown) => {
    if (await copyText(show(v) ?? 'NULL')) { setCopied(key); setTimeout(() => setCopied((c) => (c === key ? null : c)), 900); }
  };
  const exportCsv = () => {
    const blob = new Blob([toCsv({ columns: r.columns, rows })], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${sourceName.replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase()}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const meta = [
    r.affected != null && r.columns.length <= 1 ? `${fmtCount(r.affected)} row(s) changed` : `${fmtCount(r.rowCount)} row${r.rowCount === 1 ? '' : 's'}${r.truncated ? ` (capped — more exist)` : ''}`,
    fmtMs(r.ms),
    ...(r.notes ?? []),
  ].filter(Boolean).join(' · ');

  const linkBtn = { border: 0, background: 'none', padding: 0, fontSize: 12, color: 'var(--t2)', cursor: 'pointer' } as const;

  return (
    <div className="card" style={{ overflow: 'hidden' }}>
      {r.columns.length === 0 ? (
        <div style={{ padding: '14px 16px', fontSize: 13, color: 'var(--t3)' }}>No rows.</div>
      ) : (
        <div style={{ overflow: 'auto', maxHeight: 480 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, lineHeight: '20px' }}>
            <thead>
              <tr>
                {r.columns.map((c, i) => (
                  <th key={i} scope="col" aria-sort={sort?.col === i ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
                    style={{ position: 'sticky', top: 0, background: 'var(--surface-2)', textAlign: numCols[i] ? 'right' : 'left', padding: 0, borderBottom: '1px solid var(--line)', whiteSpace: 'nowrap', zIndex: 1 }}>
                    <button onClick={() => flip(i)} title="Sort"
                      style={{ width: '100%', border: 0, background: 'transparent', cursor: 'pointer', padding: '10px 14px', font: 'inherit', fontSize: 12, fontWeight: 500, color: sort?.col === i ? 'var(--t1)' : 'var(--t3)', textAlign: numCols[i] ? 'right' : 'left' }}>
                      {c}{sort?.col === i ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((v, ci) => {
                    const key = `${ri}:${ci}`;
                    const s = show(v);
                    return (
                      <td key={ci} onClick={() => void copyCell(key, v)} title={copied === key ? 'Copied' : s && s.length > 60 ? s.slice(0, 2000) : 'Click to copy'}
                        style={{ padding: '8px 14px', whiteSpace: 'nowrap', maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', textAlign: numCols[ci] ? 'right' : 'left', cursor: 'copy',
                          borderBottom: ri === rows.length - 1 ? 0 : '1px solid var(--line)', color: s == null ? 'var(--t3)' : 'var(--t1)', fontStyle: s == null ? 'italic' : 'normal',
                          background: copied === key ? 'var(--accent-soft)' : undefined, transition: 'background .2s' }}>
                        {copied === key ? 'Copied' : s ?? 'NULL'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ padding: '10px 14px', borderTop: '1px solid var(--line)', display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 12, color: 'var(--t3)', alignItems: 'center' }}>
        <span>{meta}</span>
        {r.columns.length > 0 && <button style={{ ...linkBtn, marginLeft: 'auto' }} onClick={exportCsv}>Export CSV</button>}
        {onAsk && (
          <button style={{ ...linkBtn, marginLeft: r.columns.length > 0 ? 0 : 'auto' }} onClick={onAsk} disabled={!!askDisabled} title={askDisabled ?? 'Personal data is masked before Claude sees the rows'}>
            Ask Claude about these results
          </button>
        )}
      </div>
    </div>
  );
}
