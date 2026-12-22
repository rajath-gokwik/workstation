// Guide data: content from guide/ (markdown + flows JSON) and generated parts, plus the search index
// shared by the Guide's search box and the ⌘K palette.
import { api } from '../api.ts';
import { fuzzy } from '../palette/fuzzy.ts';

export interface GuideItem { id: string; title: string; body: string; meta: Record<string, string[]> }
export interface GuideDoc { file: string; section: string; title: string; intro: string; items: GuideItem[] }
export interface FlowStep { from: string; to: string; label: string; what: string; files?: string[]; failure?: string[]; policy?: string; dashed?: boolean; section?: string; change?: 'added' | 'changed' | 'removed' }
export interface Flow { id: string; name: string; sub: string; summary: string; lanes: string[]; steps: FlowStep[]; explains?: string[] }
export interface Lane { name: string; color: string; what: string }
export interface StateMeta { label: string; meaning: string; ui: string; group: string }
export interface MapNode { id: string; label: string; sub: string; x: number; y: number; what: string; files: string[]; config: string[]; guards: string[]; status?: string; guide?: string }
export interface Message { text: string; kind: string; where: string }

export interface GuideContent {
  docs: GuideDoc[]; flows: Flow[]; lanes: Record<string, Lane>; states: Record<string, StateMeta>;
  map: { nodes: MapNode[]; edges: [string, string, string?][] }; messages: Record<string, Message>;
}
export interface StateGraph { states: string[]; transitions: { from: string; to: string }[] }
export interface GuideStatus { label: string; ok: boolean | null; detail: string; values?: Record<string, unknown> }
export interface Live {
  version: { sha: string | null; date: string | null; branch: string | null }; uptimeSec: number; node: string;
  policy: { status: string; reason: string | null; toolCount: number; checkedAt: string | null }; executorLive: boolean;
  watcher: { on: boolean; banner: string | null; ticking: boolean; lastTickAt: string | null; nextTickAt: string | null };
  usage: { fiveHour: number | null; sevenDay: number | null; consoleShare: number };
  runs: { live: number; byKind: { kind: string; n: number }[] }; investigating: number[];
  connectors: { kwikscout: number; slack: number; atlassian: number; total: number } | null;
  statuses: Record<string, GuideStatus>; lastErrors: { id: number; kind: string; status: string; error: string | null; ended_at: string | null }[];
}

export const SECTIONS = [
  { id: 'overview', title: 'How it works', blurb: 'What Workstation does, in four steps, with a live map of its parts.' },
  { id: 'flows', title: 'Flows', blurb: 'Step-by-step diagrams of the main paths: arrive, investigate, post, wrap up, dev work.' },
  { id: 'states', title: 'Issue states', blurb: 'The issue state machine, generated from the code.' },
  { id: 'troubleshooting', title: 'Troubleshooting', blurb: 'Every banner and error: cause and fix.' },
] as const;
export type SectionId = (typeof SECTIONS)[number]['id'];

let contentCache: GuideContent | null = null;
let inflight: Promise<GuideContent> | null = null;

/** Loads guide content (cached; `fresh` refetches, e.g. when the Guide opens — the files are edited live). */
export function loadContent(fresh = false): Promise<GuideContent> {
  if (contentCache && !fresh) return Promise.resolve(contentCache);
  inflight ??= api<GuideContent>('GET', '/api/guide/content').then((c) => { contentCache = c; return c; }).finally(() => { inflight = null; });
  return inflight;
}
export const cachedContent = () => contentCache;

export const guideHref = (section: string, item?: string, sub?: string | number) => `#/guide/${section}${item ? `/${item}` : ''}${sub != null ? `/${sub}` : ''}`;

// ---- search ----
export interface IndexEntry { key: string; section: SectionId; sectionTitle: string; title: string; text: string; href: string; kind: string }

const plain = (md: string) => md.replace(/```[\s\S]*?```/g, ' ').replace(/[`*_>#[\]()]/g, ' ').replace(/\s+/g, ' ').trim();

export function buildIndex(c: GuideContent, _extra: { states?: StateGraph | null } = {}): IndexEntry[] {
  const out: IndexEntry[] = [];
  const sec = (id: SectionId) => SECTIONS.find((s) => s.id === id)!.title;
  for (const s of SECTIONS) out.push({ key: `s:${s.id}`, section: s.id, sectionTitle: 'Guide', title: s.title, text: s.blurb, href: guideHref(s.id), kind: 'section' });
  for (const d of c.docs) {
    const section = d.section as SectionId;
    if (!SECTIONS.some((s) => s.id === section)) continue;
    for (const it of d.items) {
      const msgs = (it.meta.keys ?? []).map((k) => c.messages[k]?.text ?? '').join(' ');
      out.push({ key: `${section}:${it.id}`, section, sectionTitle: sec(section), title: it.title, text: `${plain(it.body)} ${msgs} ${(it.meta.tags ?? []).join(' ')}`, href: guideHref(section, it.id), kind: section });
    }
  }
  for (const f of c.flows) {
    out.push({ key: `flow:${f.id}`, section: 'flows', sectionTitle: 'Flows', title: f.name, text: `${f.sub} ${f.summary}`, href: guideHref('flows', f.id), kind: 'flow' });
    f.steps.forEach((s, i) => out.push({
      key: `flow:${f.id}:${i}`, section: 'flows', sectionTitle: `Flows › ${f.name}`, title: s.label,
      text: `${plain(s.what)} ${(s.files ?? []).join(' ')} ${(s.failure ?? []).join(' ')} ${s.policy ?? ''}`, href: guideHref('flows', f.id, i + 1), kind: 'step',
    }));
  }
  for (const [id, m] of Object.entries(c.states)) out.push({ key: `state:${id}`, section: 'states', sectionTitle: 'Issue states', title: `${m.label} (${id})`, text: `${m.meaning} ${m.ui}`, href: guideHref('states', id), kind: 'state' });
  for (const n of c.map.nodes) out.push({ key: `node:${n.id}`, section: 'overview', sectionTitle: 'Overview › System map', title: n.label, text: `${n.sub} ${n.what} ${n.files.join(' ')} ${n.guards.join(' ')}`, href: guideHref('overview', n.id), kind: 'node' });
  return out;
}

export interface Hit extends IndexEntry { score: number; snippet: string }

/** All words must appear (title or text); title matches rank higher; falls back to fuzzy titles. */
export function searchIndex(entries: IndexEntry[], query: string, limit = 30): Hit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const hits: Hit[] = [];
  for (const e of entries) {
    const title = e.title.toLowerCase();
    const text = e.text.toLowerCase();
    let score = 0;
    let ok = true;
    for (const t of terms) {
      const ti = title.indexOf(t);
      const xi = text.indexOf(t);
      if (ti === -1 && xi === -1) { ok = false; break; }
      score += ti !== -1 ? (ti === 0 ? 60 : 40) : 10;
    }
    if (!ok) {
      const f = fuzzy(q, e.title);
      if (!f || f.score < 40) continue;
      score = f.score / 10;
    }
    if (title === q) score += 100;
    if (e.kind === 'section') score += 5;
    if (e.kind === 'step') score -= 4;
    hits.push({ ...e, score, snippet: snippet(e.text, terms) });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function snippet(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  const at = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, at - 50);
  return `${start > 0 ? '…' : ''}${text.slice(start, start + 160)}${start + 160 < text.length ? '…' : ''}`;
}
