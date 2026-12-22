// Guide parts generated from code and live state, so they can't drift from what actually runs.
import { execFileSync } from 'node:child_process';
import { STATES, TRANSITIONS } from '../states.ts';

// ---- states ----
export interface StateGraph { states: string[]; transitions: { from: string; to: string }[] }

export function stateGraph(): StateGraph {
  return {
    states: [...STATES],
    transitions: STATES.flatMap((from) => TRANSITIONS[from].map((to) => ({ from, to }))),
  };
}

// ---- tool policies ----
// ---- version ----
export function gitVersion(cwd: string): { sha: string | null; date: string | null; branch: string | null } {
  try {
    const [sha, date] = execFileSync('git', ['-C', cwd, 'log', '-1', '--pretty=format:%h%x1f%aI'], { encoding: 'utf8', timeout: 3000 }).split('\x1f');
    const branch = execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 3000 }).trim();
    return { sha, date, branch };
  } catch { return { sha: null, date: null, branch: null }; }
}
