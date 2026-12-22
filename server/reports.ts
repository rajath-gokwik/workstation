// Report files an issue's Ask chat writes (CSV, HTML → PDF) into data/reports/<issue id>/ — the only place an Ask run
// may write. The server lists and serves them, renders each .html to a .pdf with headless Chrome (no network, no
// scripts, via a CSP-locked copy), and can reveal the folder in Finder for dragging into Jira.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { msg } from './messages.ts';

export interface ReportFile { name: string; size: number; modified: string }

let workRoot: string | null = null;
/**
 * Where issue workspaces live (~/oncall-work). Set once at server start; tests leave it unset, so their files stay
 * in the temp data dir. An issue's workspace is its Claude session's folder and holds its files (attachable).
 */
export function setWorkRoot(dir: string | null): void { workRoot = dir; }

export function reportsDir(dataDir: string, issueId: number): string {
  return workRoot ? path.join(workRoot, 'issues', String(issueId)) : path.join(dataDir, 'reports', String(issueId));
}

/** An issue's folder: an incident member shares its incident's folder (one session writes the files for all of them). */
export function issueFolder(ctx: { dataDir: string; store: { rootOf(id: number): { id: number } | null } }, issueId: number): string {
  return reportsDir(ctx.dataDir, ctx.store.rootOf(issueId)?.id ?? issueId);
}

export function ensureReportsDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Regular files in the folder (no symlinks, no dotfiles), newest first. */
export function listReports(dir: string): ReportFile[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: ReportFile[] = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const st = fs.lstatSync(path.join(dir, name));
    if (st.isFile()) out.push({ name, size: st.size, modified: st.mtime.toISOString() });
  }
  return out.sort((a, b) => b.modified.localeCompare(a.modified));
}

/** The file's path if `name` is a plain file name of a regular file in the folder; null otherwise. */
export function reportPath(dir: string, name: string): string | null {
  if (!/^[\w][\w .()-]{0,150}$/.test(name) || name.includes('..')) return null;
  const p = path.join(dir, name);
  if (path.dirname(p) !== path.resolve(dir)) return null;
  try { return fs.lstatSync(p).isFile() ? p : null; } catch { return null; }
}

export const REPORT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf', '.csv': 'text/csv; charset=utf-8', '.html': 'text/html; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

// ---- HTML → PDF ----

export type PdfRenderer = (html: string, pdf: string) => Promise<void>;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Blocks scripts and every network fetch; inline styles and embedded (data:) images still render. */
export const PRINT_CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:">';

/** The page with PRINT_CSP as the very first thing in it, so it applies before anything else loads. */
export function lockedHtml(html: string): string {
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + PRINT_CSP) : PRINT_CSP + html;
}

/**
 * Headless Chrome prints a locked copy of the page (CSP: no scripts, no network) through a dead proxy. Chrome's own
 * "scripts off" setting can't be used: it stops --print-to-pdf from writing anything.
 */
const chromePdf: PdfRenderer = (html, pdf) => new Promise((resolve, reject) => {
  if (process.env.VITEST) { reject(new Error('tests must not spawn Chrome — use setPdfRenderer()')); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pdf-'));
  const page = path.join(tmp, 'page.html');
  fs.writeFileSync(page, lockedHtml(fs.readFileSync(html, 'utf8')), { mode: 0o600 });
  execFile(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--no-pdf-header-footer',
    `--user-data-dir=${path.join(tmp, 'profile')}`, '--proxy-server=127.0.0.1:9', '--proxy-bypass-list=<-loopback>',
    `--print-to-pdf=${pdf}`, pathToFileURL(page).href,
  ], { timeout: 60_000 }, (err) => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (err) return reject(err);
    if (!fs.existsSync(pdf)) return reject(new Error(msg('files.pdfNotWritten')));
    resolve();
  });
});
let renderer: PdfRenderer = chromePdf;
export function setPdfRenderer(r: PdfRenderer | null): void { renderer = r ?? chromePdf; }

/** Renders every .html whose .pdf is missing or older. Returns the PDFs written. */
export async function renderPdfs(dir: string, log: (m: string) => void = () => {}): Promise<string[]> {
  const done: string[] = [];
  for (const f of listReports(dir)) {
    if (!f.name.endsWith('.html')) continue;
    const html = path.join(dir, f.name);
    const pdf = html.replace(/\.html$/, '.pdf');
    let pdfTime = 0;
    try { const st = fs.lstatSync(pdf); if (!st.isFile()) continue; pdfTime = st.mtimeMs; } catch { /* no pdf yet */ }
    if (pdfTime >= fs.statSync(html).mtimeMs) continue;
    try { await renderer(html, pdf); done.push(path.basename(pdf)); } catch (e) { log(`report PDF for ${f.name} failed: ${(e as Error).message}`); }
  }
  return done;
}

// ---- Finder ----

export function reveal(p: string): void {
  if (process.env.VITEST) throw new Error('tests must not open Finder');
  execFile('open', ['-R', p], () => {});
}
