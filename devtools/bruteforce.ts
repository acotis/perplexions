// Exhaustive analysis of a level: explores every board state reachable by any
// sequence of legal moves (normal mode, so diagonal steps are allowed), and at
// each state tries every chain of tiles a player could drag. Reports:
// - the first unpleasant word that could be *attempted* (the chain spells it,
//   whether or not it is in the dictionary), if any, and
// - every dictionary word that was ever available as a legal move.
//
// This is exponential in the worst case, so the inner loops avoid strings and
// Maps: the lexicon is a flat array trie and boards are flat letter grids.

// Bottom-up column stacks, as produced by reverse.ts. Empty columns stay in
// place: removing tiles never shifts columns sideways.
type Columns = string[][];

const A = 'a'.charCodeAt(0);

// A trie over the dictionary plus the unpleasant words, stored in growable
// typed arrays. Node 0 is the root; child index 0 means "no child".
export class Lexicon {
  private children = new Int32Array(26 * 1024);
  private flags = new Uint8Array(1024);
  // The word spelled by each dictionary-word node.
  readonly wordAt = new Map<number, string>();
  private size = 1;

  static readonly WORD = 1;
  static readonly UNPLEASANT = 2;

  constructor(dictionary: Iterable<string>, unpleasant: Iterable<string>) {
    for (const w of dictionary) this.insert(w, Lexicon.WORD);
    for (const w of unpleasant) this.insert(w, Lexicon.UNPLEASANT);
  }

  private insert(word: string, flag: number) {
    if (!/^[a-z]+$/.test(word)) return;
    let node = 0;
    for (let i = 0; i < word.length; i++) {
      const slot = node * 26 + word.charCodeAt(i) - A;
      if (this.children[slot] === 0) {
        if (this.size === this.flags.length) this.grow();
        this.children[slot] = this.size++;
      }
      node = this.children[slot];
    }
    this.flags[node] |= flag;
    if (flag === Lexicon.WORD) this.wordAt.set(node, word);
  }

  private grow() {
    const children = new Int32Array(this.children.length * 2);
    children.set(this.children);
    this.children = children;
    const flags = new Uint8Array(this.flags.length * 2);
    flags.set(this.flags);
    this.flags = flags;
  }

  child(node: number, letter: number): number { return this.children[node * 26 + letter]; }
  flag(node: number): number { return this.flags[node]; }
}

export interface Analysis {
  // The first unpleasant word found, or null if none can ever be attempted.
  unpleasant: string | null;
  // Every dictionary word that was available as a legal move from some
  // reachable state. Incomplete when `unpleasant` is set (search stops early).
  legalWords: Set<string>;
  statesVisited: number;
}

export function analyzeLevel(columns: Columns, lexicon: Lexicon): Analysis {
  const numCols = columns.length;
  // Grid height: no column ever grows, so the starting tallest bounds it.
  const H = Math.max(...columns.map(col => col.length));
  const cells = numCols * H;

  // Tiles keep a fixed identity: tile i has bit value 2 ** i in a state mask,
  // the set of tiles still on the board. Masks stay exact as plain numbers up
  // to 2 ** 53, far above any level's tile count.
  const tileLetter: number[] = [];
  const tileCol: number[] = [];
  const tileBit: number[] = [];
  columns.forEach((col, c) => col.forEach(ch => {
    tileBit.push(2 ** tileLetter.length);
    tileLetter.push(ch.charCodeAt(0) - A);
    tileCol.push(c);
  }));
  const numTiles = tileLetter.length;
  if (numTiles > 52) throw new Error('level too large to analyze');

  // Neighbor lists per cell index (c * H + r), 8-directional.
  const neighbors: number[][] = [];
  for (let c = 0; c < numCols; c++) {
    for (let r = 0; r < H; r++) {
      const list: number[] = [];
      for (let dc = -1; dc <= 1; dc++) {
        for (let dr = -1; dr <= 1; dr++) {
          if (dc === 0 && dr === 0) continue;
          const nc = c + dc, nr = r + dr;
          if (nc >= 0 && nc < numCols && nr >= 0 && nr < H) list.push(nc * H + nr);
        }
      }
      neighbors.push(list);
    }
  }

  // Two levels of memoization: by tile set (cheap, checked per move tried),
  // and by board contents (checked once per new tile set), since different
  // tile sets can leave identical-looking boards.
  // Sharded, because a single V8 Set tops out around 16.7 million entries.
  const seenMasks = Array.from({ length: 64 }, () => new Set<number>());
  const seenBoards = new Set<string>();
  const legalWordNodes = new Set<number>();
  let unpleasantNode = -1;

  // Per-state scratch, rebuilt for each explored state.
  const used = new Uint8Array(cells);

  // Returns true if an unpleasant word is attemptable from the state `mask`
  // or any state reachable from it.
  function explore(mask: number): boolean {
    const shard = seenMasks[mask % 64];
    if (shard.has(mask)) return false;
    shard.add(mask);

    // Lay out the remaining tiles with gravity applied: each column's
    // survivors stack from row 0 in their original order.
    const board = new Int8Array(cells).fill(-1);
    const tileAt = new Int32Array(cells);
    const fill = new Array<number>(numCols).fill(0);
    let rest = mask;
    const present = new Uint8Array(numTiles);
    for (let t = numTiles - 1; t >= 0; t--) {
      if (rest >= tileBit[t]) { rest -= tileBit[t]; present[t] = 1; }
    }
    for (let t = 0; t < numTiles; t++) {
      if (!present[t]) continue;
      const cell = tileCol[t] * H + fill[tileCol[t]]++;
      board[cell] = tileLetter[t];
      tileAt[cell] = t;
    }
    // One char per cell; boards cap at 9x9 = 81 cells, well within spread limits.
    const boardKey = String.fromCharCode(...board.map(v => v + 66));
    if (seenBoards.has(boardKey)) return false;
    seenBoards.add(boardKey);

    // Legal moves found at this state, as the masks they leave behind.
    const next: number[] = [];

    function extend(cell: number, node: number, removed: number): boolean {
      const child = lexicon.child(node, board[cell]);
      if (child === 0) return false;
      used[cell] = 1;
      removed += tileBit[tileAt[cell]];
      const flag = lexicon.flag(child);
      if (flag & Lexicon.UNPLEASANT) { unpleasantNode = child; return true; }
      if (flag & Lexicon.WORD) {
        legalWordNodes.add(child);
        next.push(mask - removed);
      }
      for (const n of neighbors[cell]) {
        if (board[n] >= 0 && !used[n] && extend(n, child, removed)) return true;
      }
      used[cell] = 0;
      return false;
    }

    for (let cell = 0; cell < cells; cell++) {
      if (board[cell] >= 0 && extend(cell, 0, 0)) return true;
    }
    for (const m of next) {
      if (explore(m)) return true;
    }
    return false;
  }

  const failed = explore(2 ** numTiles - 1);

  const legalWords = new Set<string>();
  for (const node of legalWordNodes) legalWords.add(lexicon.wordAt.get(node)!);
  return {
    unpleasant: failed ? spellNode(lexicon, unpleasantNode) : null,
    legalWords,
    statesVisited: seenBoards.size,
  };
}

// Recover the word at a trie node by searching from the root (only used once,
// to report which unpleasant word failed a level).
function spellNode(lexicon: Lexicon, target: number): string {
  function search(node: number, prefix: string): string | null {
    if (node === target) return prefix;
    for (let l = 0; l < 26; l++) {
      const child = lexicon.child(node, l);
      if (child !== 0) {
        const found = search(child, prefix + String.fromCharCode(A + l));
        if (found !== null) return found;
      }
    }
    return null;
  }
  return search(0, '') ?? '?';
}
