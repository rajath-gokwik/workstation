import { describe, expect, it } from 'vitest';
import { pmPrompt } from '../server/pm.ts';

describe('PM pass prompt', () => {
  it('checks each page\'s Explain section covers its buttons, and stays look-only', () => {
    const p = pmPrompt(4310, '/repo');
    expect(p).toContain('Explain this page');
    expect(p).toMatch(/what each button on that page does/);
    expect(p).toContain('NEVER: answer a gate');
  });
});
