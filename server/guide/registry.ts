// Live status providers for the Guide's system map. Each workstream registers its own node, e.g.
//   registerGuideStatus('terminals', () => ({ label: 'Terminals', ok: true, detail: '3 running' }))
// Nodes without a provider are shown as "not in this build".

export interface GuideStatus {
  label: string;
  /** true = healthy, false = needs attention, null = unknown/off. */
  ok: boolean | null;
  detail: string;
  values?: Record<string, unknown>;
}

const providers = new Map<string, () => GuideStatus>();

export function registerGuideStatus(node: string, fn: () => GuideStatus): void { providers.set(node, fn); }

export function guideStatuses(): Record<string, GuideStatus> {
  const out: Record<string, GuideStatus> = {};
  for (const [k, fn] of providers) {
    try { out[k] = fn(); } catch (e) { out[k] = { label: k, ok: false, detail: `status error: ${(e as Error).message}` }; }
  }
  return out;
}
