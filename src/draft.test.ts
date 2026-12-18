import { describe, it, expect } from 'vitest';
import { draftUrlParams, draftFromUrlParams } from './draft';
import type { Draft } from './draft';

function fakeDraft(text: string, words: string[]): Draft {
  return {
    parsed: { tiles: [], numCols: 0, numRows: 0, draft: true },
    date: new Date(),
    text,
    solution: words.map(word => ({ word, status: 'pending' })),
    others: [],
    solutionRejected: false,
    unpleasant: null,
  };
}

describe('draft URLs', () => {
  it('round-trip the level and solution', () => {
    const text = '   s\n   s\n   o\n   r\nkedg\naerf';
    const params = new URLSearchParams(draftUrlParams(fakeDraft(text, ['freaked', 'gross'])));
    expect(draftFromUrlParams(params)).toEqual({ text, solution: ['freaked', 'gross'] });
  });

  it("don't show the solution words in plain text", () => {
    const params = new URLSearchParams(draftUrlParams(fakeDraft('cat\ndog', ['dog', 'cat'])));
    const url = params.toString();
    expect(url).not.toMatch(/dog|cat/);
    // URL-safe: nothing needed escaping.
    expect(url).toBe(`draft=${params.get('draft')}`);
  });

  it('reject missing or malformed drafts', () => {
    expect(draftFromUrlParams(new URLSearchParams(''))).toBeNull();
    expect(draftFromUrlParams(new URLSearchParams('draft=!!!'))).toBeNull();
    expect(draftFromUrlParams(new URLSearchParams(`draft=${btoa('no separator')}`))).toBeNull();
  });
});
