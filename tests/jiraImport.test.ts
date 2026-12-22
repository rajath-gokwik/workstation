import { describe, expect, it } from 'vitest';
import { importJira } from '../server/jiraImport.ts';
import { tmpCtx } from './helpers.ts';

describe('Add a Jira ticket (10 Dec)', () => {
  it('reads the summary once and adds the issue; a link works; a known ticket just opens; bad keys and unknown tickets are refused', async () => {
    const { store } = tmpCtx();
    const jqls: string[] = [];
    const read = async (jql: string) => { jqls.push(jql); return jql.endsWith('CHECKOUT-404') ? [] : [{ key: 'CHECKOUT-12', summary: 'Coupon fails', reporter: '', status: 'New' }]; };
    const r = await importJira('https://gokwik.atlassian.net/browse/checkout-12?focused=1', store, read);
    expect(r.added).toBe(true);
    expect(store.findIssue('jira', 'CHECKOUT-12')).toMatchObject({ id: r.id, title: 'Coupon fails', state: 'new' });
    expect(await importJira('CHECKOUT-12', store, read)).toEqual({ id: r.id, added: false });
    expect(jqls).toEqual(['key = CHECKOUT-12']);
    await expect(importJira('coupon', store, read)).rejects.toMatchObject({ status: 400 });
    await expect(importJira('CHECKOUT-404', store, read)).rejects.toMatchObject({ status: 404 });
    await expect(importJira('CHECKOUT-5', store, async () => { throw new Error('signed out'); })).rejects.toMatchObject({ status: 502 });
  });
});
