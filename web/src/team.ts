// The team plugin's labels and the user's name, from /api/state (M3: nothing team-specific is written into the UI).
import { SOURCE_LABEL } from './ui.tsx';
import { REFRESH_SOURCES } from './display.ts';
import type { AppState } from './types.ts';

export const teamUi = { me: '', jiraSite: '', project: '', devSkill: 'dev', ready: false };

/** Applies the state's team labels in place (the source chips and the Refresh menu read them). */
export function applyTeamUi(s: Pick<AppState, 'me' | 'team'>): void {
  teamUi.me = s.me?.name ?? '';
  const t = s.team;
  teamUi.ready = !!t;
  if (!t) return;
  Object.assign(teamUi, { jiraSite: t.jiraSite, project: t.project, devSkill: t.devSkill });
  SOURCE_LABEL.health = t.channels.health.label;
  SOURCE_LABEL.fire = t.channels.fire.label;
  for (const r of REFRESH_SOURCES) if (r.id !== 'jira') r.name = t.channels[r.id].short;
}

export const jiraLink = (key: string): string => `https://${teamUi.jiraSite}/browse/${key}`;
