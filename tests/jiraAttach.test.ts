import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildArgs, setSpawner } from '../server/claude.ts';
import { approvalHash, approve, ApprovalError, execute, parseJiraReadBack, plannedAction, verificationPasses } from '../server/executor.ts';
import { digestFiles, parseUpload, refOf, tabIdOf } from '../server/jiraAttach.ts';
import { reportsDir } from '../server/reports.ts';
import { attachFlags, ATTACH_CHROME_TOOLS } from '../server/toolPolicy.ts';
import { argAfter, fakeClaude, GOOD_RESULT, init, result, settle, tmpCtx, toolResult, toolUse, type FakeCall } from './helpers.ts';

afterEach(() => setSpawner(null));

// Fake claude and a fake browser only: nothing here touches Chrome or Jira.
const TEXT = GOOD_RESULT.draft.text;
const ATL = 'mcp__claude_ai_Atlassian__';
const CHROME = 'mcp__claude-in-chrome__';

function readyWithFiles(live = true) {
  const ctx = tmpCtx();
  ctx.config.executor.live = live;
  const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'Auto refunds report' })!;
  ctx.store.transition(id, 'investigating');
  const res = { ...GOOD_RESULT, recommended_action: 'reply_thread', draft: { ...GOOD_RESULT.draft, attachments: ['refunds.csv'] } };
  ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(res), inv_version: 1, draft_text: TEXT });
  const dir = reportsDir(ctx.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'refunds.csv'), 'order,amount\n1,10\n');
  fs.writeFileSync(path.join(dir, 'summary.pdf'), '%PDF-1.4 fake');
  fs.writeFileSync(path.join(dir, 'orders.csv'), 'working file');
  return { ctx, id, dir };
}

const isAttachRun = (c: FakeCall) => c.args.includes('--chrome');
const body = (files: string[]) => ({ action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, attachments: files });

/** A well-behaved browser run: makes the prompt's calls with the ids its results give. */
function browser(c: FakeCall, opts: { upload?: object; deviate?: number } = {}): object[] {
  const label = c.prompt.match(/oc-attach-[0-9a-f]{8}/)![0];
  const steps = c.prompt.split('\n').filter((l) => /^\d+\. mcp__/.test(l)).map((l) => {
    const [, tool, json] = l.match(/^\d+\. (\S+) (.*)$/)!;
    return { tool, input: JSON.parse(json.replace('<TAB_ID>', '7').replace('<REF>', 'ref_3')) };
  });
  const files = (steps[4].input.paths as string[]).map((p) => ({ id: '1', filename: path.basename(p), size: fs.statSync(p).size }));
  const results = [
    JSON.stringify({ availableTabs: [{ tabId: 7, title: 'New Tab', url: 'chrome://newtab/' }], tabGroupId: 1 }),
    'Navigated', 'ready', `button "${label}" [ref_3] type="file"\nlink [ref_4]`, 'Uploaded 1 file(s)',
    JSON.stringify(opts.upload ?? { ok: true, status: 200, attachments: files }), 'Closed tab 7',
  ];
  const out: object[] = [init(ATTACH_CHROME_TOOLS)];
  steps.forEach((s, i) => {
    const input = i === opts.deviate ? { ...s.input, url: 'https://evil.example/' } : s.input;
    out.push(toolUse(s.tool, input, `t${i}`), toolResult([{ type: 'text', text: results[i] }], `t${i}`));
  });
  return [...out, result('done')];
}

const jiraIssue = (files: string[]) => JSON.stringify({ issues: { nodes: [{ fields: {
  status: { name: 'Open' }, resolution: null, comment: { comments: [{ id: '9', body: TEXT }] }, attachment: files.map((filename) => ({ filename })),
} }] } });

/** Atlassian steps: makes exactly the planned call; the read-back shows `onTicket` attached. */
const atlassian = (c: FakeCall, onTicket: string[]) => {
  const tool = argAfter(c, '--allowedTools');
  const input = JSON.parse(c.prompt.slice(c.prompt.indexOf('{')));
  return [init([tool]), toolUse(tool, input), toolResult(tool === ATL + 'getJiraIssue' ? jiraIssue(onTicket) : 'ok'), result('{"ok": true}')];
};

describe('attaching report files with an approved Jira reply', () => {
  it('binds the approval to the files: a file changed after approval refuses the run', async () => {
    const { ctx, id, dir } = readyWithFiles();
    const calls = fakeClaude(() => [result('x')]);
    const files = digestFiles(dir, ['refunds.csv']);
    expect(approvalHash({ issue_id: id, action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, attachments: files }))
      .not.toBe(approvalHash({ issue_id: id, action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 }));
    // An approval recorded for the original file (as approve() does), executed after the file changed.
    ctx.store.transition(id, 'approved');
    const a = ctx.store.insertApproval({ issue_id: id, action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, dry_run: 0,
      hash: approvalHash({ issue_id: id, action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, attachments: files }), attachments: JSON.stringify(files) });
    fs.writeFileSync(path.join(dir, 'refunds.csv'), 'order,amount\n1,99999\n');
    await execute(ctx, a.id);
    expect(ctx.store.getApproval(a.id)!.status).toBe('refused');
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
    expect(calls).toHaveLength(0);
  });

  it('a deleted file refuses the run', async () => {
    const { ctx, id, dir } = readyWithFiles();
    const calls = fakeClaude(() => [result('x')]);
    const files = digestFiles(dir, ['refunds.csv']);
    ctx.store.transition(id, 'approved');
    const a = ctx.store.insertApproval({ issue_id: id, action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, dry_run: 0,
      hash: approvalHash({ issue_id: id, action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, attachments: files }), attachments: JSON.stringify(files) });
    fs.rmSync(path.join(dir, 'refunds.csv'));
    await execute(ctx, a.id);
    expect(JSON.parse(ctx.store.getApproval(a.id)!.result!).reason).toMatch(/gone/);
    expect(calls).toHaveLength(0);
  });

  it('refuses files outside the issue folder, unknown files, and files on a Slack draft', () => {
    const { ctx, id } = readyWithFiles(false);
    expect(() => approve(ctx, id, body(['../../console.db']))).toThrow(ApprovalError);
    expect(() => approve(ctx, id, body(['nope.csv']))).toThrow(/not found/);
    const sid = ctx.store.insertIssue({ source: 'fire', external_id: '1.2', title: 'x' })!;
    ctx.store.transition(sid, 'investigating');
    ctx.store.transition(sid, 'ready', null, { result_json: JSON.stringify({ ...GOOD_RESULT, draft: { channel: 'slack', target: 'thread', text: 'hi' } }), inv_version: 1, draft_text: 'hi' });
    const planned = plannedAction(ctx.store.getIssue(sid)!, ctx.store.result(ctx.store.getIssue(sid)!))!;
    expect(() => approve(ctx, sid, { action: planned.action, target: planned.target, text: 'hi', inv_version: 1, attachments: ['a.csv'] })).toThrow(/Jira reply/);
  });

  it('dry run lists the attach step and runs nothing', async () => {
    const { ctx, id } = readyWithFiles(false);
    const calls = fakeClaude(() => [result('x')]);
    approve(ctx, id, body(['refunds.csv', 'summary.pdf']));
    await settle(ctx);
    expect(calls).toHaveLength(0);
    const msg = ctx.store.messages('issue', id).at(-1)!.text;
    expect(msg).toMatch(/1\. Attach refunds\.csv, summary\.pdf \(Claude in Chrome\)\n2\. Add the comment/);
  });

  it('live: uploads in one Chrome run first, then comments, then verifies the files on the ticket', async () => {
    const { ctx, id, dir } = readyWithFiles();
    const calls = fakeClaude((c) => (isAttachRun(c) ? browser(c) : atlassian(c, ['refunds.csv', 'summary.pdf'])));
    const { approvalId } = approve(ctx, id, body(['refunds.csv', 'summary.pdf']));
    await settle(ctx);
    expect(isAttachRun(calls[0])).toBe(true);
    expect(argAfter(calls[0], '--add-dir')).toBe(dir);
    expect(argAfter(calls[0], '--tools')).toBe('Read');
    expect(calls.slice(1).map((c) => argAfter(c, '--allowedTools'))).toEqual([ATL + 'addCommentToJiraIssue', ATL + 'getJiraIssue']);
    expect(JSON.parse(calls[2].prompt.slice(calls[2].prompt.indexOf('{'))).fields).toContain('attachment');
    expect(ctx.store.getApproval(approvalId)!.status).toBe('done');
    expect(ctx.store.getIssue(id)!.state).toBe('done');
  });

  it('a failed upload posts nothing', async () => {
    const { ctx, id } = readyWithFiles();
    const calls = fakeClaude((c) => (isAttachRun(c) ? browser(c, { upload: { ok: false, status: 401, error: 'not logged in' } }) : atlassian(c, [])));
    approve(ctx, id, body(['refunds.csv']));
    await settle(ctx);
    expect(calls).toHaveLength(1);
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
    expect(ctx.store.getIssue(id)!.state_note).toMatch(/Jira refused the upload \(401\)/);
  });

  it('kills the browser run on any call that differs from the plan, and posts nothing', async () => {
    const { ctx, id } = readyWithFiles();
    const calls = fakeClaude((c) => (isAttachRun(c) ? browser(c, { deviate: 1 }) : atlassian(c, [])));
    approve(ctx, id, body(['refunds.csv']));
    await settle(ctx);
    expect(calls.kills).toContain('SIGTERM');
    expect(calls).toHaveLength(1);
    expect(ctx.store.getIssue(id)!.state_note).toMatch(/step 2 input differs/);
  });

  it('a file missing on the ticket after posting leaves the issue partial', async () => {
    const { ctx, id } = readyWithFiles();
    fakeClaude((c) => (isAttachRun(c) ? browser(c) : atlassian(c, ['refunds.csv'])));
    approve(ctx, id, body(['refunds.csv', 'summary.pdf']));
    await settle(ctx);
    expect(ctx.store.getIssue(id)!.state).toBe('partial');
    expect(ctx.store.messages('issue', id).at(-1)!.text).toMatch(/attachments MISSING: summary\.pdf/);
  });

  it('without attachments, the approval hash and steps are unchanged', async () => {
    const { ctx, id } = readyWithFiles();
    const calls = fakeClaude((c) => atlassian(c, []));
    approve(ctx, id, body([]));
    await settle(ctx);
    expect(calls.some(isAttachRun)).toBe(false);
    expect(JSON.parse(calls.at(-1)!.prompt.slice(calls.at(-1)!.prompt.indexOf('{'))).fields).not.toContain('attachment');
    expect(ctx.store.getIssue(id)!.state).toBe('done');
  });
});

describe('attach run policy and parsing', () => {
  it('allows only the six Chrome tools and Read on the issue folder; no write tools', () => {
    const f = attachFlags('/data/reports/4');
    expect(f.builtins).toEqual(['Read']);
    expect(f.allowed).toEqual([...ATTACH_CHROME_TOOLS, 'Read(//data/reports/4/**)']);
    for (const t of ['Write', 'Edit', ATL + 'addCommentToJiraIssue', CHROME + 'computer', CHROME + 'form_input', CHROME + 'browser_batch']) expect(f.disallowed).toContain(t);
    const args = buildArgs({ bin: 'claude', cwd: '/', prompt: '', model: null, maxTurns: 1, timeoutSec: 1, tools: f, chrome: true, addDirs: ['/data/reports/4'] });
    expect(args.slice(-3)).toEqual(['--chrome', '--add-dir', '/data/reports/4']);
    expect(buildArgs({ bin: 'claude', cwd: '/', prompt: '', model: null, maxTurns: 1, timeoutSec: 1, tools: f })).not.toContain('--chrome');
  });

  it('parses tab ids, refs and the upload response strictly', () => {
    expect(tabIdOf('{"availableTabs":[{"tabId":5,"url":"https://x"},{"tabId":9,"url":"chrome://newtab/"}]}')).toBe(9);
    expect(tabIdOf('not json')).toBeNull();
    expect(refOf('button "oc-attach-ab12cd34" [ref_12] type="file"', 'oc-attach-ab12cd34')).toBe('ref_12');
    expect(refOf('button "other" [ref_1]', 'oc-attach-ab12cd34')).toBeNull();
    const files = [{ name: 'a.csv', size: 3, sha256: 'x' }];
    expect(parseUpload('{"ok":true,"attachments":[{"id":"1","filename":"a.csv","size":3}]}', files).ok).toBe(true);
    expect(parseUpload('{"ok":true,"attachments":[{"id":"1","filename":"a.csv","size":4}]}', files).ok).toBe(false);
    expect(parseUpload('{"ok":false,"status":403,"error":"XSRF check failed"}', files).detail).toMatch(/403/);
  });

  it('read-back requires every attached file on the ticket', () => {
    const v = parseJiraReadBack(jiraIssue(['a.csv']), TEXT, ['a.csv', 'b.pdf']);
    expect(v.attachmentsMissing).toEqual(['b.pdf']);
    expect(verificationPasses('jira_comment', v)).toBe(false);
    expect(verificationPasses('jira_comment', parseJiraReadBack(jiraIssue(['a.csv', 'b.pdf']), TEXT, ['a.csv', 'b.pdf']))).toBe(true);
  });
});
