// Time-reversed level construction. Ported from the old level-gen Rust
// program (src/reverse.rs there), always in its `--orthogonal` mode.
//
// The level is built by playing the solution backwards. Starting from the
// empty (solved) board, each word -- last-played first -- is spliced into the
// column stacks at chosen heights, applying gravity in reverse: existing tiles
// shift up to make room for tiles inserted beneath them. The spliced cells
// form an orthogonal path (consecutive letters adjacent up/down/left/right),
// so in forward play the word is selectable even on hard mode, and removing it
// collapses the board into exactly the state built one step earlier. By
// induction, the finished level is solvable by playing the words in order.
//
// Correctness (reverse gravity, path validity, bounds) is enforced by the
// random walk in tryWalk; the *shape* of the resulting levels is decided
// entirely by the placement policy section at the bottom of this file.

import { weightedIndex } from './wordpool';

// Hard bounds of the playfield.
const GRID_COLS = 9;
const MAX_HEIGHT = 9;
// A finished level narrower than this is rejected (caller retries).
const MIN_FINAL_COLS = 3;

// Random-walk attempts to place a single word before the construction fails.
const WALK_ATTEMPTS = 500;

// [column, row]; row 0 is the bottom of the pile.
type Cell = [number, number];

// Bottom-up column stacks: board[c][0] is the bottom tile of column c.
export type Board = string[][];

// Build a level whose solution is `words`, played in the given order. Returns
// bottom-up column stacks, trimmed of empty edge columns, or null if
// construction failed and should be retried.
export function buildLevel(words: string[], rng: () => number = Math.random): Board | null {
  const board: Board = Array.from({ length: GRID_COLS }, () => []);
  for (let i = words.length - 1; i >= 0; i--) {
    const path = placeWord(board, words[i].length, rng);
    if (!path) return null;
    splice(board, words[i], path);
  }
  // Each word's start column touches the occupied span and a path only moves
  // one column per step, so the occupied columns are always contiguous; just
  // trim the empty edges and check the shape came out playable.
  const first = board.findIndex(col => col.length > 0);
  const last = board.findLastIndex(col => col.length > 0);
  if (first < 0) return null;
  const level = board.slice(first, last + 1);
  if (level.length < MIN_FINAL_COLS || !levelShapeOk(level)) return null;
  return level;
}

// Find cells for a word's letters, in spelling order, such that:
// - consecutive cells are orthogonally adjacent,
// - each cell is reachable by reverse gravity: in its column it sits no higher
//   than the current stack top plus letters of this word already placed there
//   (tiles can be buried, but not float above the pile),
// - no column ends up taller than MAX_HEIGHT.
function placeWord(board: Board, len: number, rng: () => number): Cell[] | null {
  for (let i = 0; i < WALK_ATTEMPTS; i++) {
    const path = tryWalk(board, len, rng);
    if (path) return path;
  }
  return null;
}

function tryWalk(board: Board, len: number, rng: () => number): Cell[] | null {
  // Letters of the word placed so far in each column. A cell (c, r) is
  // placeable iff r <= board[c].length + inserted[c] (it stays within the
  // grown stack) and board[c].length + inserted[c] < MAX_HEIGHT (room left).
  const inserted = new Array<number>(GRID_COLS).fill(0);
  const path: Cell[] = [];

  const start = pickWeighted(startCandidates(board), rng);
  if (!start) return null;
  inserted[start[0]]++;
  path.push(start);

  while (path.length < len) {
    const next = pickWeighted(stepCandidates(board, inserted, path), rng);
    if (!next) return null;
    inserted[next[0]]++;
    path.push(next);
  }
  return path;
}

function cellPlaceable(board: Board, inserted: number[], [c, r]: Cell): boolean {
  const reach = board[c].length + inserted[c];
  return reach < MAX_HEIGHT && r <= reach;
}

function startCandidates(board: Board): [Cell, number][] {
  const inserted = new Array<number>(GRID_COLS).fill(0);
  const occupied: number[] = [];
  for (let c = 0; c < GRID_COLS; c++) if (board[c].length > 0) occupied.push(c);
  // Start within one column of the occupied span so the level stays gapless.
  // On an empty board any column works (empty edges get trimmed later).
  const lo = occupied.length ? Math.max(occupied[0] - 1, 0) : 0;
  const hi = occupied.length ? Math.min(occupied[occupied.length - 1] + 1, GRID_COLS - 1) : GRID_COLS - 1;
  const candidates: [Cell, number][] = [];
  for (let c = lo; c <= hi; c++) {
    for (let r = 0; r <= board[c].length; r++) {
      const cell: Cell = [c, r];
      if (cellPlaceable(board, inserted, cell)) candidates.push([cell, baseCellWeight(board, inserted, cell)]);
    }
  }
  return candidates;
}

const ORTHOGONAL_STEPS: Cell[] = [[-1, 0], [1, 0], [0, -1], [0, 1]];

function stepCandidates(board: Board, inserted: number[], path: Cell[]): [Cell, number][] {
  const [c, r] = path[path.length - 1];
  const candidates: [Cell, number][] = [];
  for (const [dc, dr] of ORTHOGONAL_STEPS) {
    const nc = c + dc;
    const nr = r + dr;
    if (nc < 0 || nc >= GRID_COLS || nr < 0) continue;
    const cell: Cell = [nc, nr];
    if (cellPlaceable(board, inserted, cell) && !path.some(([pc, pr]) => pc === nc && pr === nr)) {
      candidates.push([cell, stepWeight(board, inserted, [c, r], cell)]);
    }
  }
  return candidates;
}

function pickWeighted(candidates: [Cell, number][], rng: () => number): Cell | null {
  if (candidates.length === 0) return null;
  return candidates[weightedIndex(candidates.map(([, w]) => w), rng)][0];
}

// Splice the word's letters into the board at the path's cells: in each
// column, word letters occupy their chosen rows and the existing tiles fill
// the remaining rows bottom-up in their original order. This is exactly the
// time reverse of "remove these cells and let the tiles above fall".
function splice(board: Board, word: string, path: Cell[]) {
  for (let c = 0; c < board.length; c++) {
    const letters: [number, string][] = [];
    path.forEach(([pc, pr], i) => { if (pc === c) letters.push([pr, word[i]]); });
    if (letters.length === 0) continue;
    letters.sort((a, b) => a[0] - b[0]);
    const old = board[c];
    const newHeight = old.length + letters.length;
    const col: string[] = [];
    let oi = 0;
    let wi = 0;
    for (let row = 0; row < newHeight; row++) {
      if (wi < letters.length && letters[wi][0] === row) col.push(letters[wi++][1]);
      else col.push(old[oi++]);
    }
    board[c] = col;
  }
}

// ---------------------------------------------------------------------------
// Placement policy
//
// Everything below decides where words *prefer* to go, and is the knob to
// turn if generated levels look too repetitive, too square, or too oddly
// shaped. Candidates are already filtered for correctness before weighting,
// so any strictly positive weights still produce valid, solvable levels.
// ---------------------------------------------------------------------------

// Per-row falloff: < 1.0 favors placing letters low, 1.0 is indifferent to
// height, > 1.0 would favor placing high.
const LOW_ROW_FALLOFF = 0.85;

// Falloff per tile already in the target column (existing stack plus letters
// of this word): < 1.0 steers words away from columns that are already tall,
// spreading piles out instead of growing towers.
const TALL_COLUMN_FALLOFF = 0.75;

// Extra weight for burying a letter strictly inside an existing stack rather
// than perching on top. Burying makes forward play reshuffle the pile more.
const BURY_BONUS = 1.6;

// Extra weight for a step that changes column rather than going straight up
// or down. Spreads words out horizontally.
const SIDEWAYS_BONUS = 1.6;

// Reject finished levels taller than this many times their width; retries
// give a squatter construction. Raise/lower to allow/forbid skinny levels.
const MAX_HEIGHT_TO_WIDTH = 1.5;

function stepWeight(board: Board, inserted: number[], from: Cell, to: Cell): number {
  let weight = baseCellWeight(board, inserted, to);
  if (to[0] !== from[0]) weight *= SIDEWAYS_BONUS;
  return weight;
}

function baseCellWeight(board: Board, inserted: number[], [c, r]: Cell): number {
  const stack = board[c].length + inserted[c];
  let weight = LOW_ROW_FALLOFF ** r * TALL_COLUMN_FALLOFF ** stack;
  if (r < board[c].length) weight *= BURY_BONUS;
  return weight;
}

function levelShapeOk(level: Board): boolean {
  const tallest = Math.max(0, ...level.map(col => col.length));
  return tallest <= level.length * MAX_HEIGHT_TO_WIDTH;
}

// Render bottom-up columns in the levels.txt text format: rows from the top
// down, every column sharing the bottom line, trailing spaces trimmed.
export function boardToText(columns: Board): string {
  const maxHeight = Math.max(...columns.map(col => col.length));
  const lines: string[] = [];
  for (let row = maxHeight - 1; row >= 0; row--) {
    lines.push(columns.map(col => col[row] ?? ' ').join('').trimEnd());
  }
  return lines.join('\n');
}

// The inverse of boardToText.
export function textToBoard(text: string): Board {
  const lines = text.split('\n');
  const width = Math.max(...lines.map(l => l.length));
  const board: Board = Array.from({ length: width }, () => []);
  for (let row = lines.length - 1; row >= 0; row--) {
    for (let c = 0; c < lines[row].length; c++) {
      if (lines[row][c] !== ' ') board[c].push(lines[row][c]);
    }
  }
  return board;
}
