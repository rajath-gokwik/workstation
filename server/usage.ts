import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Window { utilization: number; resetsAt: number | null }
export interface ClaudeUsage { five_hour: Window | null; seven_day: Window | null; updatedAt: string | null }

/** Pulls five_hour/seven_day out of a rate_limit_event. */
export function parseRateLimitEvent(e: Record<string, unknown>): Pick<ClaudeUsage, 'five_hour' | 'seven_day'> | null {
  const info = e.rate_limit_info as Record<string, unknown> | undefined;
  const w = info?.unifiedWindows as Record<string, { utilization?: number; resetsAt?: number }> | undefined;
  if (!w) return null;
  const pick = (x?: { utilization?: number; resetsAt?: number }): Window | null =>
    x && typeof x.utilization === 'number' ? { utilization: x.utilization, resetsAt: x.resetsAt ?? null } : null;
  return { five_hour: pick(w.five_hour), seven_day: pick(w.seven_day) };
}

export interface CodexUsage { usedPercent: number; resetsAt: number | null; file: string }

function newestDir(dir: string, re: RegExp): string | null {
  try {
    const names = fs.readdirSync(dir).filter((n) => re.test(n)).sort();
    return names.length ? path.join(dir, names[names.length - 1]) : null;
  } catch { return null; }
}

/** Codex 30-day window from the newest ~/.codex/sessions rollout file that carries rate_limits. */
export function readCodexUsage(root = path.join(os.homedir(), '.codex', 'sessions')): CodexUsage | null {
  const y = newestDir(root, /^\d{4}$/);
  const m = y && newestDir(y, /^\d{2}$/);
  const d = m && newestDir(m, /^\d{2}$/);
  if (!d) return null;
  const files = fs.readdirSync(d).filter((f) => /^rollout-.*\.jsonl$/.test(f))
    .map((f) => path.join(d, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      try {
        const rl = JSON.parse(lines[i])?.payload?.rate_limits;
        if (rl?.primary && typeof rl.primary.used_percent === 'number') {
          return { usedPercent: rl.primary.used_percent, resetsAt: rl.primary.resets_at ?? null, file: f };
        }
      } catch { /* partial line */ }
    }
  }
  return null;
}
