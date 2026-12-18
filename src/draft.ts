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

interface GenerateResponse {
  text: string;
  solution: { word: string; blessed: boolean }[];
  others: string[];
}

export async function generateDraft(date: Date): Promise<Draft> {
  const res = await post<GenerateResponse>('generate');
  return {
    parsed: { ...parseLevel(res.text), draft: true },
    date,
    text: res.text,
    solution: res.solution.map(({ word, blessed }) => ({ word, status: blessed ? 'blessed' : 'pending' })),
    others: res.others.map(word => ({ word, status: 'pending' })),
    solutionRejected: false,
  };
}

export const blessWord = (word: string) => post('bless', { word });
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
    const word = document.createElement('span');
    word.className = 'review-word';
    word.textContent = entry.word;
    li.appendChild(word);
    if (entry.status === 'pending') {
      for (const [label, status] of [['Bless', 'blessed'], ['Reject', 'rejected']] as const) {
        const btn = document.createElement('button');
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
