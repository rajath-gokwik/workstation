// Guide content: markdown + JSON under guide/ (versioned, editable by the Maintainer terminal), read live.
//
// Markdown files: a front-matter block (--- section/title ---), an optional intro, then items:
//   ## Title {#item-id}
//   keys: banner.watcherPaused, guard.fiveHour      ← optional meta lines right under the heading
//   proof: tests/policy.test.ts › never permits a denied tool
//   Body markdown…
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../paths.ts';

export const GUIDE_DIR = path.join(ROOT, 'guide');

export interface GuideItem { id: string; title: string; body: string; meta: Record<string, string[]> }
export interface GuideDoc { file: string; section: string; title: string; intro: string; items: GuideItem[] }

export interface FlowStep {
  from: string; to: string; label: string; what: string;
  files?: string[]; failure?: string[]; policy?: string; dashed?: boolean;
  /** A grey section heading shown before this step. */
  section?: string;
}
export interface Flow { id: string; name: string; sub: string; summary: string; lanes: string[]; steps: FlowStep[]; explains?: string[] }
export interface Lane { name: string; color: string; what: string }

const META_KEYS = new Set(['keys', 'proof', 'tags', 'see']);
const SECTION_ALIASES: Record<string, string> = { 'how-tos': 'howtos', 'how-to': 'howtos', howto: 'howtos' };

export function parseGuideMarkdown(file: string, text: string): GuideDoc {
  let body = text.replace(/\r\n/g, '\n');
  const front: Record<string, string> = {};
  const fm = body.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    for (const line of fm[1].split('\n')) {
      const m = line.match(/^(\w+):\s*(.*)$/);
      if (m) front[m[1]] = m[2].trim();
    }
    body = body.slice(fm[0].length);
  }
  const section = SECTION_ALIASES[front.section] ?? front.section ?? path.basename(file, '.md');
  // Single-document format (front-matter `id:`): the whole file is one item; its ## headings stay inside it.
  if (front.id) {
    const content = body.replace(/^\s*# [^\n]*\n/, '').trim();
    const files = (front.files ?? '').replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean);
    return { file, section, title: front.title ?? front.id, intro: '', items: [{ id: front.id, title: front.title ?? front.id, body: content, meta: files.length ? { files } : {} }] };
  }
  const parts = body.split(/^## /m);
  const intro = parts[0].trim();
  const items: GuideItem[] = [];
  for (const part of parts.slice(1)) {
    const nl = part.indexOf('\n');
    const head = (nl === -1 ? part : part.slice(0, nl)).trim();
    const hm = head.match(/^(.*?)\s*\{#([a-z0-9-]+)\}\s*$/);
    const title = (hm ? hm[1] : head).trim();
    const id = hm ? hm[2] : title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const lines = (nl === -1 ? '' : part.slice(nl + 1)).split('\n');
    const meta: Record<string, string[]> = {};
    let i = 0;
    while (i < lines.length && !lines[i].trim()) i++;
    for (; i < lines.length; i++) {
      const m = lines[i].match(/^(\w+):\s+(.+)$/);
      if (!m || !META_KEYS.has(m[1])) break;
      const vals = m[1] === 'proof' ? [m[2].trim()] : m[2].split(',').map((s) => s.trim()).filter(Boolean);
      (meta[m[1]] ??= []).push(...vals);
    }
    items.push({ id, title, body: lines.slice(i).join('\n').trim(), meta });
  }
  return { file, section, title: front.title ?? front.section ?? file, intro, items };
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export interface GuideContent {
  docs: GuideDoc[];
  flows: Flow[];
  lanes: Record<string, Lane>;
  states: Record<string, { label: string; meaning: string; ui: string; group: string }>;
  /** Dev task states (server/tasks/states.ts). */
  map: { nodes: MapNode[]; edges: [string, string, string?][] };
}

export interface MapNode { id: string; label: string; sub: string; x: number; y: number; what: string; files: string[]; config: string[]; guards: string[]; status?: string; guide?: string }

/** Loads every guide file from disk (fresh each call: the dev terminal edits them while the server runs). */
export function loadGuide(dir = GUIDE_DIR): GuideContent {
  const docs = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
    .map((f) => parseGuideMarkdown(`guide/${f}`, fs.readFileSync(path.join(dir, f), 'utf8')));
  const flowDir = path.join(dir, 'flows');
  const order = readJson<string[]>(path.join(flowDir, 'order.json'));
  const flows = order.map((id) => readJson<Flow>(path.join(flowDir, `${id}.json`)));
  return {
    docs, flows,
    lanes: readJson(path.join(dir, 'lanes.json')),
    states: readJson(path.join(dir, 'states.json')),
    map: readJson(path.join(dir, 'map.json')),
  };
}

/** Problems with the flow files (unknown lanes, empty steps, missing fields). Empty = valid. */
export function validateFlows(c: Pick<GuideContent, 'flows' | 'lanes'>): string[] {
  const errs: string[] = [];
  const ids = new Set<string>();
  for (const f of c.flows) {
    if (ids.has(f.id)) errs.push(`${f.id}: duplicate flow id`);
    ids.add(f.id);
    if (!f.name || !f.summary) errs.push(`${f.id}: name and summary are required`);
    if (!f.steps?.length) errs.push(`${f.id}: no steps`);
    for (const l of f.lanes) if (!c.lanes[l]) errs.push(`${f.id}: unknown lane ${l}`);
    f.steps?.forEach((s, i) => {
      if (!f.lanes.includes(s.from) || !f.lanes.includes(s.to)) errs.push(`${f.id} step ${i + 1}: lane ${s.from}→${s.to} is not in the flow's lanes`);
      if (!s.label || !s.what) errs.push(`${f.id} step ${i + 1}: label and what are required`);
    });
  }
  return errs;
}
