// Dev-server endpoints behind the in-game level-drafting tools (shown only on
// `npm run dev` with the dev password). The deployed site is static, so none
// of this exists there.
//
//   POST /__dev/generate             -> a fresh draft level (see generate.ts)
//   POST /__dev/analyze {text, solution}
//                                    -> the same, for a draft already made
//                                       (e.g. one reloaded from its URL)
//   POST /__dev/bless   {word}       -> add word to blessed_words.txt
//   POST /__dev/reject  {word}       -> remove word from words.txt
//   POST /__dev/confirm {text}       -> append level to levels.txt
//
// Edits made here would normally trip the words-and-levels/ watcher, which
// regenerates public/ and reloads the page; that reload would throw away the
// draft, which lives only in the page's memory. So each write is recorded,
// and the watcher skips files whose contents match what we last wrote.

import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { loadFrequencyBand, readWordFile, WordPool } from './wordpool';
import { analyzeLevel, Lexicon } from './bruteforce';
import { generateDraft } from './generate';
import { textToBoard } from './reverse';

export const LEVEL_SEPARATOR = '——————————';

const selfWrites = new Map<string, string>();

// True if `file` still holds exactly what this plugin last wrote to it.
export function isSelfWrite(file: string): boolean {
  const expected = selfWrites.get(file);
  if (expected === undefined) return false;
  try {
    return readFileSync(file, 'utf8') === expected;
  } catch {
    return false;
  }
}

function writeTracked(file: string, contents: string) {
  selfWrites.set(file, contents);
  writeFileSync(file, contents);
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

function lines(text: string): string[] {
  return text.split('\n').filter(l => l.trim() !== '');
}

// Unpleasant words file: one base64-encoded word per line (see
// scripts/unpleasant-words.js), # starts a comment.
function readUnpleasant(file: string): string[] {
  return lines(readFileSync(file, 'utf8').replace(/#.*$/gm, ''))
    .map(w => Buffer.from(w.trim(), 'base64').toString('utf8').trim().toLowerCase());
}

// Insert `word` into a sorted one-word-per-line file. Returns false if it was
// already there.
function addToWordFile(file: string, word: string): boolean {
  const existing = lines(readFileSync(file, 'utf8')).map(w => w.trim());
  if (existing.includes(word)) return false;
  existing.push(word);
  existing.sort();
  writeTracked(file, existing.join('\n') + '\n');
  return true;
}

export function levelDrafting(rootDir: string): Plugin {
  const dir = join(rootDir, 'words-and-levels');
  const wordsFile = join(dir, 'words.txt');
  const blessedFile = join(dir, 'blessed_words.txt');
  const levelsFile = join(dir, 'levels.txt');
  const unpleasantFile = join(dir, 'unpleasant_words.txt');
  const modelFile = join(dir, 'large_en.txt.zst');

  // The frequency band never changes; parse it once, on first use.
  let band: [string, number][] | null = null;

  // Drafts sit on the day after the last official level, i.e. after the
  // newest file split-levels.js has written to public/levels/.
  function draftDate(): string {
    const dates = readdirSync(join(rootDir, 'public', 'levels'))
      .map(f => /^(\d{4}-\d{2}-\d{2})\.txt$/.exec(f)?.[1])
      .filter((d): d is string => !!d)
      .sort();
    const last = new Date(`${dates.at(-1)}T00:00:00Z`);
    last.setUTCDate(last.getUTCDate() + 1);
    return last.toISOString().slice(0, 10);
  }

  // What the page needs to show a draft and its word review. Words are read
  // fresh each time: they change as words are blessed and rejected (and may
  // be hand-edited). A solution word missing from the dictionary has been
  // rejected since the draft was made.
  function describe(text: string, solution: string[], legalWords: Iterable<string>, dictionary: Set<string>) {
    const blessed = readWordFile(blessedFile);
    const inSolution = new Set(solution);
    return {
      text,
      date: draftDate(),
      solution: solution.map(word => ({ word, blessed: blessed.has(word), rejected: !dictionary.has(word) })),
      others: [...legalWords].filter(w => !inSolution.has(w) && !blessed.has(w)).sort(),
    };
  }

  const handlers: Record<string, (body: Record<string, unknown>) => unknown> = {
    generate() {
      band ??= loadFrequencyBand(modelFile);
      // Read the word files fresh each time: they change as words are
      // blessed and rejected (and may be hand-edited).
      const dictionary = readWordFile(wordsFile);
      const pool = new WordPool(band, dictionary);
      const lexicon = new Lexicon(dictionary, readUnpleasant(unpleasantFile));
      const started = Date.now();
      const draft = generateDraft(pool, lexicon, Math.random, msg => console.log(`[draft] ${msg}`));
      console.log(`[draft] generated in ${Date.now() - started} ms`);
      return describe(draft.text, draft.solution, draft.legalWords, dictionary);
    },

    analyze({ text, solution }) {
      if (typeof text !== 'string' || !/^[a-z \n]+$/.test(text)) throw new Error('bad level text');
      if (!Array.isArray(solution) || !solution.every(w => typeof w === 'string')) throw new Error('bad solution');
      const dictionary = readWordFile(wordsFile);
      const lexicon = new Lexicon(dictionary, readUnpleasant(unpleasantFile));
      const started = Date.now();
      const analysis = analyzeLevel(textToBoard(text), lexicon);
      console.log(`[draft] re-analyzed in ${Date.now() - started} ms`);
      return {
        ...describe(text, solution, analysis.legalWords, dictionary),
        // Only possible if unpleasant_words.txt or words.txt gained a word
        // since the draft was generated.
        unpleasant: analysis.unpleasant,
      };
    },

    bless({ word }) {
      if (typeof word !== 'string' || !word) throw new Error('missing word');
      addToWordFile(blessedFile, word);
      return {};
    },

    // A new word goes into the dictionary already blessed.
    add({ word }) {
      if (typeof word !== 'string' || !/^[a-z]+$/.test(word)) throw new Error('words are letters a–z only');
      const addedToWords = addToWordFile(wordsFile, word);
      if (addedToWords) copyFileSync(wordsFile, join(rootDir, 'public', 'words.txt'));
      const addedToBlessed = addToWordFile(blessedFile, word);
      return { addedToWords, addedToBlessed };
    },

    reject({ word }) {
      if (typeof word !== 'string' || !word) throw new Error('missing word');
      const remaining = lines(readFileSync(wordsFile, 'utf8')).filter(w => w.trim() !== word);
      writeTracked(wordsFile, remaining.join('\n') + '\n');
      // The running page loads the dictionary from public/; keep it in step
      // (this is the copy scripts/split-levels.js would otherwise make).
      copyFileSync(wordsFile, join(rootDir, 'public', 'words.txt'));
      return {};
    },

    confirm({ text }) {
      if (typeof text !== 'string' || !text.trim()) throw new Error('missing level text');
      let current = readFileSync(levelsFile, 'utf8');
      if (current && !current.endsWith('\n')) current += '\n';
      if (!lines(current).at(-1)?.includes(LEVEL_SEPARATOR)) current += LEVEL_SEPARATOR + '\n';
      writeTracked(levelsFile, current + text.replace(/\n+$/, '') + '\n' + LEVEL_SEPARATOR + '\n');
      // Regenerate public/levels/ so the new level is served at its date.
      const res = spawnSync('node', ['scripts/split-levels.js', levelsFile], { cwd: rootDir, stdio: 'inherit' });
      if (res.status !== 0) throw new Error('split-levels.js failed');
      return {};
    },
  };

  return {
    name: 'level-drafting',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const match = req.url?.match(/^\/__dev\/(\w+)$/);
        if (!match || req.method !== 'POST' || !(match[1] in handlers)) return next();
        try {
          sendJson(res, 200, handlers[match[1]](await readJson(req)));
        } catch (e) {
          console.error(`[draft] ${match[1]} failed:`, e);
          sendJson(res, 500, { error: String(e) });
        }
      });
    },
  };
}
