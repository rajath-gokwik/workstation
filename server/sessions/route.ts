// Deploy route on the session page: where each PR stands on the team's way to prod (workstation.json `route`, written
// from the dev skill: laptop → colour env → shared dev → UAT → prod for checkout). A station is reached by a branch
// (merged into it, or its history contains the PR's commit) or by a deploy comment on the PR within its time to live.
import type { RouteStation } from '../team.ts';

export interface PrSpot { station: number; note: string | null }
export interface RouteFacts {
  state: string | null; base: string | null; sha: string | null;
  comments: { body: string; createdAt: string }[];
  /** Branch stations whose history holds `sha` (checked with the GitHub compare API). */
  contains: Set<string>;
}

/** The furthest station the PR has reached; the first station (your laptop) when none. Pure, for tests. */
export function spotOf(route: RouteStation[], f: RouteFacts, now = Date.now()): PrSpot {
  for (let i = route.length - 1; i > 0; i--) {
    const s = route[i];
    if (s.branch && ((f.state === 'MERGED' && f.base === s.branch) || f.contains.has(s.branch))) return { station: i, note: f.state === 'MERGED' && f.base === s.branch ? `merged into ${s.branch}` : `in ${s.branch}` };
    if (s.comment && f.state === 'OPEN') {
      const re = new RegExp(s.comment);
      const hit = [...f.comments].reverse().find((c) => re.test(c.body.trim()));
      const ageH = hit ? (now - Date.parse(hit.createdAt)) / 3_600_000 : Infinity;
      if (hit && ageH < (s.ttlHours ?? Infinity)) {
        const what = re.exec(hit.body.trim())?.[1];
        return { station: i, note: `${what ? `${what}, ` : ''}deployed ${ageH < 1 ? `${Math.max(1, Math.round(ageH * 60))} min` : `${Math.round(ageH)} h`} ago` };
      }
    }
  }
  return { station: 0, note: f.state === 'OPEN' ? 'not deployed' : null };
}

/** Branch stations to ask GitHub about: only for an open PR, or one merged in the last two weeks (it may still move on). */
export function branchesToCheck(route: RouteStation[], state: string | null, mergedAt: string | null, now = Date.now()): string[] {
  if (state === 'CLOSED' || (state === 'MERGED' && (!mergedAt || now - Date.parse(mergedAt) > 14 * 86_400_000))) return [];
  return route.filter((s) => s.branch).map((s) => s.branch!);
}
