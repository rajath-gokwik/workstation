import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadGuide } from '../server/guide/content.ts';
import { findMessage, MESSAGES, msg, staticPrefix, type MessageId } from '../server/messages.ts';
import { ROOT } from '../server/paths.ts';

const guide = loadGuide();
const troubleshootingKeys = new Set(guide.docs.filter((d) => d.section === 'troubleshooting').flatMap((d) => d.items.flatMap((i) => i.meta.keys ?? [])));

/** Every source file whose strings can reach the UI (server code and the web app). */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(rel);
    return /\.(ts|tsx)$/.test(e.name) ? [rel] : [];
  });
}

// Literal strings in places that show text to you: thrown errors, `error:` replies, watcher pauses,
// banners, run aborts/refusals, issue failure notes and executor abort reasons.
const PATTERNS = [
  /new [A-Z]?\w*Error\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /\brefuse\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /\berror:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /\.pause\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /banners\.push\(\{\s*text:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /\babort\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /\bres\.error\s*\?\?=\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /\babortReason = (['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
  /\bfail\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g,
];
// Strings that are not user-facing (internal invariants, test-only, dev log lines).
const IGNORE = [/^issue \$\{id\} not found$/, /^tests must not/, /^unknown$/, /^failed$/];

function scanned(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const f of [...sourceFiles('server'), ...sourceFiles('web/src')]) {
    if (f.endsWith('server/messages.ts') || f.endsWith('server/prompts.ts')) continue;
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const re of PATTERNS) for (const m of src.matchAll(re)) {
      const text = m[2];
      if (IGNORE.some((r) => r.test(text))) continue;
      if (staticPrefix(text).length < 6) continue; // e.g. `${connectorDown.join(…)}` — nothing literal to match
      out.push({ file: f, text });
    }
  }
  return out;
}

const covers = (code: string) => {
  const p = staticPrefix(code);
  return Object.values(MESSAGES).some((m) => {
    const r = staticPrefix(m.text);
    return r === p || (p.startsWith(r) && r.length >= 8) || (r.startsWith(p) && p.length >= 8);
  });
};

describe('messages registry', () => {
  it('every banner and error has a troubleshooting entry', () => {
    const missing = (Object.keys(MESSAGES) as MessageId[]).filter((id) => !troubleshootingKeys.has(id));
    expect(missing).toEqual([]);
  });

  it('troubleshooting entries only reference real messages', () => {
    expect([...troubleshootingKeys].filter((k) => !(k in MESSAGES))).toEqual([]);
  });

  it('every user-visible string literal in the code is in the registry', () => {
    const found = scanned();
    expect(found.length).toBeGreaterThan(60);
    expect(found.filter((s) => !covers(s.text)).map((s) => `${s.file}: ${s.text}`)).toEqual([]);
  });

  it('fills placeholders and maps shown text back to its entry', () => {
    expect(msg('guard.fiveHour', { pct: 72, limit: 70 })).toBe('Claude 5-hour usage is at 72% (pause at 70%).');
    expect(findMessage('Watcher paused: Claude 5-hour usage is at 72% (pause at 70%).')).toBe('banner.watcherPaused');
    expect(findMessage('Collector failed: boom. Check that `claude` is signed in, then turn the watcher back on.')).toBe('watcher.collectorFailed');
    expect(findMessage('totally unrelated')).toBeNull();
  });

  it('placeholders are ${name}: a bare {name} is never filled in (2 Dec: reopened/gradeRetry/badTarget/readFailed)', async () => {
    const { MESSAGES } = await import('../server/messages.ts');
    const bare = Object.entries(MESSAGES).filter(([, m]) => /(^|[^$]){\w+}/.test(m.text)).map(([k]) => k);
    expect(bare).toEqual([]);
  });
});
