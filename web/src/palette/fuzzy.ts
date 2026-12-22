// Fuzzy matching for the ⌘K palette and Guide search. Pure functions (tested in tests/palette.test.ts).

export interface Match { score: number; positions: number[] }

const isBoundary = (s: string, i: number) => i === 0 || /[\s\-_/.:·(#]/.test(s[i - 1]) || (s[i - 1] === s[i - 1].toLowerCase() && s[i] !== s[i].toLowerCase());

/**
 * Subsequence match of `query` in `text` (case-insensitive). Higher is better; null = no match.
 * Rewards: contiguous runs, matches at word starts, a prefix match, an exact substring; penalises gaps and length.
 */
export function fuzzy(query: string, text: string): Match | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, positions: [] };
  const t = text.toLowerCase();
  const sub = t.indexOf(q);
  if (sub !== -1) {
    const positions = Array.from({ length: q.length }, (_, i) => sub + i);
    return { score: 1000 + (sub === 0 ? 400 : isBoundary(text, sub) ? 200 : 0) - text.length * 0.5, positions };
  }
  // Greedy left-to-right, preferring word-boundary hits.
  const positions: number[] = [];
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    if (ch === ' ') continue;
    let found = -1;
    for (let j = ti; j < t.length; j++) {
      if (t[j] !== ch) continue;
      if (found === -1) found = j;
      if (isBoundary(text, j) || j === prev + 1) { found = j; break; }
    }
    if (found === -1) return null;
    score += 10;
    if (found === prev + 1) score += 15;
    if (isBoundary(text, found)) score += 20;
    score -= Math.min(found - ti, 10);
    positions.push(found);
    prev = found;
    ti = found + 1;
  }
  return { score: score - text.length * 0.2, positions };
}

export interface Searchable { title: string; sub?: string; keywords?: string }

/** Best-first items that match, scoring the title above sub/keywords. */
export function rank<T extends Searchable>(items: T[], query: string, limit = 50): (T & { match: Match })[] {
  if (!query.trim()) return items.slice(0, limit).map((i) => ({ ...i, match: { score: 0, positions: [] } }));
  const out: (T & { match: Match })[] = [];
  for (const it of items) {
    const m = fuzzy(query, it.title);
    const extra = !m ? fuzzy(query, `${it.sub ?? ''} ${it.keywords ?? ''}`) : null;
    if (m) out.push({ ...it, match: m });
    else if (extra) out.push({ ...it, match: { score: extra.score * 0.5 - 50, positions: [] } });
  }
  return out.sort((a, b) => b.match.score - a.match.score).slice(0, limit);
}
