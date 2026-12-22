import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { applyChange, Knowledge } from '../server/knowledge.ts';
import { Brain } from '../server/brain.ts';
import { Sleep } from '../server/sleep.ts';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-'));
  const file = path.join(dir, 'dev-env.md');
  fs.writeFileSync(file, '# Dev\n\n## Feature deploys (colour envs)\n\n- old rule\n\n## UAT (= sandbox)\n\n- uat rule\n');
  const db = new DatabaseSync(':memory:');
  new Sleep({} as never, db, new Brain(db), () => [file]); // owns skill_proposals
  const k = new Knowledge(db);
  const calls: string[] = [];
  k.git = async (_cwd, args) => { calls.splice(calls.length, 0, args[0]); };
  const add = (kind: string, change: string, after = '') => Number(db.prepare("INSERT INTO skill_proposals (at, target, change, why, kind, after) VALUES ('t', ?, ?, 'w', ?, ?)").run(file, change, kind, after).lastInsertRowid);
  return { file, db, k, calls, add };
}

describe('overnight proposals', () => {
  it('puts a change after its anchor line, else at the end', () => {
    expect(applyChange('a\nb\nc\n', 'x', 'b')).toBe('a\nb\nx\nc\n');
    expect(applyChange('a\nb\n', 'x', 'nope')).toBe('a\nb\nx\n');
    expect(applyChange('a\nb\n', 'B', '', 'b')).toBe('a\nB\n');
  });

  it('Accept writes the (edited) change and commits it; Skip only records; neither twice', async () => {
    const { file, db, k, calls, add } = setup();
    const id = add('change', '- new rule', '- old rule');
    await k.accept(id, '- new rule, edited');
    expect(fs.readFileSync(file, 'utf8')).toContain('- old rule\n- new rule, edited\n');
    expect(calls).toEqual(['rev-parse', 'add', 'commit']);
    await expect(k.accept(id)).rejects.toThrow(/already/);
    const s = add('change', '- skip me');
    k.skip(s);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('skip me');
    expect((db.prepare('SELECT status FROM skill_proposals WHERE id = ?').get(s) as { status: string }).status).toBe('skipped');
  });
});
