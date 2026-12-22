// ⌘K asks and teaches. Ask: one Haiku run answers a question ("what's stuck since yesterday?") from a snapshot of
// Workstation's issues and sessions (no tools). Remember: "remember …" becomes a proposed skill change on the
// Knowledge page; a Haiku run picks the file and the line it goes after, Accept there writes it.
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { redact } from './feedback/redact.ts';
import { msg } from './messages.ts';
import { untrusted } from './prompts.ts';
import { jsonOf } from './sleep.ts';
import { agentRun, guardReason, policyBlock, type Ctx } from './runs.ts';
import { DENIED_TOOLS, type ToolFlags } from './toolPolicy.ts';

const NO_TOOLS: ToolFlags = { builtins: [], allowed: [], disallowed: DENIED_TOOLS };
const LIMITS = { model: 'haiku', maxTurns: 1, timeoutSec: 90 };

export class Ask {
  constructor(private ctx: Ctx, private db: DatabaseSync, private snapshot: () => Promise<unknown>, private files: () => string[]) {}

  private ready(): void {
    const block = policyBlock(this.ctx) ?? guardReason(this.ctx);
    if (block) throw new Error(block);
  }

  async ask(q: string): Promise<string> {
    if (!q.trim()) throw new Error(msg('ask.empty'));
    this.ready();
    const now = new Date().toISOString();
    const res = await agentRun(this.ctx, { kind: 'ask', limits: LIMITS, tools: NO_TOOLS, prompt: `Answer the user's question about their Workstation from the snapshot below (now: ${now}).
At most 6 short lines; name each item by its key or session name and say how long it has been in that state. If the
snapshot can't answer it, say what it can't see.

Question: ${q.slice(0, 500)}

${untrusted('the snapshot (issues and sessions)', JSON.stringify(await this.snapshot()))}` });
    if (!res.ok || !res.text.trim()) throw new Error(msg('ask.failed', { error: res.error ?? 'no answer' }));
    return res.text.trim();
  }

  /** "remember …" → an open proposal; returns its id and file. */
  async remember(text: string): Promise<{ id: number; target: string }> {
    const said = text.replace(/^\s*remember( that)?[:,]?\s*/i, '').trim();
    if (!said) throw new Error(msg('ask.empty'));
    this.ready();
    const files = this.files();
    const outline = files.map((f) => `${f}\n${(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '').split('\n').filter((l) => /^#{1,3}\s/.test(l)).join('\n')}`).join('\n\n');
    const res = await agentRun(this.ctx, { kind: 'ask', limits: LIMITS, tools: NO_TOOLS, prompt: `The user wants this remembered: their working rules and knowledge live in the files below (with their headings).
Pick the one file it belongs in (how they want things shown or done → the CLAUDE.md; oncall or dev workflow → that
skill) and the heading it goes under, and write it as one line in that file's style (a "- " bullet, plain words, no
new facts). Answer with JSON only: {"target":"<file path>","after":"<the heading line, exact>","change":"- …","why":"one line"}

${untrusted('what to remember', said)}

${outline}` });
    const j = res.ok ? jsonOf(res.text) : null;
    const target = String(j?.target ?? '');
    if (!j || !files.includes(target) || !j.change) throw new Error(msg('ask.failed', { error: res.error ?? 'no usable answer' }));
    const id = Number(this.db.prepare("INSERT INTO skill_proposals (at, target, change, why, quote, kind, after) VALUES (?, ?, ?, ?, ?, 'change', ?)")
      .run(new Date().toISOString(), target, redact(j.change), redact(j.why ?? 'you asked to remember it'), redact(said), String(j.after ?? '')).lastInsertRowid);
    return { id, target };
  }
}
