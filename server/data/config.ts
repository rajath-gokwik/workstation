// Data-source settings live under `data` in data/config.json (loadConfig keeps unknown keys); defaults here.
import type { RunLimits } from '../config.ts';
import type { Ctx } from '../runs.ts';

export interface DataConfig {
  /** Rows returned to the UI per query (one more is fetched to detect truncation). */
  rowCap: number;
  /** Per-query timeout, enforced by the database session and by the server. */
  timeoutSec: number;
  /** Rows Claude's run_readonly_query tool gets back (masked). */
  agentRowCap: number;
  /** SSH tunnels close after this many idle minutes. */
  tunnelIdleMinutes: number;
  runs: { assistant: RunLimits };
}

export const DEFAULT_DATA_CONFIG: DataConfig = {
  rowCap: 500,
  timeoutSec: 30,
  agentRowCap: 50,
  tunnelIdleMinutes: 10,
  runs: {
    assistant: { model: null, maxTurns: 30, timeoutSec: 900 },
  },
};

const num = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : d);

export function dataConfig(ctx: Pick<Ctx, 'config'>): DataConfig {
  const o = ((ctx.config as unknown as { data?: Partial<DataConfig> }).data ?? {}) as Partial<DataConfig>;
  const d = DEFAULT_DATA_CONFIG;
  return {
    rowCap: num(o.rowCap, d.rowCap, 1, 100_000),
    timeoutSec: num(o.timeoutSec, d.timeoutSec, 1, 3600),
    agentRowCap: num(o.agentRowCap, d.agentRowCap, 1, 500),
    tunnelIdleMinutes: num(o.tunnelIdleMinutes, d.tunnelIdleMinutes, 1, 24 * 60),
    runs: { assistant: { ...d.runs.assistant, ...o.runs?.assistant } },
  };
}
