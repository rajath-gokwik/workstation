// SSH tunnels to a database behind a bastion: `ssh -N -L 127.0.0.1:<local>:<host>:<port> user@bastion`.
// Uses ~/.ssh keys/agent only (BatchMode=yes: never prompts), fails fast when the forward can't be set up
// (ExitOnForwardFailure=yes), is reused per (bastion, target), and closes after an idle period.
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';

export interface TunnelSpec { bastion: string; sshUser: string | null; sshPort: number | null; host: string; port: number }

const HOSTISH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const USERISH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateTunnel(s: TunnelSpec): string | null {
  if (!HOSTISH.test(s.bastion)) return 'SSH host must be a plain host name.';
  if (s.sshUser && !USERISH.test(s.sshUser)) return 'SSH user must be a plain user name.';
  if (!HOSTISH.test(s.host)) return 'Host must be a plain host name.';
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return 'Port must be 1-65535.';
  if (s.sshPort != null && (!Number.isInteger(s.sshPort) || s.sshPort < 1 || s.sshPort > 65535)) return 'SSH port must be 1-65535.';
  return null;
}

/** The exact argv for ssh (no shell involved). */
export function sshArgs(s: TunnelSpec, localPort: number): string[] {
  const bad = validateTunnel(s);
  if (bad) throw new Error(bad);
  return [
    '-N', '-L', `127.0.0.1:${localPort}:${s.host}:${s.port}`,
    '-o', 'ExitOnForwardFailure=yes', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
    ...(s.sshPort ? ['-p', String(s.sshPort)] : []),
    '--', s.sshUser ? `${s.sshUser}@${s.bastion}` : s.bastion,
  ];
}

export type SshSpawner = (args: string[]) => ChildProcess;
const spawnSsh: SshSpawner = (args) => nodeSpawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] });

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1000, () => done(false));
  });
}

function explain(stderr: string): string {
  const s = stderr.trim();
  if (/Host key verification failed/i.test(s)) return 'SSH host key unknown — connect once from a terminal (ssh user@bastion) to accept it.';
  if (/Permission denied/i.test(s)) return 'SSH permission denied — your ~/.ssh key or agent is not accepted by the bastion.';
  if (/Could not resolve hostname/i.test(s)) return 'SSH host name does not resolve.';
  return s ? `SSH tunnel failed: ${s.split('\n').slice(-2).join(' ').slice(0, 300)}` : 'SSH tunnel failed.';
}

interface Tunnel { key: string; localPort: number; child: ChildProcess; lastUsed: number }

export class Tunnels {
  private open = new Map<string, Tunnel>();
  private opening = new Map<string, Promise<number>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private idleMs: number, private readyTimeoutMs = 15_000) {}

  static key(s: TunnelSpec): string { return `${s.sshUser ?? ''}@${s.bastion}:${s.sshPort ?? 22}->${s.host}:${s.port}`; }

  count(): number { return this.open.size; }

  /** Local port forwarding to the target, reusing a live tunnel. */
  async get(s: TunnelSpec): Promise<number> {
    const key = Tunnels.key(s);
    const t = this.open.get(key);
    if (t && t.child.exitCode === null && !t.child.killed) { t.lastUsed = Date.now(); return t.localPort; }
    if (t) this.open.delete(key);
    const pending = this.opening.get(key);
    if (pending) return pending;
    const p = this.start(key, s).finally(() => this.opening.delete(key));
    this.opening.set(key, p);
    return p;
  }

  private async start(key: string, s: TunnelSpec): Promise<number> {
    const localPort = await freePort();
    const child = spawnSsh(sshArgs(s, localPort));
    let stderr = '';
    let exited = false;
    child.stderr?.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
    child.on('exit', () => { exited = true; if (this.open.get(key)?.child === child) this.open.delete(key); });
    child.on('error', (e) => { exited = true; stderr += e.message; });
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (exited) throw new Error(explain(stderr));
      if (await canConnect(localPort)) {
        this.open.set(key, { key, localPort, child, lastUsed: Date.now() });
        this.ensureTimer();
        return localPort;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    child.kill('SIGTERM');
    throw new Error(`SSH tunnel not ready after ${Math.round(this.readyTimeoutMs / 1000)}s.`);
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.reapIdle(), 30_000);
    this.timer.unref();
  }

  reapIdle(now = Date.now()): number {
    let n = 0;
    for (const [k, t] of this.open) {
      if (now - t.lastUsed > this.idleMs) { t.child.kill('SIGTERM'); this.open.delete(k); n++; }
    }
    if (!this.open.size && this.timer) { clearInterval(this.timer); this.timer = null; }
    return n;
  }

  closeAll(): void {
    for (const t of this.open.values()) { try { t.child.kill('SIGTERM'); } catch { /* gone */ } }
    this.open.clear();
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
