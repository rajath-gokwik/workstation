// Reads an interactive Claude Code session's transcript (~/.claude/projects/<project>/<session id>.jsonl) into the
// console's rendering items: Rajath's prompts, Claude's text, ⏺ tool rows with their results. Incremental: only
// the bytes added since the last read are parsed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type TItem =
  | { k: 'user'; text: string; at: string | null }
  | { k: 'note'; text: string; at: string | null }
  | { k: 'text'; text: string; at: string | null }
  | { k: 'tool'; id: string; name: string; input: string; status: 'running' | 'ok' | 'error'; result?: string; startedAt: number; endedAt?: number };

const MAX_FIELD = 6000;
const clip = (s: string) => (s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}\n… (${s.length - MAX_FIELD} more characters)` : s);

let projectsRoot = path.join(os.homedir(), '.claude', 'projects');
/** Tests point this at a temp folder. */
export function setProjectsRoot(p: string | null): void { projectsRoot = p ?? path.join(os.homedir(), '.claude', 'projects'); }
export function getProjectsRoot(): string { return projectsRoot; }

/** Claude Code's project folder name for a cwd: every non-alphanumeric character becomes "-". */
export const projectDirName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isSessionId = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);

/** Where the transcript of `sessionId` started in `cwd` lives; falls back to a scan (cwd encodings change). */
export function findTranscript(sessionId: string, cwd?: string | null): string | null {
  if (!isSessionId(sessionId)) return null;
  if (cwd) {
    const p = path.join(projectsRoot, projectDirName(cwd), `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projectsRoot); } catch { return null; }
  for (const d of dirs) {
    const p = path.join(projectsRoot, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

type Block = { type?: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };
type Line = { type?: string; isSidechain?: boolean; isMeta?: boolean; isCompactSummary?: boolean; timestamp?: string; message?: { role?: string; content?: string | Block[] } };

/** Text a person typed (not tool results, command chrome or injected reminders). */
function promptText(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  if (/^<(command-name|command-message|command-args|local-command-stdout|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>/.test(t)) return null;
  if (t.startsWith('Caveat: The messages below were generated')) return null;
  // A compaction's summary is Claude Code's, not his (PM #37: a stopped session showed it as his last message).
  if (t.startsWith('This session is being continued from a previous conversation')) return null;
  return t;
}

/** Claude Code's own markers ("[Request interrupted by user…]") are notes, not something Rajath typed. */
function noteText(t: string): string | null {
  const m = /^\[(Request interrupted[^\]]*)\]$/.exec(t.trim());
  return m ? m[1] : null;
}

function resultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b: Block) => (b?.type === 'text' ? b.text ?? '' : b?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
  return '';
}

export class TranscriptState {
  items: TItem[] = [];
  private tools = new Map<string, number>();
  offset = 0;
  /** Absolute paths Claude wrote or edited, in order. */
  files: string[] = [];

  /** Complete lines only (the caller keeps a partial last line for the next read). */
  feed(chunk: string): void {
    for (const l of chunk.split('\n')) if (l.trim()) this.line(l);
  }

  private line(raw: string): void {
    let o: Line;
    try { o = JSON.parse(raw) as Line; } catch { return; }
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || !o.message) return;
    const at = o.timestamp ?? null;
    const ms = at ? Date.parse(at) || Date.now() : Date.now();
    const content = o.message.content;
    if (o.type === 'user') {
      if (typeof content === 'string') {
        const t = o.isMeta || o.isCompactSummary ? null : promptText(content);
        if (t && noteText(t)) this.items.push({ k: 'note', text: noteText(t)!, at });
        else if (t) this.items.push({ k: 'user', text: clip(t), at });
        return;
      }
      for (const b of content ?? []) {
        if (b.type === 'tool_result' && b.tool_use_id) {
          const i = this.tools.get(b.tool_use_id);
          const it = i === undefined ? null : this.items[i];
          if (it && it.k === 'tool') { it.status = b.is_error ? 'error' : 'ok'; it.result = clip(resultText(b.content)); it.endedAt = ms; }
        } else if (b.type === 'text' && !o.isMeta && !o.isCompactSummary) {
          const t = promptText(b.text ?? '');
          if (t && noteText(t)) this.items.push({ k: 'note', text: noteText(t)!, at });
          else if (t) this.items.push({ k: 'user', text: clip(t), at });
        }
      }
      return;
    }
    for (const b of Array.isArray(content) ? content : []) {
      if (b.type === 'text' && b.text?.trim()) this.items.push({ k: 'text', text: clip(b.text), at });
      else if (b.type === 'tool_use' && b.id && b.name) {
        const input = b.input ?? {};
        this.tools.set(b.id, this.items.length);
        this.items.push({ k: 'tool', id: b.id, name: b.name, input: clip(JSON.stringify(input)), status: 'running', startedAt: ms });
        const fp = (input as { file_path?: unknown }).file_path;
        if ((b.name === 'Write' || b.name === 'Edit' || b.name === 'MultiEdit') && typeof fp === 'string' && !this.files.includes(fp)) this.files.push(fp);
      }
    }
  }
}

const cache = new Map<string, TranscriptState>();

/** The parsed transcript, reading only what was appended since last time. */
export function readTranscript(file: string): TranscriptState {
  let st = cache.get(file);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return st ?? new TranscriptState(); }
  if (!st || size < st.offset) { st = new TranscriptState(); cache.set(file, st); }
  if (size > st.offset) {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(size - st.offset);
      fs.readSync(fd, buf, 0, buf.length, st.offset);
      // Up to the last newline: a line still being written (or a split UTF-8 character) waits for the next read.
      const end = buf.lastIndexOf(10);
      if (end >= 0) { st.offset += end + 1; st.feed(buf.subarray(0, end).toString('utf8')); }
    } finally { fs.closeSync(fd); }
  }
  return st;
}

/** Where the session's KwikScout investigation stands, from its own kwik-ops calls (search/list results ignored). */
export interface KwikStage { stage: 'none' | 'reserved' | 'recorded' | 'graded'; label: string | null; verdict: string | null; grade: string | null }

const INV = /INV-\d{4}-\d{2}-\d{2}-\d{3,}/;
const RANK = { none: 0, reserved: 1, recorded: 2, graded: 3 } as const;

export function kwikStage(items: TItem[]): KwikStage {
  const out: KwikStage = { stage: 'none', label: null, verdict: null, grade: null };
  for (const it of items) {
    // #103: its owner resumed the record for another round; it's open again, nothing to grade until they record it.
    if (it.k === 'tool' && it.status !== 'ok' && it.name.endsWith('kwik-ops__grade_investigation') && /in progress: it can be graded once it is recorded/.test(it.result ?? '')) { out.stage = 'reserved'; continue; }
    if (it.k !== 'tool' || it.status !== 'ok' || !it.name.includes('kwik-ops__')) continue;
    const tool = it.name.split('__').pop()!;
    let stage: KwikStage['stage'] | null = tool === 'reserve_investigation' || tool === 'resume_investigation' ? 'reserved'
      : tool === 'record_investigation' ? 'recorded' : tool === 'grade_investigation' ? 'graded' : null;
    // #83: an earlier recorded record this session looked up is its record (an event answered before, picked up again).
    if (tool === 'get_investigation') {
      let r: { status?: string; verdict?: string; verdict_grade?: string | null } = {};
      try { r = JSON.parse(it.result ?? '{}'); } catch { /* not JSON */ }
      if (r.status !== 'recorded' && r.status !== 'graded') continue;
      stage = r.verdict_grade ? 'graded' : 'recorded';
      out.verdict = r.verdict ?? out.verdict;
      out.grade = r.verdict_grade ?? out.grade;
    }
    if (!stage) continue;
    const label = (it.result ?? '').match(INV)?.[0] ?? it.input.match(INV)?.[0] ?? null;
    if (label) out.label = label;
    if (RANK[stage] >= RANK[out.stage]) out.stage = stage;
    if (stage === 'recorded') { try { out.verdict = (JSON.parse(it.input) as { verdict?: string }).verdict ?? out.verdict; } catch { /* clipped input */ } }
    if (stage === 'graded') { try { out.grade = (JSON.parse(it.result ?? '{}') as { verdict_grade?: string }).verdict_grade ?? out.grade; } catch { /* not JSON */ } }
  }
  return out;
}

/** Upgrades a stage to graded when another session (the one that took the issue over) graded this same INV record. */
export function withGradesFrom(own: KwikStage, items: TItem[]): KwikStage {
  if (!own.label || own.stage === 'graded') return own;
  for (const it of items) {
    if (it.k !== 'tool' || it.status !== 'ok' || !it.name.endsWith('kwik-ops__grade_investigation')) continue;
    if ((it.input.match(INV)?.[0] ?? (it.result ?? '').match(INV)?.[0]) !== own.label) continue;
    let grade: string | null = null;
    try { grade = (JSON.parse(it.result ?? '{}') as { verdict_grade?: string }).verdict_grade ?? null; } catch { /* not JSON */ }
    return { ...own, stage: 'graded', grade: grade ?? own.grade };
  }
  return own;
}

/** Tokens in the conversation's context as of its last reply (input + cache read + cache write), from the file's tail. */
export function contextTokens(file: string): number {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"')) continue;
      try {
        const u = (JSON.parse(lines[i]) as { message?: { usage?: Record<string, number> } }).message?.usage;
        if (u) return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      } catch { /* a line cut at the window's start */ }
    }
  } catch { /* no transcript */ } finally { if (fd != null) fs.closeSync(fd); }
  return 0;
}
