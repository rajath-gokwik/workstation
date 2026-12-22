import { beforeEach } from 'vitest';
import { setSpawner } from '../server/claude.ts';
import { setPtySpawner } from '../server/terminals/routes.ts';
import { setTmuxExec } from '../server/terminals/tmux.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setProjectsRoot } from '../server/sessions/transcript.ts';
import { setClaudeJsonPath } from '../server/usageDetails.ts';
import { setBrowserOpener } from '../server/sessions/prs.ts';
import { setGhExec } from '../server/github.ts';
import { setKwikscoutProbe } from '../server/kwikscout.ts';
import { setMe, setTeam } from '../server/team.ts';
import { setSetupExec, setSkillsHome } from '../server/setup.ts';
import { TEST_ME, TEST_TEAM } from './fixtures/team.ts';

// …nor read or copy real Claude transcripts (~/.claude/projects).
const PROJECTS = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-projects-'));

/** URLs the code tried to open in the browser during the current test. */
export const opened: string[] = [];
beforeEach(() => { opened.length = 0; });

// Tests must never spawn the real claude CLI: any run without a fake fails loudly.
beforeEach(() => {
  setSpawner(() => { throw new Error('tests must not spawn claude — use fakeClaude()'); });
  // …nor tmux, nor a real PTY: terminal tests install fakes with setTmuxExec() / setPtySpawner().
  setTmuxExec(async () => { throw new Error('tests must not run tmux — use setTmuxExec()'); });
  setPtySpawner(() => { throw new Error('tests must not spawn a PTY — use setPtySpawner()'); });
  setProjectsRoot(PROJECTS);
  setClaudeJsonPath(path.join(PROJECTS, 'no-claude.json')); // …nor the real account file (the plan)
  // …nor the real gh (GitHub imports, replies, PR reads): tests install setGhExec() fakes.
  setGhExec(async () => { throw new Error('tests must not run gh — use setGhExec()'); });
  // …nor open URLs in the real browser (PR links): record them instead.
  setBrowserOpener((url) => { opened.push(url); });
  // …nor probe the real KwikScout backend: up unless a test says otherwise.
  setKwikscoutProbe(async () => true);
  // …and run as one user of one team, from a fixture (never the real team plugin or config).
  // …nor run setup's checks for real or link skills into the real ~/.claude/skills.
  setSetupExec(async () => { throw new Error('tests must not run setup commands — use setSetupExec()'); });
  setSkillsHome(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-skills-')));
  setTeam(structuredClone(TEST_TEAM));
  setMe({ ...TEST_ME });
});
