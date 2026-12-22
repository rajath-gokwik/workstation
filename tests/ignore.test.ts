import { describe, expect, it } from 'vitest';
import { ignoreIncident } from '../server/incidents.ts';
import { IGNORED } from '../server/wrapup.ts';
import { tmpCtx } from './helpers.ts';

describe('Ignore on an incident', () => {
  it('takes its Slack posts along and leaves its open Jira tickets standing alone, so the ignored row goes', () => {
    const { store } = tmpCtx();
    const add = (source: 'health' | 'fire' | 'jira', n: string, parent_id: number | null, state: 'new' | 'joined' = 'new') => store.insertIssue({ source, external_id: n, title: n, parent_id }, state)!;
    const root = add('health', 'h1', null);
    const post = add('fire', 'f1', root);
    const alert = add('health', 'h2', root, 'joined');
    const fresh = add('jira', 'CHECKOUT-1', root);
    const carded = add('jira', 'CHECKOUT-2', root);
    store.transition(carded, 'investigating'); store.transition(carded, 'ready');
    const closed = add('jira', 'CHECKOUT-3', root);
    store.transition(closed, 'done');

    ignoreIncident(store, root, 77);

    const at = (id: number) => { const i = store.getIssue(id)!; return [i.state, i.parent_id, i.handled_by]; };
    expect(store.getIssue(root)).toMatchObject({ state: 'not_ours', state_note: IGNORED });
    expect(at(post)).toEqual(['not_ours', root, null]);
    expect(at(alert)).toEqual(['joined', root, null]);
    expect(at(fresh)).toEqual(['new', null, null]); // queues for a session of its own
    expect(at(carded)).toEqual(['ready', null, 77]); // keeps its card and the session that wrote it
    expect(at(closed)).toEqual(['done', root, null]);
  });
});
