// Machine (M2): keeps the 16 GB Mac from freezing and shows what happened when it did. Every 30 s, without sudo, it
// samples macOS's own memory-pressure level, swap, the heaviest apps and Workstation's own memory, and keeps 24 h of
// samples (the freeze recorder). A freeze is a gap in the samples while the server ran and the Mac didn't sleep; a
// restart of the Mac shows as one too. Leftovers are orphaned processes (parent gone) running in a Workstation
// session's folder whose session is no longer live. At yellow pressure `onYellow` runs (app.ts: stop the longest-idle
// session, kill own leftovers); anything else (Quit an app, Kill a leftover) is behind a confirm on the page.
// Commands run through execFile with fixed argv; parsing is pure and tested with canned output.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { msg } from './messages.ts';

export type Level = 'green' | 'yellow' | 'red';
export interface App { name: string; mb: number; pids: number }
export interface Leftover { pid: number; command: string; cwd: string; mb: number; session: { id: number; name: string } }
export interface Sample {
  at: string; pid: number; boot: number; wake: number; level: Level; used_pct: number | null; swap_mb: number | null; swap_total_mb: number | null;
  ws_mb: number; sessions: number; top: App[];
  /** The data volume (where swap and every repo live): free and total GB; null when df failed. 1.9 GB free on 10 Dec. */
  disk_free_gb?: number | null; disk_total_gb?: number | null;
}

/** `df -k /System/Volumes/Data` → free and total GB. */
export function parseDf(out: string): { free: number | null; total: number | null } {
  const f = out.trim().split('\n').pop()?.trim().split(/\s+/) ?? [];
  const kb = (s: string | undefined) => (s && /^\d+$/.test(s) ? Math.round((Number(s) / 1048576) * 10) / 10 : null);
  return { total: kb(f[1]), free: kb(f[3]) };
}
/** Below this, swap growth can fill the disk and freeze the Mac. */
export const DISK_LOW_GB = 10;
export interface MachineEvent { kind: 'freeze' | 'restart' | 'red'; at: string; until: string | null; before: Sample }
export interface Flag { key: string; text: string; since: string }
export interface Stop { at: string; session: string; level: Level; swap_mb: number | null }

/** Samples of sustained pressure needed before relief stops a session (2 min at 30 s). */
const SUSTAINED = 4;

/**
 * PM #16: a session stops only on sustained pressure: red, or the last SUSTAINED samples all above green with swap
 * growing across them (75% of 10 Dec's samples were yellow at a steady 60% used, and every one stopped a session).
 */
export function sustained(recent: Sample[]): boolean {
  const last = recent.at(-1);
  if (!last || last.level === 'green') return false;
  if (last.level === 'red') return true;
  const w = recent.slice(-SUSTAINED);
  return w.length === SUSTAINED && w.every((s) => s.level !== 'green') && (last.swap_mb ?? 0) > (w[0].swap_mb ?? 0);
}

export interface MachineStatus {
  sample: Sample | null; mem_gb: number | null; apps: App[]; leftovers: Leftover[]; live: number; max_live: number;
  /** The 12 apps using the most memory, any size (the treemap). */
  mem: App[];
  events: MachineEvent[]; flags: Flag[];
  /** What can be cleared when the disk is low; null while it is being measured or the disk is fine. */
  disk_items: DiskItem[] | null;
  /** Sessions memory relief stopped in the last 24 h, newest first. */
  stops: Stop[];
}
/** Something safe to delete: caches rebuild themselves, node_modules come back with npm install. */
export interface DiskItem { key: string; label: string; detail: string; gb: number; paths: string[] }
const OLD_DAYS = 30;

export type Exec = (cmd: string, args: string[], timeoutMs?: number) => Promise<string>;
const realExec: Exec = (cmd, args, timeoutMs = 8000) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

const SAMPLE_MS = 30_000;
const KEEP_MS = 24 * 3600_000;
/** A gap this long between two samples of one server run, with no wake from sleep inside it, is a freeze. */
const FREEZE_GAP_MS = 120_000;
const HEAVY_MB = 1024;

/** `sysctl -n kern.memorystatus_vm_pressure_level vm.swapusage kern.boottime kern.waketime` → its four values. */
export function parseSysctl(out: string): { level: Level; swap_mb: number | null; swap_total_mb: number | null; boot: number; wake: number } {
  const lines = out.split('\n');
  const n = Number(lines[0]?.trim());
  const level: Level = n >= 4 ? 'red' : n === 2 ? 'yellow' : 'green';
  const mb = (k: string) => { const m = new RegExp(`${k} = ([\\d.]+)M`).exec(lines[1] ?? ''); return m ? Math.round(Number(m[1])) : null; };
  const sec = (l: string | undefined) => Number(/sec = (\d+)/.exec(l ?? '')?.[1] ?? 0);
  return { level, swap_mb: mb('used'), swap_total_mb: mb('total'), boot: sec(lines[2]), wake: sec(lines[3]) };
}

const VERSION = /^\d+\.\d+\.\d+$/;
/** A process's kind from its comm (may be cut to 16 chars, or the CLI's version like "2.1.332") or its argv[0]. */
export function processKind(comm: string, argv0: string): 'claude' | 'tmux' | null {
  const names = [comm, argv0].map((n) => path.basename(n));
  if (names.some((n) => n === 'claude' || VERSION.test(n))) return 'claude';
  if (names.some((n) => n === 'tmux' || n.startsWith('tmux:'))) return 'tmux';
  return null;
}

/** `memory_pressure -Q` → used % (100 − "System-wide memory free percentage"). */
export function parseMemoryPressure(out: string): number | null {
  const m = /free percentage:\s*(\d+(?:\.\d+)?)%/i.exec(out);
  return m ? Math.max(0, Math.min(100, Math.round(100 - Number(m[1])))) : null;
}

export interface Proc { pid: number; ppid: number; uid: number; mb: number; comm: string }
/** `ps -A -o pid=,ppid=,uid=,rss=,comm=` (comm is the full path on macOS and may hold spaces). */
export function parsePs(out: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) procs.push({ pid: +m[1], ppid: +m[2], uid: +m[3], mb: +m[4] / 1024, comm: m[5] });
  }
  return procs;
}

/** The app a process belongs to: its outermost .app bundle, else the executable's name. */
export const appOf = (comm: string) => /\/([^/]+)\.app\//.exec(comm)?.[1] ?? path.basename(comm);

/** Memory per Mac app (.app bundles: what Quit can close), heaviest first. Workstation's own CLIs are counted apart. */
export function groupApps(procs: Proc[]): App[] {
  const by = new Map<string, App>();
  for (const p of procs) {
    if (!p.comm.includes('.app/')) continue;
    const name = appOf(p.comm);
    const a = by.get(name) ?? { name, mb: 0, pids: 0 };
    a.mb += p.mb; a.pids++;
    by.set(name, a);
  }
  return [...by.values()].map((a) => ({ ...a, mb: Math.round(a.mb) })).sort((a, b) => b.mb - a.mb);
}

/** Workstation's own memory: Claude CLIs, tmux and this server. */
export const ownMb = (procs: Proc[], selfPid: number) =>
  Math.round(procs.filter((p) => p.pid === selfPid || processKind(p.comm, p.comm) != null).reduce((s, p) => s + p.mb, 0));

/** `lsof -a -d cwd -Fn -p <pids>` → pid → cwd. */
export function parseLsofCwd(out: string): Map<number, string> {
  const m = new Map<number, string>();
  let pid = 0;
  for (const l of out.split('\n')) {
    if (l.startsWith('p')) pid = Number(l.slice(1));
    else if (l.startsWith('n') && pid) m.set(pid, l.slice(1));
  }
  return m;
}

/** Orphans of this user that aren't apps, system daemons or tmux: candidates for leftovers. */
export function orphans(procs: Proc[], uid: number): Proc[] {
  return procs.filter((p) => p.ppid === 1 && p.uid === uid && !p.comm.includes('.app/')
    && !/^\/(System|usr\/(libexec|sbin)|Library|sbin)\//.test(p.comm) && processKind(p.comm, p.comm) !== 'tmux');
}

/**
 * A process and its parents. The server's own parents (npm start, caffeinate) are orphans in its folder too: the
 * leftover cleanup killed npm start and stopped Workstation (10 Dec, 06:06).
 */
export function ancestry(procs: Proc[], pid: number): Set<number> {
  const own = new Set<number>();
  for (let p = procs.find((x) => x.pid === pid); p && !own.has(p.pid); p = procs.find((x) => x.pid === p!.ppid)) own.add(p.pid);
  return own;
}

export interface SessionDir { id: number; name: string; cwd: string; live: boolean }
/**
 * Orphans whose folder is inside a Workstation session's folder (the deepest match owns it), when no live session
 * uses that folder: the session that started it is gone.
 */
export function leftovers(cands: Proc[], cwds: Map<number, string>, sessions: SessionDir[]): Leftover[] {
  const out: Leftover[] = [];
  const inside = (d: string, root: string) => d === root || d.startsWith(root + path.sep);
  for (const p of cands) {
    const cwd = cwds.get(p.pid);
    if (!cwd) continue;
    const owners = sessions.filter((s) => inside(cwd, s.cwd)).sort((a, b) => b.cwd.length - a.cwd.length);
    if (!owners.length || owners.some((s) => s.live)) continue;
    out.push({ pid: p.pid, command: path.basename(p.comm), cwd, mb: Math.round(p.mb), session: { id: owners[0].id, name: owners[0].name } });
  }
  return out;
}

/** Freezes, Mac restarts and red pressure from the samples (oldest first). */
export function events(samples: Sample[]): MachineEvent[] {
  const ev: MachineEvent[] = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    const gap = Date.parse(b.at) - Date.parse(a.at);
    if (b.boot !== a.boot) ev.push({ kind: 'restart', at: a.at, until: b.at, before: a });
    else if (b.pid === a.pid && gap > FREEZE_GAP_MS && !(b.wake * 1000 > Date.parse(a.at))) ev.push({ kind: 'freeze', at: a.at, until: b.at, before: a });
    if (b.level === 'red' && a.level !== 'red') ev.push({ kind: 'red', at: b.at, until: null, before: a });
  }
  return ev.reverse();
}

/** `pmset -g`: lid-close sleep is off (`pmset -a disablesleep 1`). */
export const parseSleepDisabled = (out: string): boolean => /^\s*SleepDisabled\s+1\b/m.test(out);

export class Machine {
  exec: Exec = realExec;
  home = os.homedir();
  /** Repo folders (terminals.repoRoots): repos untouched for OLD_DAYS give their node_modules. */
  repoRoots: string[] = [];
  private disk: { at: number; items: DiskItem[] } | null = null;
  private scanning: Promise<void> | null = null;
  uid = process.getuid?.() ?? 0;
  /** How long Quit waits before checking the app really went. */
  quitWaitMs = 5000;
  /** Set in app.ts: the sessions' folders and whether each is live. */
  sessionDirs: () => Promise<SessionDir[]> = async () => [];
  liveCount: () => Promise<number> = async () => 0;
  /** Set in app.ts: what runs automatically at yellow or red pressure (once per sample): kill leftovers and, when the
   * pressure is sustained, stop one session; returns the stopped session's name. */
  onYellow: ((leftovers: Leftover[], stopSession: boolean) => Promise<string | null | void>) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** When each flag (by key) was first raised, so Home keeps its place until it clears. */
  private since = new Map<string, string>();
  /** Stay awake with the lid closed: read every sample; since = when Workstation turned it on (null if it was on already). */
  awake: { on: boolean; since: string | null } = { on: false, since: null };
  private last: { sample: Sample; apps: App[]; leftovers: Leftover[]; mem_gb: number | null } | null = null;

  constructor(private db: DatabaseSync, private maxLive: number, private log: (s: string) => void = () => {}) {
    db.exec('CREATE TABLE IF NOT EXISTS machine_samples (at TEXT PRIMARY KEY, json TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS machine_stops (at TEXT NOT NULL, session TEXT NOT NULL, level TEXT NOT NULL, swap_mb INTEGER)');
    db.exec('CREATE TABLE IF NOT EXISTS machine_awake (since TEXT NOT NULL)');
  }

  private async readAwake(): Promise<void> {
    const on = parseSleepDisabled(await this.exec('pmset', ['-g']).catch(() => ''));
    if (!on) this.db.exec('DELETE FROM machine_awake');
    const row = this.db.prepare('SELECT since FROM machine_awake').get() as { since: string } | undefined;
    this.awake = { on, since: on ? row?.since ?? null : null };
  }

  /** Turn lid-close sleep off or on: macOS asks for his password (fixed argv, no shell string from input). */
  async setAwake(on: boolean): Promise<{ on: boolean; since: string | null }> {
    try {
      await this.exec('osascript', ['-e', `do shell script "/usr/bin/pmset -a disablesleep ${on ? 1 : 0}" with administrator privileges`], 120_000);
    } catch (e) {
      throw new Error(/-128|cancel/i.test((e as Error).message) ? msg('machine.awakeCancelled') : msg('machine.awakeFailed', { error: (e as Error).message.split('\n')[0] }));
    }
    this.db.exec('DELETE FROM machine_awake');
    if (on) this.db.prepare('INSERT INTO machine_awake (since) VALUES (?)').run(new Date().toISOString());
    await this.readAwake();
    this.log(`machine: stay awake with the lid closed ${this.awake.on ? 'on' : 'off'}`);
    return this.awake;
  }

  start(): void {
    const tick = () => void this.sample().catch((e) => this.log(`machine sample: ${(e as Error).message}`));
    tick();
    this.timer = setInterval(tick, SAMPLE_MS);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  /** Pressure as last sampled (green before the first sample). */
  level(): Level { return this.last?.sample.level ?? 'green'; }
  /** System memory in use as last sampled, 0–100 (null before the first sample or when it couldn't be read). */
  usedPct(): number | null { return this.last?.sample.used_pct ?? null; }

  async sample(now = new Date()): Promise<Sample> {
    const [sys, ps, memsize, mp, df] = await Promise.all([
      this.exec('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage', 'kern.boottime', 'kern.waketime']),
      this.exec('ps', ['-A', '-o', 'pid=,ppid=,uid=,rss=,comm=']),
      this.exec('sysctl', ['-n', 'hw.memsize']).catch(() => ''),
      this.exec('memory_pressure', ['-Q']).catch(() => ''),
      this.exec('df', ['-k', '/System/Volumes/Data']).catch(() => ''),
      this.readAwake(),
    ]);
    const disk = parseDf(df);
    const s = parseSysctl(sys);
    const procs = parsePs(ps);
    const apps = groupApps(procs);
    const own = ancestry(procs, process.pid);
    const cands = orphans(procs, this.uid).filter((p) => !own.has(p.pid));
    const cwds = cands.length ? parseLsofCwd(await this.exec('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', cands.map((p) => p.pid).join(',')]).catch(() => '')) : new Map<number, string>();
    const left = leftovers(cands, cwds, await this.sessionDirs());
    const sample: Sample = {
      at: now.toISOString(), pid: process.pid, boot: s.boot, wake: s.wake, level: s.level, used_pct: parseMemoryPressure(mp), swap_mb: s.swap_mb, swap_total_mb: s.swap_total_mb,
      ws_mb: ownMb(procs, process.pid), sessions: await this.liveCount(), top: apps.slice(0, 5),
      disk_free_gb: disk.free, disk_total_gb: disk.total,
    };
    this.db.prepare('INSERT OR REPLACE INTO machine_samples (at, json) VALUES (?, ?)').run(sample.at, JSON.stringify(sample));
    this.db.prepare('DELETE FROM machine_samples WHERE at < ?').run(new Date(now.getTime() - KEEP_MS).toISOString());
    this.db.prepare('DELETE FROM machine_stops WHERE at < ?').run(new Date(now.getTime() - KEEP_MS).toISOString());
    this.last = { sample, apps, leftovers: left, mem_gb: Number(memsize) ? Math.round(Number(memsize) / 2 ** 30) : null };
    if (sample.level !== 'green' && this.onYellow) {
      const recent = (this.db.prepare('SELECT json FROM machine_samples ORDER BY at DESC LIMIT ?').all(SUSTAINED) as { json: string }[]).map((r) => JSON.parse(r.json) as Sample).reverse();
      const stopped = await this.onYellow(left, sustained(recent)).catch((e) => { this.log(`machine relief: ${(e as Error).message}`); return null; });
      if (stopped) this.db.prepare('INSERT INTO machine_stops (at, session, level, swap_mb) VALUES (?, ?, ?, ?)').run(sample.at, stopped, sample.level, sample.swap_mb);
    }
    return sample;
  }

  samples(): Sample[] {
    return (this.db.prepare('SELECT json FROM machine_samples ORDER BY at').all() as { json: string }[]).map((r) => JSON.parse(r.json) as Sample);
  }

  async status(): Promise<MachineStatus> {
    if (!this.last) await this.sample();
    const { sample, apps, leftovers: left, mem_gb } = this.last!;
    const live = await this.liveCount();
    const heavy = apps.filter((a) => a.mb >= HEAVY_MB);
    const raw: [string, string][] = [
      ...(sample.level !== 'green' ? [['pressure', `Memory pressure ${sample.level}: no new sessions start; idle ones stop if it lasts with swap growing`] as [string, string]] : []),
      ...heavy.filter((a) => a.mb >= 3 * HEAVY_MB).map((a) => [`app:${a.name}`, `${a.name} is using ${(a.mb / 1024).toFixed(1)} GB`] as [string, string]),
      ...(sample.disk_free_gb != null && sample.disk_free_gb < DISK_LOW_GB ? [['disk', `Disk nearly full: ${sample.disk_free_gb} GB free of ${sample.disk_total_gb ?? '—'} GB`] as [string, string]] : []),
      ...(sample.swap_mb != null && sample.swap_total_mb && sample.swap_mb / sample.swap_total_mb > 0.8 ? [['swap', `Swap nearly full: ${(sample.swap_mb / 1024).toFixed(1)} of ${(sample.swap_total_mb / 1024).toFixed(1)} GB`] as [string, string]] : []),
      ...(left.length ? [['leftovers', `${left.length} leftover process${left.length === 1 ? '' : 'es'} from stopped sessions`] as [string, string]] : []),
      ...(live >= this.maxLive ? [['cap', `${live} live sessions, at the cap of ${this.maxLive}`] as [string, string]] : []),
    ];
    for (const k of [...this.since.keys()]) if (!raw.some(([key]) => key === k)) this.since.delete(k);
    const flags = raw.map(([key, text]) => {
      if (!this.since.has(key)) this.since.set(key, sample.at);
      return { key, text, since: this.since.get(key)! };
    });
    const low = sample.disk_free_gb != null && sample.disk_free_gb < DISK_LOW_GB;
    if (low && !this.scanning && (!this.disk || Date.now() - this.disk.at > 3_600_000)) this.scanning = this.scanDisk().finally(() => { this.scanning = null; });
    return { sample, mem_gb, apps: heavy, mem: apps.slice(0, 12), leftovers: left, live, max_live: this.maxLive, events: events(this.samples()), flags, disk_items: low ? this.disk?.items ?? null : null,
      stops: this.db.prepare('SELECT at, session, level, swap_mb FROM machine_stops ORDER BY at DESC').all() as unknown as Stop[] };
  }

  /** Measures the safe-to-clear list (du, slow on node_modules: in the background, at most hourly). */
  async scanDisk(): Promise<void> {
    const h = this.home, caches = path.join(h, 'Library/Caches');
    const ls = (d: string) => { try { return fs.readdirSync(d); } catch { return []; } };
    const old = Date.now() - OLD_DAYS * 86_400_000;
    const stale: string[] = [];
    for (const root of this.repoRoots) for (const name of ls(root)) {
      const repo = path.join(root, name);
      if (!fs.existsSync(path.join(repo, 'node_modules'))) continue;
      // Last time you worked in it: git touches .git/index on checkout, pull, add and status.
      const used = fs.statSync(fs.existsSync(path.join(repo, '.git/index')) ? path.join(repo, '.git/index') : repo).mtimeMs;
      if (used < old) stale.push(repo);
    }
    const cands: Omit<DiskItem, 'gb'>[] = [
      { key: 'node_modules', label: `node_modules in ${stale.length} repos untouched for ${OLD_DAYS}+ days`, detail: `${stale.map((r) => path.basename(r)).join(', ')} · npm install brings one back`, paths: stale.map((r) => path.join(r, 'node_modules')) },
      { key: 'gomod', label: 'Go module cache', detail: 'downloaded again on the next Go build', paths: [path.join(h, 'go/pkg/mod')] },
      { key: 'npm', label: 'npm cache', detail: 'downloaded again when npm needs a package', paths: [path.join(h, '.npm/_cacache')] },
      { key: 'updaters', label: 'Old app update downloads', detail: 'installers left by VS Code, Cursor and others after updating', paths: ls(caches).filter((n) => n.endsWith('.ShipIt')).map((n) => path.join(caches, n)) },
      { key: 'gobuild', label: 'Go build cache', detail: 'rebuilt on the next Go build', paths: [path.join(caches, 'go-build')] },
    ];
    const items: DiskItem[] = [];
    for (const c of cands) {
      const paths = c.paths.filter((p) => fs.existsSync(p));
      if (!paths.length) continue;
      const kb = (await this.exec('du', ['-sk', ...paths], 300_000).catch(() => '')).split('\n').reduce((n, l) => n + (Number(l.split('\t')[0]) || 0), 0);
      const gb = Math.round((kb / 1048576) * 10) / 10;
      if (gb >= 0.1) items.push({ ...c, paths, gb });
    }
    this.disk = { at: Date.now(), items: items.sort((a, b) => b.gb - a.gb) };
  }

  /** Deletes one listed item (confirmed on the page). Only paths from the last scan. */
  async clean(key: string): Promise<number> {
    const it = this.disk?.items.find((x) => x.key === key);
    if (!it) throw new Error(msg('machine.notDiskItem'));
    this.disk!.items = this.disk!.items.filter((x) => x.key !== key); // off the list first: a second click can't run it again
    for (const p of it.paths) {
      if (key === 'gomod') await this.exec('chmod', ['-R', 'u+w', p], 300_000); // Go keeps its module files read-only
      await fs.promises.rm(p, { recursive: true, force: true });
    }
    this.log(`machine: cleared ${it.label} (${it.gb} GB)`);
    await this.sample().catch(() => {}); // the page shows the new free space now, not at the next 30 s sample
    return it.gb;
  }

  /** Quit an app by name (confirmed on the page). Only a name in the current heavy list. */
  async quit(name: string): Promise<void> {
    if (!this.last?.apps.some((a) => a.name === name && a.mb >= HEAVY_MB)) throw new Error(msg('machine.notHeavy'));
    await this.exec('osascript', ['-e', `quit app "${name.replace(/["\\]/g, '')}"`]);
    this.log(`machine: asked ${name} to quit`);
    // Quit only asks: an app with unsaved work (or Cursor's running agents) holds it with its own prompt (#104).
    await new Promise((r) => setTimeout(r, this.quitWaitMs));
    // Only its main process: a crash handler inside the .app outlives a real quit.
    if (parsePs(await this.exec('ps', ['-A', '-o', 'pid=,ppid=,uid=,rss=,comm='])).some((p) => p.comm.includes(`/${name}.app/Contents/MacOS/`))) throw new Error(msg('machine.quitHeld', { name }));
  }

  /** Kill a leftover (confirmed on the page, or automatic at yellow). Only a pid in the current leftovers list. */
  async kill(pid: number): Promise<void> {
    const l = this.last?.leftovers.find((x) => x.pid === pid);
    if (!l) throw new Error(msg('machine.notLeftover'));
    await this.exec('kill', ['-TERM', String(pid)]);
    this.last!.leftovers = this.last!.leftovers.filter((x) => x.pid !== pid);
    this.log(`machine: killed leftover ${l.command} (pid ${pid}) from session ${l.session.name}`);
  }
}
