declare global { interface Window { __ONCALL_TOKEN__?: string } }

const token = () => window.__ONCALL_TOKEN__ ?? '';

export class ApiError extends Error {}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${token()}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `${res.status}`);
  return data as T;
}

/** Fetches a file with the token and opens it (PDF) or saves it (everything else — never rendered as a page here). */
export async function openFile(path: string, name: string): Promise<void> {
  const res = await fetch(path, { headers: { authorization: `Bearer ${token()}` } });
  if (!res.ok) throw new ApiError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  if (name.toLowerCase().endsWith('.pdf')) a.target = '_blank'; else a.download = name;
  a.rel = 'noopener';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Fetches a file's text with the token (an issue's HTML page, shown sandboxed by HtmlViewer). */
export async function fileText(path: string): Promise<string> {
  const res = await fetch(path, { headers: { authorization: `Bearer ${token()}` } });
  if (!res.ok) throw new ApiError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `${res.status}`);
  return res.text();
}

export type BusEvent =
  | { type: 'issue'; id: number }
  | { type: 'status' }
  | { type: 'session'; terminal: number }
  | { type: 'atlas' }
  | { type: 'data'; what: 'sources' | 'conversation' | 'stream' | 'stream_end' | 'query'; ref?: string; conversationId?: number; text?: string };

// One shared event socket for the whole page. A WebSocket, not an EventSource: each tab's EventSource held one of
// Chrome's 6 HTTP connections per host, so with ~6 tabs open every fetch queued for seconds (PM #39, 22 Dec).
const listeners = new Set<(e: BusEvent) => void>();
let ws: WebSocket | null = null;

function connect(): void {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/events?token=${encodeURIComponent(token())}`);
  // A (re)connect means the server is back: let pages reload their state (clears the "can't reach" banner).
  ws.onopen = () => { for (const l of listeners) l({ type: 'status' }); };
  ws.onmessage = (m) => {
    let e: BusEvent;
    try { e = JSON.parse(String(m.data)); } catch { return; }
    for (const l of listeners) l(e);
  };
  ws.onclose = () => { setTimeout(connect, 2000); };
}

export function subscribe(cb: (e: BusEvent) => void): () => void {
  listeners.add(cb);
  if (!ws) connect();
  return () => { listeners.delete(cb); };
}
