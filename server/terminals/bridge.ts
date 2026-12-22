// Browser ↔ tmux bridge: WebSocket `/ws/terminals/:id?token=…&cols=…&rows=…`. Each connection gets its own PTY
// running `tmux attach` (a tmux client); closing the socket only detaches that client — the session keeps going.
import crypto from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

export interface PtyLike {
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause?(): void;
  resume?(): void;
}
export type PtySpawner = (file: string, args: string[], opts: { cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }) => PtyLike;

export interface UpgradeAuth { token: string; allowedHosts: string[]; allowedOrigins: string[] }
export type UpgradeRefusal = { status: 400 | 401 | 403 | 404 | 421; reason: string };

// A terminal, or the live event stream (on a socket since 22 Dec: one EventSource per tab used up Chrome's 6
// connections per host and every other fetch queued for seconds, PM #39).
const PATH_RE = /^\/ws\/(?:terminals\/(\d{1,9})|events)$/;

/**
 * Same rules as the HTTP API: loopback Host only (DNS rebinding), the bearer token (query, since
 * browsers can't set headers on a WebSocket), plus an Origin check when the browser sends one (cross-site sockets).
 * Returns the terminal id (null = the event stream), or why the upgrade is refused.
 */
export function authorizeUpgrade(req: Pick<IncomingMessage, 'url' | 'headers'>, auth: UpgradeAuth): { id: number | null } | UpgradeRefusal {
  const host = String(req.headers.host ?? '').toLowerCase();
  if (!auth.allowedHosts.includes(host)) return { status: 421, reason: 'bad host' };
  const origin = req.headers.origin;
  if (origin !== undefined && !auth.allowedOrigins.includes(String(origin).toLowerCase())) return { status: 403, reason: 'bad origin' };
  let url: URL;
  try { url = new URL(req.url ?? '', 'http://x'); } catch { return { status: 400, reason: 'bad url' }; }
  const m = PATH_RE.exec(url.pathname);
  if (!m) return { status: 404, reason: 'not found' };
  const given = url.searchParams.get('token') ?? '';
  const a = Buffer.from(given);
  const b = Buffer.from(auth.token);
  if (!given || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { status: 401, reason: 'unauthorized' };
  return { id: m[1] ? Number(m[1]) : null };
}

const clamp = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** Client → server frames: {t:'i', d} keystrokes / paste, {t:'r', c, r} resize. Anything else is ignored. */
export function parseClientFrame(raw: string): { t: 'i'; d: string } | { t: 'r'; c: number; r: number } | null {
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  const o = m as Record<string, unknown>;
  if (o.t === 'i' && typeof o.d === 'string' && o.d.length <= 256 * 1024) return { t: 'i', d: o.d };
  if (o.t === 'r') return { t: 'r', c: clamp(o.c, 2, 500, 120), r: clamp(o.r, 1, 200, 40) };
  return null;
}

export interface BridgeTarget { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }

export interface BridgeOptions extends UpgradeAuth {
  /** Resolves a terminal id to the attach command, or a refusal (unknown id, session not running). */
  resolve: (id: number) => Promise<BridgeTarget | UpgradeRefusal>;
  spawn: PtySpawner;
  /** The event stream: calls send with each event's JSON; returns the unsubscribe. */
  events?: (send: (json: string) => void) => () => void;
  log?: (m: string) => void;
}

function refuse(socket: Duplex, r: UpgradeRefusal): void {
  const text = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 421: 'Misdirected Request' }[r.status];
  socket.end(`HTTP/1.1 ${r.status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(r.reason)}\r\n\r\n${r.reason}`);
}

/** Attaches the terminal WebSocket endpoint to the HTTP server. Returns a closer that ends every bridge. */
export function attachTerminalBridge(server: Server, o: BridgeOptions): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
  const live = new Set<{ ws: WebSocket; pty: PtyLike }>();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const u = req.url ?? '';
    if (!u.startsWith('/ws/terminals/') && !u.startsWith('/ws/events')) {
      // Not ours: leave it to another upgrade handler if there is one, else close it like Node would.
      if (server.listenerCount('upgrade') <= 1) socket.destroy();
      return;
    }
    // Until ws takes the socket over, a dropped connection would be an unhandled 'error' and end the server (16 Dec).
    socket.on('error', () => socket.destroy());
    const auth = authorizeUpgrade(req, o);
    if ('status' in auth) { o.log?.(`terminal socket refused: ${auth.reason}`); refuse(socket, auth); return; }
    if (auth.id === null) {
      const events = o.events;
      if (!events) { refuse(socket, { status: 404, reason: 'not found' }); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const off = events((json) => { if (ws.readyState === ws.OPEN) ws.send(json); });
        const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); }, 25_000);
        ws.on('close', () => { clearInterval(ping); off(); });
        ws.on('error', () => { /* close follows */ });
      });
      return;
    }
    const id = auth.id;
    void o.resolve(id).then((target) => {
      if ('status' in target) { refuse(socket, target); return; }
      wss.handleUpgrade(req, socket, head, (ws) => bridge(ws, target, req));
    }, (e) => refuse(socket, { status: 404, reason: (e as Error).message }));
  };

  const bridge = (ws: WebSocket, target: BridgeTarget, req: IncomingMessage) => {
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    let pty: PtyLike;
    try {
      pty = o.spawn(target.file, target.args, { cols: clamp(q.get('cols'), 2, 500, 120), rows: clamp(q.get('rows'), 1, 200, 40), cwd: target.cwd, env: target.env });
    } catch (e) {
      o.log?.(`terminal pty failed: ${(e as Error).message}`);
      ws.close(1011, 'pty failed');
      return;
    }
    const entry = { ws, pty };
    live.add(entry);
    let paused = false;
    pty.onData((d) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(d);
      // Back-pressure: a slow browser tab pauses the tmux client instead of buffering without bound.
      if (!paused && ws.bufferedAmount > 1024 * 1024 && pty.pause) {
        paused = true;
        pty.pause();
        const wait = () => (ws.bufferedAmount < 256 * 1024 || ws.readyState !== ws.OPEN ? (paused = false, pty.resume?.()) : setTimeout(wait, 25));
        setTimeout(wait, 25);
      }
    });
    pty.onExit(() => { live.delete(entry); if (ws.readyState === ws.OPEN) ws.close(1000, 'detached'); });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const f = parseClientFrame(data.toString());
      if (!f) return;
      if (f.t === 'i') pty.write(f.d);
      else pty.resize(f.c, f.r);
    });
    const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); }, 25_000);
    ws.on('close', () => { clearInterval(ping); live.delete(entry); try { pty.kill('SIGHUP'); } catch { /* gone */ } });
    ws.on('error', () => { /* close follows */ });
  };

  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const { ws, pty } of live) { try { pty.kill('SIGHUP'); } catch { /* gone */ } ws.terminate(); }
    live.clear();
    wss.close();
  };
}
