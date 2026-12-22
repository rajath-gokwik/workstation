import fs from 'node:fs';
import path from 'node:path';

/**
 * The built page with the token injected. Re-read when index.html changes, so `npm run build` without a restart
 * never serves a page that points at deleted asset files (a blank screen).
 */
export function pageHtml(distDir: string, token: string): () => string {
  const file = path.join(distDir, 'index.html');
  let cached = { mtimeMs: -1, html: '' };
  return () => {
    let mtimeMs = cached.mtimeMs;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* mid-build: keep the last good page */ }
    if (mtimeMs !== cached.mtimeMs) {
      try {
        const raw = fs.readFileSync(file, 'utf8');
        cached = { mtimeMs, html: raw.replace('</head>', `<script>window.__ONCALL_TOKEN__=${JSON.stringify(token)}</script></head>`) };
      } catch { /* keep the last good page */ }
    }
    return cached.html;
  };
}
