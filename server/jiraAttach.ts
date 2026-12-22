// Attaching report files to a Jira ticket, as part of an approved reply. The Atlassian connector has no upload tool, so
// one narrow Claude in Chrome run opens the ticket in Rajath's logged-in Chrome and posts the files to Jira's attachment
// endpoint from that page. The server fixes every call's exact input in advance (tab and element ids come from the
// earlier results); any other call, input or extra call kills the run. Success is the page's own upload response, and
// the executor's read-back checks the ticket independently.
import { team } from './team.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { canonical } from './executor.ts';
import { reportPath } from './reports.ts';
import { agentRun, type Ctx } from './runs.ts';
import { attachFlags, CHROME } from './toolPolicy.ts';

export const jiraOrigin = (): string => `https://${team().jira.site}`;
/** Claude in Chrome's file_upload takes at most 10 MB per call. */
export const ATTACH_MAX_BYTES = 10 * 1024 * 1024;

export interface AttachFile { name: string; sha256: string; size: number }
export interface Uploaded { id: string; filename: string; size: number }
export interface AttachResult { ok: boolean; detail: string; uploaded: Uploaded[] }

/** Name, size and SHA-256 of each file in the reports folder; throws on a missing or invalid name. */
export function digestFiles(dir: string, names: string[]): AttachFile[] {
  return names.map((name) => {
    const p = reportPath(dir, name);
    if (!p) throw new Error(`file not found in this issue's Files: ${name}`);
    const buf = fs.readFileSync(p);
    return { name, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  });
}

/** Sets up the hidden file input and the upload function on the ticket page. */
export function prepScript(label: string, key: string, files: AttachFile[]): string {
  const want = Object.fromEntries(files.map((f) => [f.name, f.sha256]));
  return `(() => { const L = ${JSON.stringify(label)}; const want = ${JSON.stringify(want)};
let i = document.querySelector('input[aria-label="' + L + '"]');
if (!i) { i = document.createElement("input"); i.type = "file"; i.multiple = true; i.setAttribute("aria-label", L); document.body.prepend(i); }
window[L] = async () => {
  const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
  const files = [...i.files];
  if (files.length !== Object.keys(want).length) return JSON.stringify({ ok: false, error: "expected " + Object.keys(want).length + " files, got " + files.length });
  for (const f of files) { if (want[f.name] !== hex(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()))) return JSON.stringify({ ok: false, error: "file differs from the approved one: " + f.name }); }
  const fd = new FormData(); for (const f of files) fd.append("file", f, f.name);
  const r = await fetch(${JSON.stringify(`${jiraOrigin()}/rest/api/3/issue/${key}/attachments`)}, { method: "POST", headers: { "X-Atlassian-Token": "no-check" }, body: fd, credentials: "include" });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return JSON.stringify({ ok: r.ok, status: r.status, attachments: Array.isArray(j) ? j.map((a) => ({ id: String(a.id), filename: a.filename, size: a.size })) : null, error: r.ok ? null : t.slice(0, 300) });
};
return "ready"; })()`;
}

interface State { tabId: number | null; ref: string | null }
interface Planned { tool: string; input: (s: State) => Record<string, unknown> | null; onResult?: (text: string, s: State) => string | null }

/** The run's exact steps. `onResult` returns an error to stop on, or null. */
export function attachPlan(key: string, dir: string, files: AttachFile[], label: string): Planned[] {
  const tab = (s: State) => s.tabId;
  return [
    { tool: CHROME + 'tabs_context_mcp', input: () => ({ createIfEmpty: true }), onResult: (t, s) => { s.tabId = tabIdOf(t); return s.tabId == null ? 'no browser tab (is Chrome connected to Claude Code?)' : null; } },
    { tool: CHROME + 'navigate', input: (s) => (tab(s) == null ? null : { tabId: s.tabId, url: `${jiraOrigin()}/browse/${key}` }) },
    { tool: CHROME + 'javascript_tool', input: (s) => (tab(s) == null ? null : { action: 'javascript_exec', tabId: s.tabId, text: prepScript(label, key, files) }), onResult: (t) => (t.startsWith('ready') ? null : `page setup failed: ${t.slice(0, 200)}`) },
    { tool: CHROME + 'read_page', input: (s) => (tab(s) == null ? null : { tabId: s.tabId, filter: 'interactive', max_chars: 4000 }), onResult: (t, s) => { s.ref = refOf(t, label); return s.ref ? null : 'file input not found on the ticket page'; } },
    { tool: CHROME + 'file_upload', input: (s) => (tab(s) == null || !s.ref ? null : { tabId: s.tabId, ref: s.ref, paths: files.map((f) => reportPath(dir, f.name)) }) },
    { tool: CHROME + 'javascript_tool', input: (s) => (tab(s) == null ? null : { action: 'javascript_exec', tabId: s.tabId, text: `await window[${JSON.stringify(label)}]()` }) },
    { tool: CHROME + 'tabs_close_mcp', input: (s) => (tab(s) == null ? null : { tabId: s.tabId }) },
  ];
}

const UPLOAD_STEP = 5;

/** First text block of a tool result. */
export function firstText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const t = content.find((c) => c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') as { text: string } | undefined;
    return t?.text ?? '';
  }
  return '';
}

export function tabIdOf(text: string): number | null {
  try {
    const tabs = (JSON.parse(text) as { availableTabs?: { tabId?: unknown; url?: unknown }[] }).availableTabs ?? [];
    const t = tabs.find((x) => x.url === 'chrome://newtab/') ?? tabs[0];
    return typeof t?.tabId === 'number' ? t.tabId : null;
  } catch { return null; }
}

export function refOf(text: string, label: string): string | null {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.match(new RegExp(`"${esc}" \\[(ref_\\d+)\\]`))?.[1] ?? null;
}

/** Whether the page's upload response covers exactly the approved files. */
export function parseUpload(text: string, files: AttachFile[]): AttachResult {
  let j: { ok?: boolean; status?: number; attachments?: Uploaded[] | null; error?: string | null };
  try { j = JSON.parse(text); } catch { return { ok: false, detail: `unreadable upload result: ${text.slice(0, 200)}`, uploaded: [] }; }
  if (!j.ok) return { ok: false, detail: `Jira refused the upload (${j.status ?? '?'}): ${j.error ?? 'no detail'}`, uploaded: [] };
  const up = j.attachments ?? [];
  const missing = files.filter((f) => !up.some((u) => u.filename === f.name && u.size === f.size));
  if (missing.length) return { ok: false, detail: `upload response is missing ${missing.map((f) => f.name).join(', ')}`, uploaded: up };
  return { ok: true, detail: `attached ${files.map((f) => f.name).join(', ')}`, uploaded: up };
}

export function attachPrompt(plan: Planned[]): string {
  const shown = plan.map((p, i) => {
    const input = p.input({ tabId: -1, ref: 'REF' });
    return `${i + 1}. ${p.tool} ${JSON.stringify(input).replace('"tabId":-1', '"tabId":<TAB_ID>').replace('"ref":"REF"', '"ref":"<REF>"')}`;
  }).join('\n');
  return `Make exactly these tool calls, one per message, in this order, then stop. Copy every input exactly — do not change,
add or drop anything. <TAB_ID> is the tabId from the result of call 1; <REF> is the [ref_N] of the file input in the result
of call 4. Make no other tool calls. If a call fails, stop.
${shown}`;
}

/** Runs the attach steps in one Chrome run. */
export async function attachViaChrome(ctx: Ctx, issueId: number, key: string, dir: string, files: AttachFile[]): Promise<AttachResult> {
  const label = `oc-attach-${crypto.randomBytes(4).toString('hex')}`;
  const plan = attachPlan(key, dir, files, label);
  const s: State = { tabId: null, ref: null };
  let step = 0;
  let pendingId: string | null = null;
  let abortReason: string | null = null;
  let upload: AttachResult | null = null;
  const lim = ctx.config.runs.executor;
  const res = await agentRun(ctx, {
    kind: 'executor', owner: { type: 'issue', id: issueId }, readOnly: false,
    prompt: attachPrompt(plan), limits: { ...lim, maxTurns: Math.max(lim.maxTurns, 12), timeoutSec: Math.max(lim.timeoutSec, 240) },
    tools: attachFlags(dir), chrome: true, addDirs: [dir],
    onToolUse: (c) => {
      if (abortReason) return abortReason; // an earlier result already failed: stop here
      const p = plan[step];
      const want = p?.input(s);
      if (!p) abortReason = `refused: extra tool call (${c.name})`;
      else if (pendingId) abortReason = 'refused: a call before the previous result';
      else if (c.name !== p.tool) abortReason = `refused: unexpected tool ${c.name} at step ${step + 1}`;
      else if (!want || canonical(c.input) !== canonical(want)) abortReason = `refused: step ${step + 1} input differs from the plan`;
      else pendingId = c.id;
      return abortReason ?? undefined;
    },
    onToolResult: (id, isError, content) => {
      if (id !== pendingId) return;
      pendingId = null;
      const p = plan[step];
      const text = firstText(content);
      if (step === UPLOAD_STEP) upload = isError ? { ok: false, detail: `upload call failed: ${text.slice(0, 200)}`, uploaded: [] } : parseUpload(text, files);
      else if (isError && step < UPLOAD_STEP) abortReason = `step ${step + 1} (${p.tool.replace(CHROME, '')}) failed: ${text.slice(0, 200)}`;
      else if (!isError && p.onResult) abortReason = p.onResult(text, s);
      step++;
    },
  });
  const up = upload as AttachResult | null;
  if (up) return up; // the upload's own response decides, even if closing the tab went wrong
  return { ok: false, detail: abortReason ?? res.error ?? `stopped after step ${step} of ${plan.length}`, uploaded: [] };
}

