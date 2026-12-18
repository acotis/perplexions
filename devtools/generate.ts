// Draft-level generation for the dev-only "+ Generate new" button: pick
// solution words, build a level from them (reverse.ts), then reject and
// re-roll any level from which an unpleasant word could ever be attempted
// (bruteforce.ts).

import { buildLevel, boardToText } from './reverse';
import { analyzeLevel, Lexicon } from './bruteforce';
import type { WordPool } from './wordpool';
import { MAX_WORDS, MAX_WORD_LEN } from './wordpool';

// Total tile count is drawn from Normal(14, 3), at least MIN_TOTAL.
const TOTAL_MEAN = 14;
const TOTAL_STDDEV = 3;
const MIN_TOTAL = 8;

// How many times to retry construction for one set of solution words before
// choosing a fresh word set (of the same total).
const BUILD_ATTEMPTS = 20;

function sampleNormal(rng: () => number): number {
  // Box-Muller; 1 - rng() keeps the log argument in (0, 1].
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

// Rejection-sample the total so it is at least MIN_TOTAL and splittable into
// at most MAX_WORDS solution words.
function sampleTotal(rng: () => number): number {
  for (;;) {
    const total = Math.round(TOTAL_MEAN + TOTAL_STDDEV * sampleNormal(rng));
    if (total >= MIN_TOTAL && total <= MAX_WORD_LEN * MAX_WORDS) return total;
  }
}

export interface Draft {
  // The level in levels.txt format (no separators).
  text: string;
  // The intended solution, in play order.
  solution: string[];
  // Every dictionary word available as a legal move from any reachable state.
  legalWords: string[];
  // Levels thrown out for containing an unpleasant word before this one.
  rerolls: number;
}

export function generateDraft(
  pool: WordPool,
  lexicon: Lexicon,
  rng: () => number = Math.random,
  log: (msg: string) => void = () => {},
): Draft {
  // Fixed across re-rolls, so levels that fail the unpleasant-word filter
  // (more often the larger ones) don't skew the tile-count distribution.
  const total = sampleTotal(rng);
  let rerolls = 0;
  for (;;) {
    const solution = pool.chooseWords(total, rng);
    if (!solution) throw new Error(`total ${total} can't be split into solution words`);
    let columns = null;
    for (let i = 0; i < BUILD_ATTEMPTS && !columns; i++) columns = buildLevel(solution, rng);
    if (!columns) continue;
    const analysis = analyzeLevel(columns, lexicon);
    if (analysis.unpleasant) {
      rerolls++;
      log(`rejected a ${total}-tile level (could attempt "${analysis.unpleasant}"); re-rolling`);
      continue;
    }
    log(`accepted a ${total}-tile level after ${rerolls} re-roll(s); ${analysis.statesVisited} states explored`);
    return { text: boardToText(columns), solution, legalWords: [...analysis.legalWords].sort(), rerolls };
  }
}
