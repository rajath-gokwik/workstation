// ⌘K palette sources. Other features add entries with one call, e.g. in web/src/sessions/:
//   registerPaletteSource('terminals', () => terminals.map((t) => ({ id: `term:${t.id}`, group: 'Sessions', title: t.name, run: () => go(`/sessions/${t.id}`) })));
// Sources are read each time the palette opens, so they can return live data.

export type PaletteGroup = 'Actions' | 'Issues' | 'Sessions' | 'Data' | 'Guide' | 'Feedback';

export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  title: string;
  sub?: string;
  keywords?: string;
  /** Short hint on the right (e.g. a shortcut). */
  hint?: string;
  run: () => void | Promise<void>;
}

const sources = new Map<string, () => PaletteItem[]>();

export function registerPaletteSource(name: string, fn: () => PaletteItem[]): () => void {
  sources.set(name, fn);
  return () => { sources.delete(name); };
}

export function paletteItems(): PaletteItem[] {
  const out: PaletteItem[] = [];
  for (const fn of sources.values()) {
    try { out.push(...fn()); } catch { /* a broken source must not break the palette */ }
  }
  return out;
}

export const GROUP_ORDER: PaletteGroup[] = ['Actions', 'Issues', 'Sessions', 'Data', 'Guide', 'Feedback'];
