// Team knowledge (Jira filter, Slack channels, close paths, test recipe, writing style) comes from the team plugin's
// workstation.json; identity (name, Jira/Slack ids) from the user's config. Neither is written into code (M3, 10 Dec).
import fs from 'node:fs';
import path from 'node:path';

export interface TeamClose { path: string[]; status: string; resolution: { id: string; name: string } }
export interface TeamChannel { id: string; name: string; short: string; label: string; ours: string }
export interface Team {
  team: string;
  /** Skill folder names under <plugin>/skills/. */
  skills: { oncall: string; dev: string };
  jira: {
    site: string; project: string; issueTypes: string[];
    /** The open oncall filter: any other status is closed for Workstation. */
    openStatuses: string[];
    /** A done issue whose ticket moves into one of these reopens. */
    reopenStatuses: string[];
    /** Closing actions a reply card can take: transition path, the status it lands in, the resolution it sets. */
    closes: Record<string, TeamClose>;
    /** The sprint board's review column (PRs page → Reviews); default "Code Review". */
    reviewStatus?: string;
  };
  /** The two Slack feeds the watcher reads (slots "health" and "fire"). */
  slack: { workspace: string; channels: { health: TeamChannel; fire: TeamChannel } };
  github: { org: string };
  test: { deployCommand: string; recipe: string; outcome: string };
  writing: { reply: string; review: string };
  /** The way a PR goes to prod, first station first (session page's route strip); from the dev skill. */
  route?: RouteStation[];
}

/** A stop on the way to prod: reached by a branch (merged into it or containing the PR's commit) or a PR comment. */
export interface RouteStation {
  name: string; sub?: string;
  branch?: string;
  /** A regex on a PR comment that deploys it here (group 1 = what to show, e.g. the colour), live for ttlHours. */
  comment?: string; ttlHours?: number;
  /** A known trap on the way in, and the skill section it comes from. */
  trap?: string; skill?: string;
  /** Steps only you can do here (a Jenkins approve, a storefront password, an OTP), with the page to open. */
  blockers?: { text: string; link?: string }[];
}

export interface Me { name: string; jiraAccountId: string; slackUserId: string }

export const MANIFEST = 'workstation.json';

let current: Team | null = null;
let currentMe: Me = { name: 'the user', jiraAccountId: '', slackUserId: '' };

/** Reads <dir>/workstation.json; throws with the missing key when it is incomplete. */
export function readTeam(dir: string): Team {
  const t = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8')) as Team;
  for (const k of ['team', 'skills.oncall', 'skills.dev', 'jira.site', 'jira.project', 'jira.openStatuses', 'jira.closes', 'slack.channels.health.id', 'slack.channels.fire.id', 'github.org', 'test.deployCommand', 'writing.reply']) {
    if (k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], t) == null) throw new Error(`${MANIFEST}: missing ${k}`);
  }
  return t;
}

export function setTeam(t: Team | null): void { current = t; }
export function setMe(m: Me): void { currentMe = m; }
export const hasTeam = (): boolean => current !== null;
export function team(): Team {
  if (!current) throw new Error('No team plugin set up: open Setup and choose the team plugin folder');
  return current;
}
export const me = (): Me => currentMe;

/** "jira" | "health" | "fire" | "github" → its display label from the team (Slack slots) or a fixed name. */
export function channel(slot: 'health' | 'fire'): TeamChannel { return team().slack.channels[slot]; }
export const jiraUrl = (key: string): string => `https://${team().jira.site}/browse/${key}`;
export const jiraKeyRe = (): RegExp => new RegExp(`^${team().jira.project}-\\d+$`);
/** The first ticket key named in these texts (a PR title's "… (CHECKOUT-30708)"), or null. */
export const ticketIn = (texts: string[]): string | null => texts.map((t) => t.match(new RegExp(`\\b${team().jira.project}-\\d+\\b`))?.[0]).find(Boolean) ?? null;

/** At startup: identity from config, the team plugin from config.team.dir; the skill dirs follow the plugin. */
export function applyTeam(config: { me: Me; team: { dir: string }; skillDir: string; devSkillDir: string }): string | null {
  setMe(config.me);
  if (!config.team.dir) { setTeam(null); return 'No team plugin set up yet (Setup page)'; }
  try {
    const t = readTeam(config.team.dir);
    setTeam(t);
    config.skillDir = path.join(config.team.dir, 'skills', t.skills.oncall);
    config.devSkillDir = path.join(config.team.dir, 'skills', t.skills.dev);
    return null;
  } catch (e) { setTeam(null); return `Team plugin ${config.team.dir}: ${(e as Error).message}`; }
}

/** What the UI needs from the team and identity (in /api/state). */
export function teamUi() {
  const t = current;
  return {
    me: { name: currentMe.name },
    team: t ? {
      name: t.team, jiraSite: t.jira.site, project: t.jira.project, devSkill: t.skills.dev,
      channels: { health: { label: t.slack.channels.health.label, short: t.slack.channels.health.short }, fire: { label: t.slack.channels.fire.label, short: t.slack.channels.fire.short } },
    } : null,
  };
}
