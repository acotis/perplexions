// Solution-word selection for level generation. Ported from the `--words`
// mode of the old level-gen Rust program (src/words.rs and build.rs there).
//
// Candidates come from the wordfreq-rs project's English model
// (words-and-levels/large_en.txt.zst, originally downloaded from
// https://github.com/kampersanda/wordfreq-rs/releases/download/models-v1/large_en.txt.zst),
// filtered to a Zipf-frequency band so a player will know the words, then
// restricted to the game's own dictionary (words-and-levels/words.txt).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const MIN_WORD_LEN = 3;
export const MAX_WORD_LEN = 9;

// Zipf floor per word length (index 0 = length 3): high enough that a player
// will know the word. Reference points: "water" 5.53, "taste" 4.74, "sequel"
// 3.99, "plight" 3.47, "suvs" 3.04, "windfall" 2.95. Abbreviations and
// initialisms ("nxt", "msm", "fcc") are frequent but short, so shorter lengths
// need a much higher floor: 3-letter strings are mostly junk below zipf 4.2
// ("smh", "nyt") and 4-letter below 3.6 ("isil", "hyun").
const ZIPF_MIN_BY_LEN = [4.2, 3.6, 3.2, 3.2, 3.2, 3.2, 3.2];

// Global ceiling, excluding filler like "the" (zipf 7.74).
const ZIPF_MAX = 5.7;

// Relative likelihood of each solution-word length (index 0 = length 3).
// Lengths 5-7 dominate; 3-4 and 8-9 appear but are less common.
const LENGTH_WEIGHTS = [6, 10, 18, 20, 18, 8, 4];

// A solution is never split across more words than this; a chosen total
// tile-count is instead divided among up to this many words.
export const MAX_WORDS = 4;

// Reads the compressed wordfreq model and returns [word, zipf] for every
// candidate in the frequency band. Decompresses with the system `zstd`, since
// Node has no built-in zstd support before v23.8.
export function loadFrequencyBand(modelPath: string): [string, number][] {
  const text = execFileSync('zstd', ['-dc', modelPath], { maxBuffer: 1 << 30, encoding: 'utf8' });
  // Lines are "word weight". The Zipf scale is defined on frequencies
  // normalized over the whole corpus, so sum the weights before filtering.
  const entries: [string, number][] = [];
  let totalWeight = 0;
  for (const line of text.split('\n')) {
    const [word, weightStr] = line.split(/\s+/);
    if (!word || !weightStr) continue;
    const weight = parseFloat(weightStr);
    totalWeight += weight;
    entries.push([word, weight]);
  }
  const band: [string, number][] = [];
  for (const [word, weight] of entries) {
    if (word.length < MIN_WORD_LEN || word.length > MAX_WORD_LEN) continue;
    if (!/^[a-z]+$/.test(word)) continue;
    // Matches wordfreq's zipf_frequency: log10 of normalized frequency + 9.
    // (Rounded to 2 places, as level-gen's build step stored it.)
    const zipf = Math.round(((Math.log10(weight / totalWeight)) + 9) * 100) / 100;
    if (zipf >= ZIPF_MIN_BY_LEN[word.length - MIN_WORD_LEN] && zipf <= ZIPF_MAX) {
      band.push([word, zipf]);
    }
  }
  return band;
}

export class WordPool {
  // Eligible words bucketed by length; index is `length - MIN_WORD_LEN`.
  readonly byLen: string[][];

  constructor(band: [string, number][], dictionary: Set<string>) {
    this.byLen = Array.from({ length: MAX_WORD_LEN - MIN_WORD_LEN + 1 }, () => []);
    for (const [word] of band) {
      if (dictionary.has(word)) this.byLen[word.length - MIN_WORD_LEN].push(word);
    }
  }

  // Choose distinct solution words whose lengths sum to exactly `total`, using
  // at most MAX_WORDS words. Returns null if `total` can't be split that way.
  // Within a length bucket words are sampled uniformly.
  chooseWords(total: number, rng: () => number = Math.random): string[] | null {
    const lengths = sampleLengths(total, rng);
    if (!lengths) return null;
    const chosen: string[] = [];
    for (const len of lengths) {
      const bucket = this.byLen[len - MIN_WORD_LEN];
      if (bucket.length === 0) throw new Error(`word pool has no candidates of length ${len}`);
      let word: string;
      do { word = bucket[Math.floor(rng() * bucket.length)]; } while (chosen.includes(word));
      chosen.push(word);
    }
    return chosen;
  }
}

export function weightedIndex(weights: number[], rng: () => number): number {
  const sum = weights.reduce((a, b) => a + b, 0);
  let r = rng() * sum;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r < 0) return i;
  }
  return weights.length - 1;
}

// Sample word lengths summing to exactly `total`, using at most MAX_WORDS
// draws. Returns null if `total` is outside MIN_WORD_LEN..=MAX_WORD_LEN*MAX_WORDS.
// Each draw is restricted to lengths that leave a remainder completable by the
// words left, so the sequence always lands on the target exactly.
function sampleLengths(total: number, rng: () => number): number[] | null {
  if (total < MIN_WORD_LEN || total > MAX_WORD_LEN * MAX_WORDS) return null;
  const lengths: number[] = [];
  let remaining = total;
  let wordsLeft = MAX_WORDS;
  while (remaining > 0) {
    const candidates: number[] = [];
    for (let l = MIN_WORD_LEN; l <= MAX_WORD_LEN; l++) {
      if (l > remaining) continue;
      if (l === remaining ||
          (wordsLeft > 1 && remaining - l >= MIN_WORD_LEN && remaining - l <= MAX_WORD_LEN * (wordsLeft - 1))) {
        candidates.push(l);
      }
    }
    if (candidates.length === 0) throw new Error(`no valid word length for remainder ${remaining}`);
    const len = candidates[weightedIndex(candidates.map(l => LENGTH_WEIGHTS[l - MIN_WORD_LEN]), rng)];
    lengths.push(len);
    remaining -= len;
    wordsLeft--;
  }
  return lengths;
}

export function readWordFile(path: string): Set<string> {
  const words = new Set<string>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const w = line.trim().toLowerCase();
    if (w) words.add(w);
  }
  return words;
}
