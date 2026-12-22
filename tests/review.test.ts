import { reviewMeta, reviewStage } from '../web/src/sessions/reviewRow.ts';
import { describe, expect, it } from 'vitest';
import { reviewPrompt } from '../server/sessions/prompts.ts';
import { ticketIn } from '../server/team.ts';
import { draftFrom, postReview, reviewPayload, type ReviewDraft } from '../server/sessions/review.ts';

const PR = 'https://github.com/GoKwik/api/pull/812';
const SHA = 'a'.repeat(40);

const draft = (): ReviewDraft => draftFrom(PR, {
  verdict: 'REQUEST_CHANGES', summary: 'Guard skipped for gift cards.',
  findings: [{ path: 'cart.ts', line: 214, severity: 'high', body: 'Gift cards skip the guard.' }, { path: 'x.ts', line: 0, body: 'bad line' }, { path: 'apply.ts', line: 88, severity: 'nit', body: 'Log on success path.' }],
}, SHA)!;

/** A fake GitHub: records calls, answers the review read-back with what was posted (or `tamper`). */
function fakeGh(tamper: { state?: string; comments?: number } = {}) {
  const calls: { args: string[]; stdin?: string }[] = [];
  let posted: { event: string; body: string; comments: unknown[] } | null = null;
  const gh = async (args: string[], stdin?: string) => {
    calls.push({ args, stdin });
    const path = args[1];
    if (args.includes('.head.sha')) return { code: 0, stdout: `${SHA}\n`, stderr: '' };
    if (path.endsWith('/reviews') && args.includes('POST')) { posted = JSON.parse(stdin!); return { code: 0, stdout: JSON.stringify({ id: 5, html_url: `${PR}#pullrequestreview-5` }), stderr: '' }; }
    if (path.endsWith('/reviews/5/comments')) return { code: 0, stdout: String(tamper.comments ?? posted!.comments.length), stderr: '' };
    if (path.endsWith('/reviews/5')) return { code: 0, stdout: JSON.stringify({ state: tamper.state ?? { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' }[posted!.event], body: posted!.body }), stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { gh, calls };
}

describe('code review', () => {
  it('a draft keeps only findings on a real line', () => {
    expect(draft().findings.map((f) => [f.id, f.path, f.severity])).toEqual([[1, 'cart.ts', 'high'], [3, 'apply.ts', 'nit']]);
    expect(draftFrom(PR, { verdict: 'LGTM', summary: 'x' }, null)).toBeNull();
  });

  it('the payload carries only ticked findings, in his wording, on the current head', () => {
    const p = reviewPayload(draft(), { verdict: 'COMMENT', body: ' Looks close. ', findings: [{ id: 3, body: 'Drop this log.' }, { id: 99, body: 'unknown' }] }, SHA);
    expect(p).toEqual({ commit_id: SHA, event: 'COMMENT', body: 'Looks close.', comments: [{ path: 'apply.ts', line: 88, side: 'RIGHT', body: 'Drop this log.' }] });
  });

  it('posts one review through gh api on stdin and reads it back', async () => {
    const { gh, calls } = fakeGh();
    const out = await postReview(draft(), { verdict: 'REQUEST_CHANGES', body: 'Guard skipped.', findings: [{ id: 1, body: 'Gift cards skip the guard.' }] }, gh);
    expect(out).toEqual({ url: `${PR}#pullrequestreview-5`, head: SHA, comments: 1 });
    const post = calls.find((c) => c.args.includes('POST'))!;
    expect(post.args).toEqual(['api', 'repos/GoKwik/api/pulls/812/reviews', '--method', 'POST', '--input', '-']);
    expect(JSON.parse(post.stdin!).event).toBe('REQUEST_CHANGES');
  });

  it('a read-back that does not match is an error, naming the review to check', async () => {
    const { gh } = fakeGh({ comments: 0 });
    await expect(postReview(draft(), { verdict: 'APPROVE', body: 'ok', findings: [{ id: 1, body: 'x' }] }, gh)).rejects.toThrow(/read-back doesn't match.*pullrequestreview-5/);
  });
});

describe('Reviews list rows (#88)', () => {
  it('names, second line and stage', async () => {
    const { reviewName } = await import('../server/sessions/review.ts');
    expect(reviewName('feat(checkout): send SDK device_info')).toBe('Send SDK device_info');
    expect(reviewName('fix!: x')).toBe('X');
    expect(reviewName('CHECKOUT-1 plain title')).toBe('Plain title');
    expect(reviewName('feat(edit-order): accept email and address type on address edits (CHECKOUT-30619)')).toBe('Accept email and address type on address edits');
    const j = (o: object) => JSON.stringify({ pr: 'https://github.com/gokwik/gokwik.pdp/pull/879', ...o });
    expect(reviewMeta(j({ author: 'kanishk' }))).toBe('gokwik.pdp#879 · kanishk');
    expect(reviewMeta(null)).toBeNull();
    expect([j({}), j({ proposed: true }), j({ proposed: true, posted: {} }), j({ posted: {}, rereview_head: 'b' })].map(reviewStage)).toEqual(['Drafting', 'To post', 'Posted', 'New commits']);
    const pr = (n: number, o: object) => ({ pr: `https://github.com/gokwik/api/pull/${n}`, ...o });
    expect(reviewStage(JSON.stringify([pr(1, { proposed: true, posted: {} }), pr(2, { proposed: true }), pr(3, { proposed: true, posted: {} })]))).toBe('1 of 3 to post');
  });
});


describe('review flow diff', () => {
  it('keeps steps on named lanes with their change marks, drops the rest', async () => {
    const { flowFrom } = await import('../server/sessions/review.ts');
    expect(flowFrom({ lanes: ['browser', 'core'], today: [{ from: 'browser', to: 'core', label: 'GET /cart' }, { from: 'x', to: 'core', label: 'bad' }],
      new: [{ from: 'browser', to: 'core', label: 'GET /cart?v=2', change: 'changed' }, { from: 'core', to: 'core', label: 'cache', change: 'bogus' }] }))
      .toEqual({ lanes: ['browser', 'core'], today: [{ from: 'browser', to: 'core', label: 'GET /cart' }],
        next: [{ from: 'browser', to: 'core', label: 'GET /cart?v=2', change: 'changed' }, { from: 'core', to: 'core', label: 'cache' }] });
    expect(flowFrom({ lanes: ['one'], today: [], new: [] })).toBeNull();
    expect(flowFrom(undefined)).toBeNull();
  });
});

describe('review ticket', () => {
  it('takes the ticket key the PR title names, so the review page links to Jira', () => {
    expect(ticketIn(['feat(order-cancel): accept optional customer_id on cancel API (CHECKOUT-30708)'])).toBe('CHECKOUT-30708');
    expect(ticketIn(['no key here', 'fix: CHECKOUT-12 retry'])).toBe('CHECKOUT-12');
    expect(ticketIn(['refetch product state'])).toBeNull();
  });
});

describe('review prompt', () => {
  it('asks for the flow when the PR changes how a request moves', () => {
    expect(reviewPrompt([PR])).toContain('flow: today vs with the PR');
  });
});
