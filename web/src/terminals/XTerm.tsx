import { useEffect, useRef, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import '@xterm/xterm/css/xterm.css';
import { api } from '../api.ts';

// The app's tokens as an ANSI palette (styles.css + the mockup's terminal colours).
const THEME: ITheme = {
  background: '#050506', foreground: '#D4D4DA', cursor: '#B4B4BC', cursorAccent: '#050506',
  selectionBackground: 'rgba(142,149,255,.32)', selectionInactiveBackground: 'rgba(142,149,255,.16)',
  black: '#1E1E24', red: '#F26B6B', green: '#5BD49A', yellow: '#F0B35A', blue: '#8E95FF', magenta: '#C58BFF', cyan: '#6FC8D8', white: '#D4D4DA',
  brightBlack: '#5E5E68', brightRed: '#F59A9A', brightGreen: '#86E3B5', brightYellow: '#F5C987', brightBlue: '#AEB3FF', brightMagenta: '#D6ADFF', brightCyan: '#9ADCE7', brightWhite: '#F2F2F4',
};

export type Conn = 'connecting' | 'open' | 'reconnecting' | 'ended';

/**
 * xterm.js attached to /ws/terminals/:id. Reconnects with backoff when the socket drops (server restart, sleep);
 * a clean "detached" close means the tmux session itself ended.
 */
export function XTerm({ id, onConn }: { id: number; onConn: (c: Conn) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const onConnRef = useRef(onConn);
  onConnRef.current = onConn;

  useEffect(() => {
    const el = host.current!;
    const term = new Terminal({
      fontFamily: "'SF Mono', ui-monospace, Menlo, 'JetBrains Mono', monospace", fontSize: 13, lineHeight: 1.25, letterSpacing: 0,
      theme: THEME, cursorBlink: true, cursorStyle: 'bar', scrollback: 5000, allowProposedApi: true,
      // tmux has the mouse (wheel scrolls its history, drag copies via OSC 52); ⌥-drag selects in the browser instead.
      macOptionClickForcesSelection: true, macOptionIsMeta: false, rightClickSelectsWord: true, drawBoldTextInBrightColors: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((e, uri) => { e.preventDefault(); window.open(uri, '_blank', 'noopener,noreferrer'); }));
    term.loadAddon(new ClipboardAddon());
    term.open(el);
    try { fit.fit(); } catch { /* not laid out yet */ }

    let ws: WebSocket | null = null;
    let disposed = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tick: ReturnType<typeof setInterval> | null = null;
    const send = (m: object) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };

    const connect = () => {
      if (disposed) return;
      onConnRef.current(attempt ? 'reconnecting' : 'connecting');
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const q = new URLSearchParams({ token: window.__ONCALL_TOKEN__ ?? '', cols: String(term.cols), rows: String(term.rows) });
      const sock = new WebSocket(`${proto}//${location.host}/ws/terminals/${id}?${q}`);
      ws = sock;
      sock.binaryType = 'arraybuffer';
      let opened = false;
      sock.onopen = () => {
        opened = true;
        attempt = 0;
        setRetryIn(null);
        term.reset(); // tmux redraws the whole screen on attach
        onConnRef.current('open');
        send({ t: 'r', c: term.cols, r: term.rows });
        term.focus();
      };
      sock.onmessage = (m) => term.write(typeof m.data === 'string' ? m.data : new Uint8Array(m.data as ArrayBuffer));
      sock.onclose = (e) => {
        if (disposed || ws !== sock) return;
        // The tmux client exited by itself after a good connection: the session is gone.
        if (opened && e.code === 1000) { onConnRef.current('ended'); return; }
        // Otherwise ask the API: down (server restarting) → keep retrying; session not running → stop here.
        void api<{ status: string }>('GET', `/api/terminals/${id}`).then(
          (t) => (t.status === 'stopped' ? 'gone' : 'retry'),
          (err) => (/not found/i.test((err as Error).message) ? 'gone' : 'retry'),
        ).then((next) => {
          if (disposed || ws !== sock) return;
          if (next === 'gone') { setRetryIn(null); onConnRef.current('ended'); return; }
          attempt++;
          onConnRef.current('reconnecting');
          let left = Math.min(10, 2 ** Math.min(attempt - 1, 4));
          setRetryIn(left);
          tick = setInterval(() => { left -= 1; setRetryIn(Math.max(left, 0)); }, 1000);
          timer = setTimeout(() => { if (tick) clearInterval(tick); connect(); }, left * 1000);
        });
      };
    };

    const dataSub = term.onData((d) => send({ t: 'i', d }));
    const resizeSub = term.onResize(({ cols, rows }) => send({ t: 'r', c: cols, r: rows }));
    let raf = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { try { fit.fit(); } catch { /* hidden */ } }); });
    ro.observe(el);
    connect();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      if (tick) clearInterval(tick);
      cancelAnimationFrame(raf);
      ro.disconnect();
      dataSub.dispose();
      resizeSub.dispose();
      ws?.close(); // detaches this tmux client only; the session keeps running
      term.dispose();
    };
  }, [id]);

  return (
    <>
      <div ref={host} style={{ flex: 1, minWidth: 0, height: '100%' }} />
      {retryIn != null && (
        <div className="oc-term-overlay" role="status">
          <span>Connection lost — the session is still running in tmux.</span>
          <span style={{ fontSize: 12, color: 'var(--t3)' }}>Reconnecting{retryIn > 0 ? ` in ${retryIn}s` : '…'}</span>
        </div>
      )}
    </>
  );
}
