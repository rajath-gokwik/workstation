import { describe, expect, it } from 'vitest';
import { applyTeamUi } from '../web/src/team.ts';
import { teamUi } from '../server/team.ts';
import { actionNote, approvalFailure, checkingLabel, isExecuting, parked, signalLabel, sourcesLabel } from '../web/src/display.ts';

describe('signal label', () => {
  it('shows n/a for anything without a live signal', () => {
    expect(signalLabel(null, false)).toEqual({ text: 'n/a', tone: 'muted' });
    expect(signalLabel(undefined, undefined)).toEqual({ text: 'n/a', tone: 'muted' });
  });
  it('is red only for an alert that is still firing', () => {
    expect(signalLabel(false, true)).toEqual({ text: 'Still firing', tone: 'danger' });
    expect(signalLabel(false, false)).toEqual({ text: 'n/a', tone: 'muted' }); // a service request never shows red
    expect(signalLabel(true, true)).toEqual({ text: 'Recovered', tone: 'ok' });
  });
});

describe('action note box', () => {
  it('shows only the one-line note, or nothing', () => {
    expect(actionNote('waiting', 'Re-check after the dashboard redeploy.\nMore detail here', null)).toBe('Re-check after the dashboard redeploy.');
    // CHECKOUT-30597: a waiting item's own note was hidden, leaving just a terminal on the page.
    expect(actionNote('waiting', null, 'Nector API still timing out — close once it drops under 10.')).toBe('Nector API still timing out — close once it drops under 10.');
    expect(actionNote('not_ours', '', null)).toBeNull();
    expect(actionNote('investigating', 'x', 'Using search logs')).toBeNull();
  });
  it('keeps a short fixed line where a button needs it', () => {
    expect(actionNote('failed', null, 'Couldn\'t read the investigation result (invalid fields: verdict) · long error')).toBe('Investigation failed.');
    expect(actionNote('needs_reconciliation', null, null)).toMatch(/check Jira\/Slack by hand/);
    expect(actionNote('approved', 'x', 'Approved (dry run)')).toBe('Approved (dry run)');
  });
});

import { issueCounts } from '../web/src/display.ts';

describe('failed approval', () => {
  it('says why nothing was posted, only on a reply that is back to ready', () => {
    // CHECKOUT-31029, 17 Dec: three Approves failed and the page showed nothing.
    expect(approvalFailure('ready', 'Executor failed: couldn’t find X in Jira')).toBe('couldn’t find X in Jira');
    expect(approvalFailure('ready', "Not posted: #5 didn't finish first")).toBe("#5 didn't finish first");
    expect(approvalFailure('ready', 'Blocked — needs you: OK the fix')).toBeNull();
    expect(approvalFailure('approved', 'Executor failed: x')).toBeNull();
  });
});

describe('Issues page counters', () => {
  const today = new Date('2026-11-29T12:00:00+05:30');
  const i = (o: object) => ({ state: 'waiting', created_at: null, seen_at: '2026-11-29T06:00:00Z', updated_at: '2026-11-29T06:00:00Z', ...o });
  it('counts raised today by the ticket’s own date, open, and closed today', () => {
    const c = issueCounts([
      i({ created_at: '2026-11-27T10:00:00Z' }), // raised two days ago, picked up today → open, not raised today
      i({ created_at: '2026-11-29T05:00:00Z', state: 'investigating' }),
      i({ created_at: '2026-11-29T04:00:00Z', state: 'done', updated_at: '2026-11-29T10:00:00Z' }),
      i({ created_at: '2026-11-20T04:00:00Z', state: 'done', updated_at: '2026-11-21T10:00:00Z' }), // closed long ago
      i({ created_at: '2026-11-29T04:00:00Z', state: 'not_ours' }),
      i({ created_at: null, seen_at: '2026-11-29T07:00:00Z', state: 'ready' }), // no source date: first seen counts
    ], today);
    expect(c).toEqual({ raisedToday: 4, open: 3, closedToday: 1 });
  });
});

describe('executing approvals (#2)', () => {
  it('a live approval is executing until the executor moves it on; a dry run is not', () => {
    expect(isExecuting('approved', 'Executing')).toBe(true);
    expect(isExecuting('approved', 'Finishing: Move to Complete')).toBe(true);
    expect(isExecuting('approved', 'Approved (dry run)')).toBe(false);
    expect(isExecuting('done', 'Posted and verified')).toBe(false);
    expect(isExecuting('partial', 'Executing')).toBe(false);
  });
});

describe('refresh labels', () => {
  it('names the picked sources in header order; all three is the plain Refresh', () => {
    applyTeamUi(teamUi()); // the team plugin's channel names
    expect(sourcesLabel(['fire', 'jira'])).toBe('Jira + #fire');
    expect(sourcesLabel(['jira', 'health', 'fire'])).toBe('');
    expect(checkingLabel(['health'])).toBe('Checking #health…');
    expect(checkingLabel(['jira', 'health', 'fire'])).toBe('Checking…');
    expect(checkingLabel(undefined)).toBe('Checking…');
  });
});

describe('My PRs deploy fold (PM #34)', () => {
  it('folds every deploy-only PR, not the real ones', () => {
    for (const title of ['[DO NOT MERGE] dev deploy', 'DO NOT MERGE: dev_deploy (releases/stable for dev)', 'chore(deploy): releases/stable to a dev feature-deploy slot']) expect(parked({ title })).toBe(true);
    for (const title of ['feat: wallet key', 'fix: do not merge carts twice']) expect(parked({ title })).toBe(false);
  });
});
