import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { attachTerminalBridge, authorizeUpgrade, parseClientFrame, type PtyLike, type UpgradeAuth } from '../server/terminals/bridge.ts';

const TOKEN = 'a'.repeat(64);

describe('authorizeUpgrade', () => {
  const auth: UpgradeAuth = { token: TOKEN, allowedHosts: ['127.0.0.1:4310', 'localhost:4310'], allowedOrigins: ['http://127.0.0.1:4310'] };
  const req = (url: string, headers: Record<string, string> = {}) => ({ url, headers: { host: '127.0.0.1:4310', ...headers } });

  it('accepts loopback host + right token + same origin', () => {
    expect(authorizeUpgrade(req(`/ws/terminals/7?token=${TOKEN}`, { origin: 'http://127.0.0.1:4310' }), auth)).toEqual({ id: 7 });
    expect(authorizeUpgrade(req(`/ws/terminals/7?token=${TOKEN}`), auth)).toEqual({ id: 7 }); // no Origin (non-browser)
    expect(authorizeUpgrade(req(`/ws/events?token=${TOKEN}`), auth)).toEqual({ id: null }); // the event stream
  });
  it('refuses a missing or wrong token', () => {
    expect(authorizeUpgrade(req('/ws/terminals/7'), auth)).toMatchObject({ status: 401 });
    expect(authorizeUpgrade(req('/ws/terminals/7?token='), auth)).toMatchObject({ status: 401 });
    expect(authorizeUpgrade(req(`/ws/terminals/7?token=${'b'.repeat(64)}`), auth)).toMatchObject({ status: 401 });
    expect(authorizeUpgrade(req(`/ws/terminals/7?token=${TOKEN}x`), auth)).toMatchObject({ status: 401 });
  });
  it('refuses a non-loopback Host (DNS rebinding) even with the token', () => {
    expect(authorizeUpgrade(req(`/ws/terminals/7?token=${TOKEN}`, { host: 'evil.example:4310' }), auth)).toMatchObject({ status: 421 });
    expect(authorizeUpgrade({ url: `/ws/terminals/7?token=${TOKEN}`, headers: {} }, auth)).toMatchObject({ status: 421 });
  });
  it('refuses a foreign Origin even with the token', () => {
    expect(authorizeUpgrade(req(`/ws/terminals/7?token=${TOKEN}`, { origin: 'https://evil.example' }), auth)).toMatchObject({ status: 403 });
    expect(authorizeUpgrade(req(`/ws/terminals/7?token=${TOKEN}`, { origin: 'null' }), auth)).toMatchObject({ status: 403 });
  });
  it('refuses other paths', () => {
    for (const u of ['/ws/terminals/', '/ws/terminals/abc', '/ws/terminals/7/x', '/ws/other/7']) {
      expect(authorizeUpgrade(req(`${u}?token=${TOKEN}`), auth)).toMatchObject({ status: 404 });
    }
  });
});

describe('client frames', () => {
  it('parses input and clamps resize; ignores anything else', () => {
    expect(parseClientFrame('{"t":"i","d":"ls\\r"}')).toEqual({ t: 'i', d: 'ls\r' });
    expect(parseClientFrame('{"t":"r","c":100000,"r":-5}')).toEqual({ t: 'r', c: 500, r: 1 });
    expect(parseClientFrame('{"t":"r","c":"x"}')).toEqual({ t: 'r', c: 120, r: 40 });
    expect(parseClientFrame('{"t":"x"}')).toBeNull();
    expect(parseClientFrame('not json')).toBeNull();
    expect(parseClientFrame('{"t":"i","d":5}')).toBeNull();
  });
});

describe('terminal WebSocket bridge (real http server, fake PTY)', () => {
  let close: (() => void) | null = null;
  let server: http.Server | null = null;
  afterEach(async () => { close?.(); await new Promise((r) => server?.close(r)); close = null; server = null; });

  async function start() {
    const ptys: { args: string[]; cols: number; rows: number; written: string[]; resized: number[][]; killed: boolean; emit: (d: string) => void }[] = [];
    server = http.createServer((_q, s) => { s.statusCode = 404; s.end(); });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const host = `127.0.0.1:${port}`;
    close = attachTerminalBridge(server, {
      token: TOKEN, allowedHosts: [host], allowedOrigins: [`http://${host}`],
      resolve: async (id) => (id === 1 ? { file: '/fake/tmux', args: ['-u', 'attach-session', '-t', '=ws-x'], cwd: '/', env: {} } : { status: 404, reason: 'terminal not found' }),
      spawn: (_f, args, o) => {
        let onData: (d: string) => void = () => {};
        const rec = { args, cols: o.cols, rows: o.rows, written: [] as string[], resized: [] as number[][], killed: false, emit: (d: string) => onData(d) };
        ptys.push(rec);
        const p: PtyLike = {
          onData: (cb) => { onData = cb; }, onExit: () => {}, write: (d) => rec.written.push(d),
          resize: (c, r) => rec.resized.push([c, r]), kill: () => { rec.killed = true; },
        };
        return p;
      },
    });
    return { port, host, ptys };
  }

  /** Resolves with the HTTP status of a refused upgrade, or 101 when it opened. */
  const attempt = (url: string, headers: Record<string, string> = {}) => new Promise<number>((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => { ws.close(); resolve(101); });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => resolve(-1));
  });

  it('refuses no token, a wrong token, a foreign Host and a foreign Origin — and never spawns a PTY', async () => {
    const { port, ptys } = await start();
    const base = `ws://127.0.0.1:${port}/ws/terminals/1`;
    expect(await attempt(base)).toBe(401);
    expect(await attempt(`${base}?token=nope`)).toBe(401);
    expect(await attempt(`${base}?token=${TOKEN}`, { host: 'evil.example' })).toBe(421);
    expect(await attempt(`${base}?token=${TOKEN}`, { origin: 'https://evil.example' })).toBe(403);
    expect(await attempt(`ws://127.0.0.1:${port}/ws/terminals/2?token=${TOKEN}`)).toBe(404);
    expect(ptys).toHaveLength(0);
  });

  it('survives a connection reset before the WebSocket is open (it ended the server, 16 Dec)', async () => {
    server = http.createServer();
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    let resolving: () => void = () => {};
    const reached = new Promise<void>((r) => { resolving = r; });
    const gone = new Promise<string>((r) => server!.on('connection', (s) => s.on('close', () => r('closed'))));
    close = attachTerminalBridge(server, {
      token: TOKEN, allowedHosts: [`127.0.0.1:${port}`], allowedOrigins: [],
      resolve: () => { resolving(); return new Promise(() => {}); },
      spawn: () => { throw new Error('must not spawn'); },
    });
    const c = net.connect(port, '127.0.0.1');
    c.write(`GET /ws/terminals/1?token=${TOKEN} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    await reached;
    c.resetAndDestroy();
    expect(await gone).toBe('closed');
  });

  it('carries the live events on /ws/events (a socket, so a tab holds no HTTP connection for them, PM #39)', async () => {
    server = http.createServer();
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const subs = new Set<(j: string) => void>();
    close = attachTerminalBridge(server, {
      token: TOKEN, allowedHosts: [`127.0.0.1:${port}`], allowedOrigins: [],
      resolve: async () => ({ status: 404, reason: 'x' }), spawn: () => { throw new Error('must not spawn'); },
      events: (send) => { subs.add(send); return () => { subs.delete(send); }; },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${TOKEN}`);
    await new Promise((r) => ws.on('open', r));
    const got = new Promise<string>((r) => ws.once('message', (d) => r(d.toString())));
    for (const s of subs) s('{"type":"atlas"}');
    expect(await got).toBe('{"type":"atlas"}');
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(subs.size).toBe(0);
    const bad = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=nope`);
    expect(await new Promise((r) => bad.on('error', () => r('refused')))).toBe('refused');
    // The page opens no EventSource: each one held one of Chrome's 6 connections per host.
    expect(fs.readFileSync(path.join(__dirname, '../web/src/api.ts'), 'utf8')).not.toMatch(/new EventSource/);
  });

  it('bridges bytes both ways, resizes, and only detaches the tmux client on close', async () => {
    const { port, host, ptys } = await start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminals/1?token=${TOKEN}&cols=90&rows=30`, { headers: { origin: `http://${host}` } });
    await new Promise((r) => ws.on('open', r));
    expect(ptys).toHaveLength(1);
    expect(ptys[0]).toMatchObject({ args: ['-u', 'attach-session', '-t', '=ws-x'], cols: 90, rows: 30 });
    const got = new Promise<string>((r) => ws.once('message', (d) => r(d.toString())));
    ptys[0].emit('hello from tmux');
    expect(await got).toBe('hello from tmux');
    ws.send(JSON.stringify({ t: 'i', d: 'ls\r' }));
    ws.send(JSON.stringify({ t: 'r', c: 132, r: 43 }));
    ws.send('garbage');
    await new Promise((r) => setTimeout(r, 50));
    expect(ptys[0].written).toEqual(['ls\r']);
    expect(ptys[0].resized).toEqual([[132, 43]]);
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(ptys[0].killed).toBe(true);
  });
});
