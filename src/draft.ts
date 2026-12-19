// Dev-only level drafting: talks to the dev server's /__dev/ endpoints (see
// devtools/devPlugin.ts) and renders the word-review lists. Only reachable on
// `npm run dev` with the dev password.

import { parseLevel } from './level';
import type { ParsedLevel } from './level';

export type ReviewStatus = 'pending' | 'blessed' | 'rejected';

export interface ReviewEntry {
  word: string;
  status: ReviewStatus;
}

export interface Draft {
  parsed: ParsedLevel;
  date: Date;
  // The level in levels.txt format, appended verbatim on confirmation.
  text: string;
  // The intended solution, in play order.
  solution: ReviewEntry[];
  // Every other legal word the level ever offers that isn't blessed yet.
  others: ReviewEntry[];
  // Set once any intended-solution word is rejected; never cleared.
  solutionRejected: boolean;
  // An unpleasant word the level now allows, if the unpleasant list or the
  // dictionary has grown since the draft was made (set when a draft is
  // reloaded from its URL or re-analyzed after a word is added).
  unpleasant: string | null;
}

async function post<T>(endpoint: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`/__dev/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${endpoint} failed (${res.status})`);
  return data as T;
}

interface DraftResponse {
  text: string;
  // YYYY-MM-DD: the day after the last official level.
  date: string;
  solution: { word: string; blessed: boolean; rejected: boolean }[];
  others: string[];
  // Set by analyze if the unpleasant-word list now catches this level.
  unpleasant?: string | null;
}

function toDraft(res: DraftResponse): Draft {
  const solution: ReviewEntry[] = res.solution.map(({ word, blessed, rejected }) => ({
    word,
    status: rejected ? 'rejected' : blessed ? 'blessed' : 'pending',
  }));
  return {
    parsed: { ...parseLevel(res.text), draft: true },
    date: new Date(`${res.date}T12:00:00`),
    text: res.text,
    solution,
    others: res.others.map(word => ({ word, status: 'pending' })),
    solutionRejected: solution.some(e => e.status === 'rejected'),
    unpleasant: res.unpleasant ?? null,
  };
}

export async function generateDraft(): Promise<Draft> {
  return toDraft(await post<DraftResponse>('generate'));
}

// Rebuild a draft from what its URL carries (see draftUrlParams).
export async function loadDraft(text: string, solution: string[]): Promise<Draft> {
  return toDraft(await post<DraftResponse>('analyze', { text, solution }));
}

// A draft's URL carries just enough to rebuild it: the level and the
// solution words in play order. Everything else (the date, the word review)
// is recomputed by the server. It's all packed into one base64url value so
// the solution can't be read off the address bar at a glance; that's
// obscurity only, not secrecy.
export function draftUrlParams(d: Draft): [string, string][] {
  const payload = `${d.text}\n|${d.solution.map(e => e.word).join(' ')}`;
  const base64 = btoa(payload).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return [['draft', base64]];
}

// The inverse of draftUrlParams, or null if `params` holds no valid draft.
export function draftFromUrlParams(params: URLSearchParams): { text: string; solution: string[] } | null {
  const encoded = params.get('draft');
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  let payload: string;
  try {
    payload = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
  const match = /^([a-z \n]+)\n\|([a-z ]+)$/.exec(payload);
  if (!match) return null;
  return { text: match[1], solution: match[2].split(' ') };
}

// Re-run the server's analysis of a draft in place (after the dictionary
// changes), keeping the review decisions already made. Words newly available
// as moves join the other-words queue as pending.
export async function reanalyzeDraft(d: Draft): Promise<void> {
  const fresh = toDraft(await post<DraftResponse>('analyze', { text: d.text, solution: d.solution.map(e => e.word) }));
  const known = new Set(d.others.map(e => e.word));
  d.others.push(...fresh.others.filter(e => !known.has(e.word)));
  d.others.sort((a, b) => a.word < b.word ? -1 : a.word > b.word ? 1 : 0);
  d.unpleasant = fresh.unpleasant;
}

export const blessWord = (word: string) => post('bless', { word });
export const addWord = (word: string) =>
  post<{ addedToWords: boolean; addedToBlessed: boolean }>('add', { word });
export const rejectWord = (word: string) => post('reject', { word });
export const confirmDraft = (draft: Draft) => post('confirm', { text: draft.text });

// Fill a review list with one row per entry: the word plus bless/reject
// buttons while it is pending, or its outcome once decided.
export function renderReviewList(
  list: HTMLElement,
  entries: ReviewEntry[],
  onDecide: (entry: ReviewEntry, status: 'blessed' | 'rejected') => void,
  emptyText: string,
) {
  list.replaceChildren();
  if (entries.length === 0) {
    const li = document.createElement('li');
    li.className = 'review-empty';
    li.textContent = emptyText;
    list.appendChild(li);
    return;
  }
  for (const entry of entries) {
    const li = document.createElement('li');
    li.className = entry.status;
    // The word links to its Wiktionary entry, to help judge whether it's real.
    const word = document.createElement('a');
    word.className = 'review-word';
    word.textContent = entry.word;
    word.href = `https://en.wiktionary.org/wiki/${encodeURIComponent(entry.word)}#English`;
    word.target = '_blank';
    word.rel = 'noopener noreferrer';
    li.appendChild(word);
    if (entry.status === 'pending') {
      for (const [label, status, className] of [['Bless', 'blessed', 'review-bless'], ['Reject', 'rejected', 'review-reject']] as const) {
        const btn = document.createElement('button');
        btn.className = className;
        btn.textContent = label;
        btn.addEventListener('click', () => onDecide(entry, status));
        li.appendChild(btn);
      }
    } else {
      const tag = document.createElement('span');
      tag.className = 'review-status';
      tag.textContent = entry.status;
      li.appendChild(tag);
    }
    list.appendChild(li);
  }
}
