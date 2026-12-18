import { describe, it, expect } from 'vitest';
import { buildLevel, boardToText } from './reverse';
import { analyzeLevel, Lexicon } from './bruteforce';
import { generateDraft } from './generate';
import { WordPool } from './wordpool';

// Deterministic PRNG (mulberry32) so failures reproduce.
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Plays `words` in order on bottom-up columns, each along an orthogonal path,
// and reports whether the board ends up empty.
function solvableOrthogonally(columns: string[][], words: string[]): boolean {
  let board = columns.map(col => col.slice());
  for (const word of words) {
    let found: [number, number][] | null = null;
    const search = (path: [number, number][]): boolean => {
      if (path.length === word.length) { found = path; return true; }
      const options: [number, number][] = path.length === 0
        ? board.flatMap((col, c) => col.map((_, r) => [c, r] as [number, number]))
        : [[0, 1], [0, -1], [1, 0], [-1, 0]].map(([dc, dr]) => {
          const [c, r] = path[path.length - 1];
          return [c + dc, r + dr] as [number, number];
        });
      for (const [c, r] of options) {
        if (board[c]?.[r] !== word[path.length]) continue;
        if (path.some(([pc, pr]) => pc === c && pr === r)) continue;
        if (search([...path, [c, r]])) return true;
      }
      return false;
    };
    if (!search([])) return false;
    const cells = found! as [number, number][];
    board = board.map((col, c) => col.filter((_, r) => !cells.some(([pc, pr]) => pc === c && pr === r)));
  }
  return board.every(col => col.length === 0);
}

describe('buildLevel', () => {
  it('builds levels solvable by their solution, orthogonally', () => {
    const rng = seeded(1);
    const solutions = [['water', 'taste'], ['plight', 'sequel', 'cat'], ['moods', 'flame', 'stupid', 'era']];
    for (const solution of solutions) {
      let level = null;
      while (!level) level = buildLevel(solution, rng);
      expect(level.flat().sort().join('')).toBe(solution.join('').split('').sort().join(''));
      expect(solvableOrthogonally(level, solution)).toBe(true);
    }
  });
});

describe('boardToText', () => {
  it('renders columns bottom-aligned, top row first, right-trimmed', () => {
    expect(boardToText([['a', 'b'], ['c'], ['d', 'e', 'f']])).toBe('  f\nb e\nacd');
  });
});

describe('analyzeLevel', () => {
  it('finds every word ever playable, across moves and gravity', () => {
    // Columns bottom-up:  t        After removing "at", "o" falls onto
    //                     o a      "c", and "cot" was never adjacent
    //                     c t      before... until "at" leaves.
    const lexicon = new Lexicon(['at', 'cot', 'to', 'tot', 'oat'], []);
    const { unpleasant, legalWords } = analyzeLevel([['c', 'o', 't'], ['t', 'a']], lexicon);
    expect(unpleasant).toBeNull();
    expect([...legalWords].sort()).toEqual(['at', 'cot', 'oat', 'to', 'tot']);
  });

  it('flags an unpleasant word that is only reachable after a move', () => {
    // "bad" is unreachable at first ("x" sits between b and a), but playing
    // "ox"... removes x and lets the stack settle into b-a-d.
    const lexicon = new Lexicon(['ox'], ['bad']);
    const result = analyzeLevel([['b', 'x', 'a', 'd'], ['o']], lexicon);
    expect(result.unpleasant).toBe('bad');
  });

  it('flags unpleasant words even when they are not in the dictionary', () => {
    const lexicon = new Lexicon([], ['dab']);
    expect(analyzeLevel([['d'], ['a'], ['b']], lexicon).unpleasant).toBe('dab');
    expect(analyzeLevel([['d'], ['b'], ['a']], lexicon).unpleasant).toBeNull();
  });

  it('allows diagonal chains, as in normal mode', () => {
    const lexicon = new Lexicon([], ['ab']);
    // a at (0,0), b at (1,1): diagonal neighbors.
    expect(analyzeLevel([['a'], ['x', 'b']], lexicon).unpleasant).toBe('ab');
  });
});

describe('generateDraft', () => {
  it('re-rolls at the same size until no unpleasant word is attemptable', () => {
    // A handful of made-up words of every solution length.
    const band: [string, number][] = [];
    for (let len = 3; len <= 9; len++) {
      for (let k = 0; k < 6; k++) {
        band.push([Array.from({ length: len }, (_, i) => String.fromCharCode(97 + (k * 7 + i * 3 + len) % 26)).join(''), 5]);
      }
    }
    const dictionary = new Set(band.map(([w]) => w));
    const pool = new WordPool(band, dictionary);
    // Forbid (as a one-letter "word") the letter found in closest to a third
    // of the words, so some draws fail and get re-rolled.
    const share = (l: string) => band.filter(([w]) => w.includes(l)).length / band.length;
    const letters = 'abcdefghijklmnopqrstuvwxyz'.split('');
    const forbidden = letters.reduce((a, b) => Math.abs(share(a) - 1 / 3) < Math.abs(share(b) - 1 / 3) ? a : b);
    const lexicon = new Lexicon(dictionary, [forbidden]);
    let rerolls = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const draft = generateDraft(pool, lexicon, seeded(seed));
      rerolls += draft.rerolls;
      expect(draft.text.replace(/[ \n]/g, '').length).toBe(draft.solution.join('').length);
      expect(draft.text).not.toContain(forbidden);
      expect(analyzeLevel(textToColumns(draft.text), lexicon).unpleasant).toBeNull();
    }
    expect(rerolls).toBeGreaterThan(0);
  });
});

function textToColumns(text: string): string[][] {
  const lines = text.split('\n');
  const width = Math.max(...lines.map(l => l.length));
  const cols: string[][] = Array.from({ length: width }, () => []);
  for (let row = lines.length - 1; row >= 0; row--) {
    for (let c = 0; c < lines[row].length; c++) if (lines[row][c] !== ' ') cols[c].push(lines[row][c]);
  }
  return cols;
}
