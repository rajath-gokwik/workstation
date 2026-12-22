// Notes (M2): Rajath's own notes as plain .md files in one folder (config notes.dir), versioned in a local git repo,
// autosaved from the Notes page. The file name follows the note's first line, so the folder reads well in any editor.
// Sessions search and read them through the notes tools and write only when he asks (the tool says so).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { msg } from './messages.ts';

export interface NoteMeta { name: string; title: string; updated_at: string; snippet: string }
export class NoteError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

const COMMIT_AFTER_MS = 60_000;

/** The note's title: its first non-empty line without the heading marks. */
export const titleOf = (text: string) => (text.split('\n').find((l) => l.trim()) ?? '').replace(/^#+\s*/, '').trim();

/** A file name for a title: the title itself, minus characters a file name can't hold. */
export const fileNameFor = (title: string) => `${title.replace(/[/\\:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/^\.+/, '') || 'Untitled'}.md`;

export class Notes {
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  git: (args: string[]) => Promise<void>;

  constructor(readonly dir: string, private log: (s: string) => void = () => {}) {
    this.git = (args) => new Promise((resolve, reject) => execFile('git', ['-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { timeout: 15_000 }, (e) => (e ? reject(e) : resolve())));
  }

  async init(): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(path.join(this.dir, '.git'))) await this.git(['init', '-q']);
  }

  private file(name: unknown): string {
    const n = String(name ?? '');
    if (!n.endsWith('.md') || n !== path.basename(n) || n.startsWith('.')) throw new NoteError(msg('notes.badName'));
    return path.join(this.dir, n);
  }

  list(query = ''): NoteMeta[] {
    const q = query.trim().toLowerCase();
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir).filter((n) => n.endsWith('.md') && !n.startsWith('.')).map((name) => {
      const f = path.join(this.dir, name);
      const text = fs.readFileSync(f, 'utf8');
      const hit = q ? text.toLowerCase().indexOf(q) : 0;
      if (q && hit < 0 && !name.toLowerCase().includes(q)) return null;
      const body = text.split('\n').filter((l) => l.trim()).slice(1).join(' ');
      const snippet = q && hit >= 0 ? text.slice(Math.max(0, hit - 40), hit + 120).replace(/\s+/g, ' ').trim() : body.slice(0, 160);
      return { name, title: titleOf(text) || name.replace(/\.md$/, ''), updated_at: fs.statSync(f).mtime.toISOString(), snippet: snippet.replace(/[*_`#>]+|^[-+]\s+|\s[-+]\s+/g, ' ').replace(/\s+/g, ' ').trim() };
    }).filter((n): n is NoteMeta => !!n).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  read(name: unknown): { name: string; text: string; updated_at: string } {
    const f = this.file(name);
    if (!fs.existsSync(f)) throw new NoteError(msg('notes.notFound'), 404);
    return { name: path.basename(f), text: fs.readFileSync(f, 'utf8'), updated_at: fs.statSync(f).mtime.toISOString() };
  }

  /** A name not taken yet for this title ("Deploy steps 2.md" when "Deploy steps.md" exists). */
  private freeName(title: string, except: string | null): string {
    const base = fileNameFor(title).replace(/\.md$/, '');
    for (let i = 1; ; i++) {
      const n = `${base}${i > 1 ? ` ${i}` : ''}.md`;
      if (n === except || !fs.existsSync(path.join(this.dir, n))) return n;
    }
  }

  create(text = ''): { name: string } {
    fs.mkdirSync(this.dir, { recursive: true });
    const name = this.freeName(titleOf(text) || 'Untitled', null);
    fs.writeFileSync(path.join(this.dir, name), text);
    this.commitSoon();
    return { name };
  }

  /** Saves the text; the file is renamed when the first line (the title) changed. Returns the name it now has. */
  save(name: unknown, text: unknown): { name: string } {
    const f = this.file(name);
    if (!fs.existsSync(f)) throw new NoteError(msg('notes.notFound'), 404);
    const body = String(text ?? '');
    const cur = path.basename(f);
    const want = this.freeName(titleOf(body) || 'Untitled', cur);
    fs.writeFileSync(f, body);
    if (want !== cur) fs.renameSync(f, path.join(this.dir, want));
    this.commitSoon();
    return { name: want };
  }

  /** Deletes a note (#87). The folder is a git repo, so the autosave commit keeps it in history. */
  remove(name: unknown): void {
    const f = this.file(name);
    if (!fs.existsSync(f)) throw new NoteError(msg('notes.notFound'), 404);
    fs.unlinkSync(f);
    this.commitSoon();
  }

  /** One commit a minute after the last save, not one per keystroke-save. */
  private commitSoon(): void {
    if (this.commitTimer) clearTimeout(this.commitTimer);
    this.commitTimer = setTimeout(() => void this.commit(), COMMIT_AFTER_MS);
    this.commitTimer.unref?.();
  }

  async commit(): Promise<void> {
    this.commitTimer = null;
    try {
      await this.git(['add', '-A']);
      await this.git(['commit', '-q', '-m', 'notes: autosave']);
    } catch { /* nothing to commit */ }
  }

  /** For the sessions' notes tools. */
  tool(tool: string, args: Record<string, unknown>): unknown {
    if (tool === 'notes_search') return this.list(String(args.query ?? '')).slice(0, 30);
    if (tool === 'notes_read') return this.read(args.name);
    if (tool === 'notes_write') {
      const text = String(args.text ?? '');
      const out = args.name ? this.save(args.name, text) : this.create(text);
      this.log(`notes: a session wrote ${out.name}`);
      return `Saved as ${out.name}.`;
    }
    throw new NoteError(msg('session.unknownTool', { tool }), 404);
  }
}
