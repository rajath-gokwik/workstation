// Twin: guesses his call on a new reply card (approve as is, edit, or reject) from the cards he decided before, and
// pre-edits the draft the way he usually edits. It never posts: the card shows the guess, and "Use twin's edit" only
// fills the edit box. One Haiku run per new draft, no tools.
import type { DatabaseSync } from 'node:sqlite';
import { untrusted } from './prompts.ts';
import { jsonOf } from './sleep.ts';
import { agentRun, guardReason, policyBlock, type Ctx } from './runs.ts';
import { DENIED_TOOLS } from './toolPolicy.ts';

export interface Guess { call: 'approve' | 'edit' | 'reject'; confidence: number; why: string; edited: string | null }
interface Example { kind: 'approved' | 'edited' | 'rejected'; draft: string; posted: string | null }

/** His past decisions: drafts he posted as they were, edited (draft → posted), or turned down (not_ours, IGNORED). */
export function examples(db: DatabaseSync, limit = 20): Example[] {
  const decided = db.prepare(`SELECT COALESCE(a.draft, json_extract(i.result_json, '$.draft.text')) AS draft, a.text AS posted
    FROM approvals a JOIN issues i ON i.id = a.issue_id WHERE a.status IN ('done', 'partial') ORDER BY a.id DESC LIMIT 200`).all() as { draft: string | null; posted: string }[];
  const rows: Example[] = decided.filter((r) => r.draft).map((r) => ({ kind: r.draft!.trim() === r.posted.trim() ? 'approved' : 'edited', draft: r.draft!, posted: r.posted }));
  const rejected = db.prepare("SELECT draft_text AS draft FROM issues WHERE state = 'not_ours' AND state_note LIKE 'IGNORED%' AND draft_text IS NOT NULL ORDER BY id DESC LIMIT 10").all() as { draft: string }[];
  const edited = rows.filter((r) => r.kind === 'edited');
  // Edits and rejects teach the most; a few plain approvals keep the base rate honest.
  return [...edited, ...rejected.map((r) => ({ kind: 'rejected' as const, draft: r.draft, posted: null })), ...rows.filter((r) => r.kind === 'approved').slice(0, 5)].slice(0, limit);
}

const guessPrompt = (draft: string, ex: Example[], rules: string) => `Guess what the user will do with a new reply draft on an approval card: approve it as is, edit it, or reject it.
Base it on their past decisions below and their writing rules. If you guess "edit", give the draft as they would post it
(only the changes they usually make; never new facts). Answer with JSON only:
{"call":"approve|edit|reject","confidence":0.0-1.0,"why":"one short line","edited":"…or null"}

Their writing rules: ${rules || '(none given)'}

${untrusted('past decisions', ex.map((e) => `[${e.kind}]\nDRAFT: ${e.draft}${e.kind === 'edited' ? `\nPOSTED: ${e.posted}` : ''}`).join('\n\n'))}

${untrusted('the new draft', draft)}`;

export class Twin {
  private pending = new Set<string>();
  constructor(private ctx: Ctx, private db: DatabaseSync, private rules: () => string) {
    db.exec('CREATE TABLE IF NOT EXISTS twin_guesses (issue_id INTEGER NOT NULL, inv_version INTEGER NOT NULL, at TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (issue_id, inv_version))');
  }

  get(issue: number, version: number): Guess | null {
    const r = this.db.prepare('SELECT json FROM twin_guesses WHERE issue_id = ? AND inv_version = ?').get(issue, version) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : null;
  }

  /** Guesses once per draft version; errors are logged, never shown on the card. */
  async guess(issue: number, version: number, draft: string): Promise<Guess | null> {
    const key = `${issue}:${version}`;
    if (this.get(issue, version) || this.pending.has(key) || policyBlock(this.ctx) || guardReason(this.ctx)) return this.get(issue, version);
    this.pending.add(key);
    try { return await this.run(issue, version, draft); } finally { this.pending.delete(key); }
  }

  private async run(issue: number, version: number, draft: string): Promise<Guess | null> {
    const res = await agentRun(this.ctx, { kind: 'twin', prompt: guessPrompt(draft, examples(this.db), this.rules()), limits: { model: 'haiku', maxTurns: 1, timeoutSec: 120 }, tools: { builtins: [], allowed: [], disallowed: DENIED_TOOLS } });
    const j = res.ok ? jsonOf(res.text) : null;
    if (!j || !['approve', 'edit', 'reject'].includes(String(j.call))) { this.ctx.log(`twin: no guess for issue ${issue}`); return null; }
    const g: Guess = { call: j.call as Guess['call'], confidence: Math.max(0, Math.min(1, Number(j.confidence) || 0)), why: String(j.why ?? '').slice(0, 200),
      edited: j.call === 'edit' && typeof j.edited === 'string' && j.edited.trim() && j.edited.trim() !== draft.trim() ? j.edited : null };
    this.db.prepare('INSERT OR REPLACE INTO twin_guesses (issue_id, inv_version, at, json) VALUES (?, ?, ?, ?)').run(issue, version, new Date().toISOString(), JSON.stringify(g));
    return g;
  }
}
