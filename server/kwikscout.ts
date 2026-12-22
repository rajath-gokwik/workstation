// Is the KwikScout backend reachable right now? Upkeep asks before typing "grade it now" into a session (#71 #72: the
// nudge repeated while kwik-ops was down, and each one only produced more failed retries). Any HTTP answer counts as
// up (no auth needed for that); a connect error or a 5 s timeout counts as down. Cached for a minute.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Probe = () => Promise<boolean>;
let probe: Probe | null = null;
let cache: { at: number; up: boolean } | null = null;

/** Tests replace the probe (they never touch the network). */
export function setKwikscoutProbe(p: Probe | null): void { probe = p; cache = null; }

/** KWIKSCOUT_URL, else the plugin's service_url in ~/.claude/settings.json. */
export function kwikscoutUrl(home = os.homedir()): string | null {
  if (process.env.KWIKSCOUT_URL) return process.env.KWIKSCOUT_URL;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')) as { pluginConfigs?: Record<string, { options?: { service_url?: string } }> };
    const hit = Object.entries(s.pluginConfigs ?? {}).find(([k]) => k.startsWith('kwikscout@'));
    return hit?.[1].options?.service_url ?? null;
  } catch { return null; }
}

export async function kwikscoutReachable(nowMs = Date.now()): Promise<boolean> {
  if (cache && nowMs - cache.at < 60_000) return cache.up;
  let up = true; // unknown URL: don't hold anything back
  if (probe) up = await probe();
  else {
    const url = kwikscoutUrl();
    if (url) {
      try { await fetch(`${url.replace(/\/$/, '')}/ops/mcp`, { method: 'GET', signal: AbortSignal.timeout(5000) }); up = true; }
      catch { up = false; }
    }
  }
  cache = { at: nowMs, up };
  return up;
}
