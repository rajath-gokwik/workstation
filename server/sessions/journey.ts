// The task's journey at the top of a session (21 Dec, HUFT wallet review): each PR's role, what the session reported
// per route station (tested, screenshots, a step only you can do) and the writes in your name you approved.
import path from 'node:path';

export type PrRole = 'feature' | 'release' | 'others';
export const PR_ROLES: PrRole[] = ['feature', 'release', 'others'];

export interface Stage {
  at: string; tested: boolean; note: string | null; screenshots: string[];
  /** A step only you can do right now (Jenkins approve, a storefront password, an OTP); null once it moved on. */
  needs_you: string | null; link: string | null;
}
export interface Sent { at: string; what: string }

const parse = <T>(json: string | null | undefined, fallback: T): T => { try { return json ? JSON.parse(json) as T : fallback; } catch { return fallback; } };
export const parseRoles = (json: string | null | undefined) => parse<Record<string, PrRole>>(json, {});
export const parseStages = (json: string | null | undefined) => parse<Record<string, Stage>>(json, {});
export const parseSent = (json: string | null | undefined) => parse<Sent[]>(json, []);

/** A PR's role: what the session said, else others' when someone else opened it, else feature. */
export function roleOf(url: string, roles: Record<string, PrRole>, authorLogin: string | null | undefined, me: string | null): PrRole {
  return roles[url] ?? (authorLogin && me && authorLogin !== me ? 'others' : 'feature');
}

/** report_stage args → the stage, or null when it names no station. */
export function stageFrom(args: Record<string, unknown>, stations: string[]): { name: string; stage: Stage } | null {
  const name = stations.find((s) => s.toLowerCase() === String(args.stage ?? '').trim().toLowerCase());
  if (!name) return null;
  const text = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  const link = text(args.link, 500);
  return { name, stage: {
    at: new Date().toISOString(), tested: args.tested === true, note: text(args.note, 300),
    screenshots: (Array.isArray(args.screenshots) ? args.screenshots : []).filter((x): x is string => typeof x === 'string' && path.isAbsolute(x)).slice(0, 20),
    needs_you: text(args.needs_you, 200), link: link && /^https:\/\/\S+$/.test(link) ? link : null,
  } };
}

/** One line for an approved write in your name: where it went and its first words. */
export function sentLabel(tool: string, input: Record<string, unknown> | null): string {
  const i = input ?? {};
  const words = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 90);
  const name = tool.split('__').pop() ?? tool;
  if (tool === 'Bash') return words(i.command).slice(0, 120);
  if (/slack/i.test(tool)) {
    const ch = String(i.channel_id ?? i.channel ?? '');
    return `Slack ${/^[UD]/.test(ch) ? 'DM' : 'channel'}${i.thread_ts ? ' thread' : ''}: ${words(i.message ?? i.text)}`;
  }
  const key = i.issueIdOrKey ?? i.issueKey ?? i.pageId ?? '';
  return `${name}${key ? ` · ${words(key)}` : ''}${i.commentBody || i.body ? `: ${words(i.commentBody ?? i.body)}` : ''}`;
}
