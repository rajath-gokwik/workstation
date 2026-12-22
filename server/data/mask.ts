// PII masking for anything that goes to Claude (run_readonly_query results, "Ask Claude about these results").
// Results shown to Rajath in the UI are not masked. Masked values become "[masked:ab12]": a short salted hash, so
// Claude can still tell equal values apart without seeing them. The salt is random per server process.
import crypto from 'node:crypto';
import type { QueryResult } from './types.ts';

const SALT = crypto.randomBytes(16);
const tag = (v: string) => crypto.createHmac('sha256', SALT).update(v).digest('hex').slice(0, 4);

/** Column / key names that carry personal data. */
const PII_NAME = /(phone|mobile|msisdn|e_?mail|name|address|addr_?line|street|landmark|pin_?code|zip_?code|postal|dob|birth|aadhaar|aadhar|pan_?(no|number)|gstin|upi_?id|vpa|ip_?addr|lat(itude)?$|lng$|long(itude)?$)/i;
/** Technical columns whose names merely contain "name". */
const TECH_NAME = /^(table|column|schema|index|constraint|type|catalog|database|db|collection|field|key|object|function|routine|relation|sequence|view|trigger|attribute|setting|parameter|event|metric|queue|job|step|file|host)_?name$/i;

export function isPiiColumn(name: string): boolean {
  return PII_NAME.test(name) && !TECH_NAME.test(name);
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// +country code phones, and bare Indian mobiles (10 digits starting 6-9), not inside longer digit runs.
const PHONE = /(?<![\w+])(?:\+\d{1,3}[\s-]?\d[\d\s-]{7,13}\d|(?:\+?91[\s-]?|0)?[6-9]\d{9})(?![\w])/g;

export function maskText(s: string): string {
  return s.replace(EMAIL, (m) => `[email:${tag(m.toLowerCase())}]`).replace(PHONE, (m) => `[phone:${tag(m.replace(/\D/g, '').slice(-10))}]`);
}

function maskedOf(v: unknown): string {
  return `[masked:${tag(typeof v === 'string' ? v : JSON.stringify(v))}]`;
}

/** Masks one value: whole value when its key is personal, else phone/email patterns inside strings and nested objects. */
export function maskValue(key: string | null, v: unknown, depth = 0): unknown {
  if (v === null || v === undefined) return v;
  if (key && isPiiColumn(key)) return maskedOf(v);
  if (typeof v === 'string') {
    // JSON text: mask by key inside it too.
    const t = v.trim();
    if (depth < 8 && (t.startsWith('{') || t.startsWith('[')) && t.length < 200_000) {
      try { return JSON.stringify(maskValue(null, JSON.parse(t), depth + 1)); } catch { /* not JSON */ }
    }
    return maskText(v);
  }
  if (typeof v === 'number' || typeof v === 'bigint') {
    const s = String(v);
    return maskText(s) !== s ? maskText(s) : v;
  }
  if (depth > 16 || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => maskValue(null, x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskValue(k, x, depth + 1)]));
}

export function maskResult(r: QueryResult): QueryResult {
  const piiCols = r.columns.map((c) => isPiiColumn(c));
  return {
    ...r,
    rows: r.rows.map((row) => row.map((v, i) => (piiCols[i] && v !== null && v !== undefined ? maskedOf(v) : maskValue(null, v)))),
    maskedColumns: r.columns.filter((_, i) => piiCols[i]),
  };
}

/** Plain-text table of a (masked) result for a prompt, bounded in size. */
export function resultToText(r: QueryResult, maxRows = 100, maxChars = 20_000): string {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? 'NULL' : typeof v === 'string' ? v : JSON.stringify(v);
    return s.replace(/\s+/g, ' ').slice(0, 200);
  };
  const lines = [r.columns.join('\t'), ...r.rows.slice(0, maxRows).map((row) => row.map(cell).join('\t'))];
  let out = '';
  for (const l of lines) {
    if (out.length + l.length > maxChars) { out += '…(cut)\n'; break; }
    out += l + '\n';
  }
  const shown = Math.min(r.rows.length, maxRows);
  return `${out}(${shown} of ${r.rowCount} row(s)${r.truncated ? ', more rows exist beyond the row cap' : ''}${r.maskedColumns?.length ? `; masked columns: ${r.maskedColumns.join(', ')}` : ''})`;
}
