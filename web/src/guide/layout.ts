// Layered layout for the issue state machine (generated from server/states.ts at runtime).
// Back edges are found with a DFS from the first state and ignored for ranking; each node's rank is the
// longest forward path to it. Pure: tested in tests/guide.test.ts.

export interface LayoutNode { id: string; rank: number; order: number; x: number; y: number }
export interface LayoutEdge { from: string; to: string; back: boolean }

export function layered(states: string[], transitions: { from: string; to: string }[], opts = { colW: 172, rowH: 78, padX: 80, padY: 56 }) {
  const out = new Map<string, string[]>(states.map((s) => [s, []]));
  for (const t of transitions) out.get(t.from)?.push(t.to);
  const back = new Set<string>();
  const state = new Map<string, 0 | 1 | 2>(); // 0 new, 1 on stack, 2 done
  const dfs = (u: string) => {
    state.set(u, 1);
    for (const v of out.get(u) ?? []) {
      const s = state.get(v) ?? 0;
      if (s === 1) back.add(`${u}>${v}`);
      else if (s === 0) dfs(v);
    }
    state.set(u, 2);
  };
  for (const s of states) if (!state.get(s)) dfs(s);

  const edges: LayoutEdge[] = transitions.map((t) => ({ ...t, back: back.has(`${t.from}>${t.to}`) || t.from === t.to }));
  const rank = new Map<string, number>(states.map((s) => [s, 0]));
  // Longest path over forward edges (|V| relaxation rounds is plenty for a DAG this size).
  for (let k = 0; k < states.length; k++) {
    for (const e of edges) if (!e.back) rank.set(e.to, Math.max(rank.get(e.to)!, rank.get(e.from)! + 1));
  }
  const cols = new Map<number, string[]>();
  for (const s of states) { const r = rank.get(s)!; cols.set(r, [...(cols.get(r) ?? []), s]); }
  const maxRows = Math.max(...[...cols.values()].map((c) => c.length));
  const nodes: LayoutNode[] = [];
  for (const [r, ids] of cols) {
    const offset = ((maxRows - ids.length) * opts.rowH) / 2;
    ids.forEach((id, order) => nodes.push({ id, rank: r, order, x: opts.padX + r * opts.colW, y: opts.padY + offset + order * opts.rowH }));
  }
  const width = opts.padX * 2 + (Math.max(...nodes.map((n) => n.rank)) * opts.colW);
  const height = opts.padY * 2 + (maxRows - 1) * opts.rowH;
  return { nodes, edges, width, height };
}
