import { describe, expect, it } from 'vitest';
import { screenState } from '../server/terminals/tmux.ts';

const FOOTER = '────────\n❯ \n────────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)';

describe('screen state', () => {
  it('a real permission prompt (question + numbered choices at the bottom) is asking', () => {
    const prompt = ` Bash command\n   gh pr merge 5\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again\n   3. No, and tell Claude what to do differently (esc)`;
    expect(screenState(`⏺ Merging\n${prompt}`)).toBe('asking');
    expect(screenState(` Do you want to make this edit to a.ts?\n ❯ 1. Yes\n   2. No`)).toBe('asking');
    expect(screenState(` Yes, I trust this folder\n\n Enter to confirm · Esc to cancel`)).toBe('asking');
  });

  it('a question dialog is asking, so upkeep never stops a session that waits on an answer (CHECKOUT-30893, #107)', () => {
    expect(screenState(`  Ask · Drink\n  Tea or coffee?\n  ❯ 1. Tea\n    2. Coffee\n    3. Type something else\n  ↑/↓ to navigate · enter to select · esc to cancel`)).toBe('asking');
  });

  it('the same words quoted in output higher up are not a prompt (30 Nov: a Guide line on the Maintainer screen)', () => {
    const quoted = `⏺ Bash(sed -n 51,54p guide/safety.md)\n  ⎿ makes Claude Code show its normal "Do you want to proceed?" prompt for anything that acts in your name\n${'  more output\n'.repeat(5)}`;
    expect(screenState(`${quoted}✻ Working… (esc to interrupt)\n${FOOTER}`)).toBe('working');
    expect(screenState(`${quoted}${FOOTER}`)).toBe('idle');
  });
});
