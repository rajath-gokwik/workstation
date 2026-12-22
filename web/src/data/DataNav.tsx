// Data sources for the Data page and the ⌘K data entries.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, subscribe } from '../api.ts';
import { registerPaletteSource } from '../palette/registry.ts';
import { go } from '../ui.tsx';
import { TYPE_LABEL, type SourcesResponse } from './shared.tsx';

/** Route under #/data/…: "", "new", "<ref>" or "<ref>/edit". */
export type DataPath = string;

export function useSources() {
  const [data, setData] = useState<SourcesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<SourcesResponse>('GET', '/api/data/sources').then((d) => { setData(d); setError(null); }, (e) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => subscribe((e) => { if (e.type === 'data' && e.what === 'sources') void load(); }), [load]);
  return { data, error, reload: load };
}

/** Always mounted: ⌘K open a source, add a source, start a new query (the source page picks up `oc:data-new-query`). */
export function useDataPalette(data: SourcesResponse | null) {
  const latest = useRef(data);
  latest.current = data;
  useEffect(() => registerPaletteSource('data', () => [
    { id: 'a:data-add', group: 'Actions', title: 'Add a data source', sub: 'Postgres, MySQL, Redis, ClickHouse, MongoDB, Trino, SQLite', keywords: 'database db new', run: () => go('/data/new') },
    ...(latest.current?.sources ?? []).flatMap((s) => [
      { id: `d:${s.ref}`, group: 'Data' as const, title: s.name, sub: `${TYPE_LABEL[s.type]} · ${s.env}`, keywords: `${s.type ?? ''} database`, run: () => go(`/data/${s.ref}`) },
      { id: `d:${s.ref}:new`, group: 'Data' as const, title: `New query in ${s.name}`, sub: 'Describe what you want in plain English', keywords: 'sql query conversation', run: () => {
        (window as { __ocNewQuery?: string }).__ocNewQuery = s.ref;
        go(`/data/${s.ref}`);
        window.dispatchEvent(new CustomEvent('oc:data-new-query', { detail: s.ref }));
      } },
    ]),
  ]), []);
}
