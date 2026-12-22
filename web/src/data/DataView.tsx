// #/data · #/data/new · #/data/<ref> · #/data/<ref>/edit
import { useEffect } from 'react';
import { DataHome } from './DataHome.tsx';
import { DataSourcePage } from './DataSourcePage.tsx';
import type { SourcesResponse } from './shared.tsx';
import { SourceForm } from './SourceForm.tsx';

export function DataView({ path, onTitle, sources }: { path: string; onTitle: (t: string) => void; sources: SourcesResponse | null }) {
  const [ref, sub] = path.split('/');
  useEffect(() => { window.scrollTo(0, 0); }, [path]);
  useEffect(() => { if (!ref) onTitle('Data'); }, [ref, onTitle]);
  if (!ref) return <DataHome sources={sources} />;
  if (ref === 'new') return <SourceForm key="new" editRef={null} onTitle={onTitle} />;
  if (sub === 'edit') return <SourceForm key={`edit-${ref}`} editRef={ref} onTitle={onTitle} />;
  return <DataSourcePage key={ref} sourceRef={decodeURIComponent(ref)} onTitle={onTitle} />;
}
