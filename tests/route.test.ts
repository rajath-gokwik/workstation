import { describe, expect, it } from 'vitest';
import { parseRoute } from '../web/src/route.ts';

describe('hash routes (#85)', () => {
  it('#/maintainer is the Maintainer page; Home is #/, #/home or empty', () => {
    expect(parseRoute('#/maintainer')).toEqual({ view: 'dev', feedback: null });
    expect(parseRoute('#/dev')).toEqual({ view: 'dev', feedback: null });
    for (const h of ['', '#', '#/', '#/home']) expect(parseRoute(h)).toEqual({ view: 'home' });
    expect(parseRoute('#/issues/68')).toEqual({ view: 'issue', id: 68 });
  });
  it('an unknown page is null (the app sends the URL back to #/), never a silent Home under the wrong hash', () => {
    expect(parseRoute('#/nope')).toBeNull();
    expect(parseRoute('#/settings/x')).toBeNull();
  });
});
