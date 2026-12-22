import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MAINTENANCE, type MaintenanceConfig } from './maintenance.ts';

export interface RunLimits { model: string | null; maxTurns: number; timeoutSec: number }

export interface Config {
  port: number;
  claudeBin: string;
  watcher: { intervalMinutes: number; maxNewInvestigationsPerTick: number; slackInitialLookbackHours: number };
  guards: { fiveHourPauseAt: number; consoleSevenDayShareMax: number };
  /** Headless runs that remain: the collector, executor steps and the startup tool check. */
  runs: { collector: RunLimits; executor: RunLimits; check: RunLimits };
  /** You: shown in prompts and labels; the Jira/Slack ids tell your own comments and posts from others'. */
  me: { name: string; jiraAccountId: string; slackUserId: string };
  /** The team plugin folder (a git repo): workstation.json + skills/<oncall>, skills/<dev>. Empty until Setup. */
  team: { dir: string };
  /** The team's oncall and dev skills: <team.dir>/skills/<name>, set from the team plugin at startup (team.ts). */
  skillDir: string;
  devSkillDir: string;
  policy: { initTimeoutSec: number };
  executor: { live: boolean };
  retentionDays: number;
  /** Issue/task sessions: interactive Claude Code in tmux (see DESIGN.md). */
  sessions: {
    /** Issue workspaces: <workRoot>/issues/<issue id>/ (the session's folder; its files are the issue's files). */
    workRoot: string;
    /** Issue sessions the watcher may start at once; more wait in the queue. Manual starts always go. */
    maxParallel: number;
    /** Any Claude session idle this long is stopped (it resumes, conversation intact, when you open or type into it). */
    idleStopMinutes: number;
    /** Most Claude sessions alive at once (not counting the Maintainer). Over it the longest-idle stop; the queue waits;
     *  a restart restores only this many. 62 live sessions froze the 16 GB Mac on 30 Nov (memory exhausted). */
    maxLive: number;
    /** An idle session (10+ min) with this much context gets a fresh start with a handoff; 0 = off. */
    autoFreshTokens: number;
  };
  /** Holistic maintenance passes (server/maintenance.ts, MAINTENANCE.md). */
  maintenance: MaintenanceConfig;
  /** Notes page: plain .md files in this folder, a local git repo. */
  notes: { dir: string };
}

export const DEFAULT_CONFIG: Config = {
  port: 4310,
  claudeBin: 'claude',
  watcher: { intervalMinutes: 10, maxNewInvestigationsPerTick: 5, slackInitialLookbackHours: 3 },
  guards: { fiveHourPauseAt: 0.7, consoleSevenDayShareMax: 0.2 },
  runs: {
    collector: { model: 'haiku', maxTurns: 12, timeoutSec: 300 },
    executor: { model: 'haiku', maxTurns: 4, timeoutSec: 180 },
    check: { model: 'haiku', maxTurns: 1, timeoutSec: 120 },
  },
  me: { name: os.userInfo().username, jiraAccountId: '', slackUserId: '' },
  team: { dir: '' },
  skillDir: '',
  devSkillDir: '',
  policy: { initTimeoutSec: 60 },
  executor: { live: false },
  retentionDays: 14,
  sessions: { workRoot: path.join(os.homedir(), 'oncall-work'), maxParallel: 3, idleStopMinutes: 60, maxLive: 10, autoFreshTokens: 700_000 },
  maintenance: DEFAULT_MAINTENANCE,
  notes: { dir: path.join(os.homedir(), 'oncall-work', 'notes') },
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? merge(out[k], v) : v;
  return out as T;
}

/** Reads data/config.json over the defaults; writes the defaults on first run. */
export function loadConfig(dataDir: string): Config {
  const file = path.join(dataDir, 'config.json');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', { mode: 0o600 });
    return structuredClone(DEFAULT_CONFIG);
  }
  return merge(structuredClone(DEFAULT_CONFIG), JSON.parse(fs.readFileSync(file, 'utf8')));
}
