import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** Single-instance PID lock. Throws if another live process holds it. */
export function acquireLock(dataDir: string): () => void {
  const file = path.join(dataDir, 'server.pid');
  if (fs.existsSync(file)) {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    let alive = false;
    if (pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    }
    if (alive) throw new Error(`Another Workstation is running (pid ${pid}). Stop it first.`);
    fs.rmSync(file, { force: true });
  }
  fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
  return () => {
    try { if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file); } catch { /* gone */ }
  };
}

/** Random per-install bearer token, chmod 600. */
export function loadOrCreateToken(dataDir: string): string {
  const file = path.join(dataDir, 'token');
  if (fs.existsSync(file)) {
    fs.chmodSync(file, 0o600);
    return fs.readFileSync(file, 'utf8').trim();
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  return token;
}

export function ensureDataDir(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
}
