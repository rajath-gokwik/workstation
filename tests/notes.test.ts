import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileNameFor, Notes, titleOf } from '../server/notes.ts';

const tmp = () => {
  const n = new Notes(fs.mkdtempSync(path.join(os.tmpdir(), 'notes-')));
  n.git = async () => {};
  return n;
};

describe('notes', () => {
  it('names files after the first line, renames on a new title, never overwrites another note', () => {
    expect(titleOf('\n# Deploy steps\nx')).toBe('Deploy steps');
    expect(fileNameFor('a/b: c')).toBe('a b c.md');
    const n = tmp();
    const { name } = n.create('');
    expect(name).toBe('Untitled.md');
    expect(n.save(name, '# Deploy steps\n- one').name).toBe('Deploy steps.md');
    const other = n.create('# Deploy steps\nagain').name;
    expect(other).toBe('Deploy steps 2.md');
    expect(n.save('Deploy steps.md', '# Deploy steps\n- one\n- two').name).toBe('Deploy steps.md');
    expect(fs.readFileSync(path.join(n.dir, 'Deploy steps.md'), 'utf8')).toBe('# Deploy steps\n- one\n- two');
  });
  it('deletes a note (#87); its folder is a git repo, so the autosave commit keeps it recoverable', () => {
    const n = tmp();
    const { name } = n.create('# Scratch\nx');
    n.remove(name);
    expect(fs.existsSync(path.join(n.dir, name))).toBe(false);
    expect(() => n.remove(name)).toThrow(/not found/);
    expect(() => n.remove('../x.md')).toThrow();
  });
  it('lists newest first, searches text, refuses paths outside the folder', () => {
    const n = tmp();
    n.create('# Alpha\ncoupon bug');
    n.create('# Beta\nnothing');
    fs.utimesSync(path.join(n.dir, 'Alpha.md'), new Date(2020, 1, 1), new Date(2020, 1, 1));
    expect(n.list().map((x) => x.title)).toEqual(['Beta', 'Alpha']);
    expect(n.list('coupon').map((x) => x.title)).toEqual(['Alpha']);
    expect(() => n.read('../x.md')).toThrow(/bad note name/);
    expect(() => n.read('x.txt')).toThrow(/bad note name/);
  });
  it('sessions write through notes_write and read through notes_read', () => {
    const n = tmp();
    expect(n.tool('notes_write', { text: '# From a session\nhi' })).toBe('Saved as From a session.md.');
    expect((n.tool('notes_read', { name: 'From a session.md' }) as { text: string }).text).toContain('hi');
    expect((n.tool('notes_search', { query: 'hi' }) as unknown[]).length).toBe(1);
  });
});
