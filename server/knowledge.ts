// The overnight proposals Atlas applies (accept writes the change into its file and commits it in that file's repo; skip
// records it so the sleep cycle doesn't propose it again).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { msg } from './messages.ts';

export class KnowledgeError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

export type Git = (cwd: string, args: string[]) => Promise<void>;
const realGit: Git = (cwd, args) => new Promise((ok, fail) => execFile('git', ['-C', cwd, ...args], { timeout: 30_000 }, (e) => (e ? fail(e) : ok())));

interface Row { id: number; target: string; change: string; why: string; kind: string; after: string; replaces: string; status: string }

/** Puts `change` in `text`: in place of `replaces` or after the line holding `after` when either is there exactly once, else at the end. */
export function applyChange(text: string, change: string, after = '', replaces = ''): string {
  const once = (s: string) => !!s && text.indexOf(s) >= 0 && text.indexOf(s) === text.lastIndexOf(s);
  if (once(replaces)) return text.replace(replaces, change);
  if (once(after)) {
    const end = text.indexOf('\n', text.indexOf(after));
    return end < 0 ? `${text}\n${change}\n` : `${text.slice(0, end + 1)}${change}\n${text.slice(end + 1)}`;
  }
  return `${text.replace(/\n*$/, '\n')}${change}\n`;
}

export class Knowledge {
  git: Git = realGit;

  constructor(private db: DatabaseSync) {}

  private row(id: number): Row {
    const r = this.db.prepare('SELECT * FROM skill_proposals WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new KnowledgeError(msg('knowledge.notFound'), 404);
    if (r.status !== 'open') throw new KnowledgeError(msg('knowledge.decided'), 409);
    return r;
  }

  private async write(target: string, change: string, after: string, replaces: string, why: string): Promise<void> {
    if (!fs.existsSync(target)) throw new KnowledgeError(msg('knowledge.noFile'), 404);
    fs.writeFileSync(target, applyChange(fs.readFileSync(target, 'utf8'), change, after, replaces));
    const dir = path.dirname(target);
    try { await this.git(dir, ['rev-parse', '--git-dir']); } catch { return; } // not a repo (~/.claude): the file is enough
    await this.git(dir, ['add', '--', path.basename(target)]);
    await this.git(dir, ['commit', '-m', `skill: ${why.slice(0, 72)} (Atlas)`, '--', path.basename(target)]);
  }

  async accept(id: number, edited?: string): Promise<void> {
    const r = this.row(id);
    if (r.kind !== 'change') throw new KnowledgeError(msg('knowledge.decided'), 409);
    await this.write(r.target, (edited ?? r.change).trim(), r.after, r.replaces, r.why || 'overnight proposal');
    this.db.prepare("UPDATE skill_proposals SET status = 'accepted', decided_at = ?, change = ? WHERE id = ?").run(new Date().toISOString(), (edited ?? r.change).trim(), id);
  }

  skip(id: number): void {
    this.row(id);
    this.db.prepare("UPDATE skill_proposals SET status = 'skipped', decided_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }
}
