import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findCorrections } from '../server/corrections.ts';
import { setProjectsRoot } from '../server/sessions/transcript.ts';

const user = (text: string, ts: string) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });

describe('findCorrections: his own corrections in session transcripts, for the maintenance pass', () => {
  afterEach(() => setProjectsRoot(null));
  it('finds typed corrections since a date, skips console-typed lines, tool results and old ones', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    fs.mkdirSync(path.join(root, '-a'));
    fs.mkdirSync(path.join(root, '-b'));
    fs.writeFileSync(path.join(root, '-a', 's1.jsonl'), [
      user('shorter', '2026-12-05T10:00:00Z'),
      user('i want somehting visual not this doc', '2026-12-05T11:00:00Z'),
      user('Wrap up: CHECKOUT-1 is done — shorter reply posted', '2026-12-05T12:00:00Z'),
      user('too big. just tell branch and commit', '2026-11-01T10:00:00Z'),
      JSON.stringify({ type: 'user', timestamp: '2026-12-05T13:00:00Z', message: { content: [{ type: 'tool_result', content: 'not like this' }] } }),
    ].join('\n'));
    fs.writeFileSync(path.join(root, '-b', 's2.jsonl'), [user('ok go ahead', '2026-12-05T10:00:00Z'), user('not like this i need a flow diagram', '2026-12-06T09:00:00Z')].join('\n'));
    setProjectsRoot(root);
    const got = findCorrections(Date.parse('2026-12-01'));
    expect(got.map((c) => c.text)).toEqual(['shorter', 'i want somehting visual not this doc', 'not like this i need a flow diagram']);
    expect(got.at(-1)!.folder).toBe('-b');
  });
});
