// His own corrections in Claude Code transcripts ("shorter", "not like this i need a flow diagram"), for the maintenance
// pass: each one about how he wants things shown or done must be in his personal layer (~/.claude/CLAUDE.md). On 6 Dec he
// had repeated "visual, not text" for weeks because lessons landed in task skills and per-folder memories no other session
// reads; the wrap-ups now route them, and this catches what a wrap-up missed.
import fs from 'node:fs';
import path from 'node:path';
import { getProjectsRoot } from './sessions/transcript.ts';

export interface Correction { at: string; folder: string; text: string }

const CORRECTION = /\b(shorter|too (big|long|much)|not like this|i (don'?t|do not) like|(something|somehting) (visual|else)|not this doc|i (already|have) (told|said|mentioned)|you should have|why did you|keep it short|i said)\b/i;
/** Lines the console or a skill types, not him. */
const TYPED_BY_CONSOLE = /^(Wrap up|Re-check|New item|New activity|This session's work is done|Fresh start|Maintenance pass|Investigate |Rajath opened|Run these)/;

function typedText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content.filter((c) => c && c.type === 'text').map((c) => String(c.text));
  return parts.length ? parts.join(' ') : null;
}

/** His typed messages since `sinceMs` that read as a correction, oldest first. Short ones only (a paste is not a correction). */
export function findCorrections(sinceMs: number, maxLen = 400): Correction[] {
  const root = getProjectsRoot();
  const out: Correction[] = [];
  let folders: string[] = [];
  try { folders = fs.readdirSync(root); } catch { return out; }
  for (const folder of folders) {
    let files: string[] = [];
    try { files = fs.readdirSync(path.join(root, folder)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(root, folder, f);
      try { if (fs.statSync(file).mtimeMs < sinceMs) continue; } catch { continue; }
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.includes('"type":"user"')) continue;
        let d: { timestamp?: string; message?: { content?: unknown } };
        try { d = JSON.parse(line); } catch { continue; }
        const at = d.timestamp ?? '';
        if (!at || Date.parse(at) < sinceMs) continue;
        const text = typedText(d.message?.content)?.trim();
        if (!text || text.length > maxLen || text.startsWith('<') || TYPED_BY_CONSOLE.test(text)) continue;
        if (CORRECTION.test(text)) out.push({ at, folder, text });
      }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}
