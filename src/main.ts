import './style.css';
import { loadWords } from './words';
import { loadLevel, levelFileExists, forgetLevelExists, formatDate, applyGravity } from './level';
import { randomLevelColor, toDarkLevelColor, luma, computeLayout, tileAtPixel, tilePixelX, tilePixelY, render, drawSplash, drawHashEmojis, setPitch, TILE_SIZE, GAP } from './render';
import type { Tile, ParsedLevel } from './level';
import type { GridLayout, Color, SplashState } from './render';
import { currentPalette, isDark, setDarkMode } from './theme';
import { setupHowtoTutorial } from './tutorial';
import { hashString } from './hash';
import { importTransfer, STORAGE_PREFIX, SETTINGS_PREFIX } from './transfer';
import { SPLASH_DURATION_MS, splashMaxRadius, splashRadius } from './splash';
import { generateDraft, loadDraft, reanalyzeDraft, draftUrlParams, draftFromUrlParams, blessWord, rejectWord, addWord, confirmDraft, renderReviewList } from './draft';
import type { Draft, ReviewEntry } from './draft';

// Absorb any localStorage handed over from the old fire.casa origin (see
// transfer.ts) before any settings or level records are read below.
importTransfer();

let showEmojiHash = false;
let hardMode = false;

// I am fully aware that the password mechanism here is client-side only and bullshit, but I thought it was funny and so I did it.
const DEV_SALT = '0a437c5ffac39f35596e10a60cce58e2';
const DEV_HASH = '2762dbfb59481f01afc3931051f9c3bef04627504c15d8aaa34091bdfc1bbb50';

let devMode = false;

// The level-drafting tools need the dev server's /__dev/ endpoints, so they
// only switch on under `npm run dev`; on the deployed site they never appear.
function draftToolsEnabled(): boolean {
  return import.meta.env.DEV && devMode;
}

async function checkDevPassword(password: string): Promise<boolean> {
  if (!DEV_SALT || !DEV_HASH) return false;
  const toBytes = (hex: string) => new Uint8Array(hex.match(/../g)!.map(b => parseInt(b, 16)));
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toBytes(DEV_SALT), iterations: 100_000 },
    keyMaterial, 256,
  );
  return [...new Uint8Array(derived)].map(b => b.toString(16).padStart(2, '0')).join('') === DEV_HASH;
}

const devPasswordParam = new URLSearchParams(window.location.search).get('dev-password');
const devPasswordPromise = devPasswordParam ? checkDevPassword(devPasswordParam) : Promise.resolve(false);

const GRAVITY_TILES_PER_S2 = 3000 / 64;

let PITCH = TILE_SIZE + GAP;
let ADD_RADIUS = PITCH * 0.45;
let REMOVE_RADIUS = PITCH * 0.40;
let GRAVITY = 3000;
let COLUMN_STAGGER = TILE_SIZE * 3;
let FALL_ENTRY_EXTRA = TILE_SIZE * 6;

function applyScale(pitch: number): void {
  setPitch(pitch);
  PITCH = TILE_SIZE + GAP;
  ADD_RADIUS = PITCH * 0.45;
  REMOVE_RADIUS = PITCH * 0.40;
  GRAVITY = GRAVITY_TILES_PER_S2 * TILE_SIZE;
  COLUMN_STAGGER = TILE_SIZE * 3;
  FALL_ENTRY_EXTRA = TILE_SIZE * 6;
}

const canvas = document.getElementById('game') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
let canvasW = 0;
let canvasH = 0;

function setCanvasSize(w: number, h: number) {
  const dpr = window.devicePixelRatio || 1;
  canvasW = w;
  canvasH = h;
  const bufW = Math.round(w * dpr);
  const bufH = Math.round(h * dpr);
  if (canvas.width !== bufW || canvas.height !== bufH) {
    canvas.width = bufW;
    canvas.height = bufH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
};

const undoIcon = new Image();
let undoIconLoaded = false;
undoIcon.onload = () => { undoIconLoaded = true; };
undoIcon.src = import.meta.env.BASE_URL + 'undo.svg';

// Light-gray copy of the (solid black) undo icon for dark mode, tinted via
// source-in compositing on an offscreen canvas. ctx.filter would be simpler,
// but WebKit never shipped it, so on iOS the filter silently no-ops and the
// icon stayed black on the dark background.
let darkUndoIconCanvas: HTMLCanvasElement | null = null;

function darkUndoIcon(sizePx: number): HTMLCanvasElement {
  if (darkUndoIconCanvas && darkUndoIconCanvas.width === sizePx) return darkUndoIconCanvas;
  const off = document.createElement('canvas');
  off.width = sizePx;
  off.height = sizePx;
  const octx = off.getContext('2d')!;
  octx.drawImage(undoIcon, 0, 0, sizePx, sizePx);
  octx.globalCompositeOperation = 'source-in';
  // Matches what invert(1) brightness(0.82) produced from solid black.
  octx.fillStyle = 'rgb(209,209,209)';
  octx.fillRect(0, 0, sizePx, sizePx);
  darkUndoIconCanvas = off;
  return off;
}

let undoIconFirstShownTime: number | null = null;
let undoIconFadeComplete = false;
let undoIconFadeLoopRunning = false;

function runUndoIconFadeLoop() {
  if (undoIconFadeLoopRunning) return;
  undoIconFadeLoopRunning = true;
  function frame() {
    redraw();
    if (!undoIconFadeComplete) requestAnimationFrame(frame);
    else undoIconFadeLoopRunning = false;
  }
  requestAnimationFrame(frame);
}

function drawUndoIcon() {
  if (!undoIconLoaded) return;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const size = Math.max(Math.min(canvasW, canvasH) * 0.06, 2.7 * rem);
  const pad = size * 0.5;

  const fullAlpha = isDark() ? 0.65 : 0.525;
  let alpha = fullAlpha;
  if (!undoIconFadeComplete) {
    const now = performance.now();
    if (undoIconFirstShownTime === null) { undoIconFirstShownTime = now; runUndoIconFadeLoop(); }
    const elapsed = now - undoIconFirstShownTime;
    if (elapsed < 2000) return;
    if (elapsed < 4000) alpha = fullAlpha * (elapsed - 2000) / 2000;
    else undoIconFadeComplete = true;
  }

  ctx.save();
  ctx.globalAlpha = alpha;
  // The icon art is solid black; in dark mode swap in the light-gray copy so
  // it reads against the dark background.
  const dpr = window.devicePixelRatio || 1;
  const icon = isDark() ? darkUndoIcon(Math.max(1, Math.round(size * dpr))) : undoIcon;
  ctx.drawImage(icon, pad, pad, size, size);
  ctx.restore();
  undoIconHit = { x: 0, y: 0, w: size + pad * 2, h: size + pad * 2 };
}


setCanvasSize(Math.round(window.innerWidth * 0.9), Math.round(window.innerHeight * 0.70));

let words: Set<string> = new Set();
let tiles: Tile[] = [];
let levelTiles: Tile[] = [];
let layout: GridLayout;
let levelNumCols = 0;
let levelNumRows = 0;
let color: Color;
let hoveredTile: Tile | null = null;
let chain: Tile[] = [];
let cursorX = 0;
let cursorY = 0;
let animating = false;
let levelComplete = false;
let endCardTimer: ReturnType<typeof setTimeout> | null = null;
let history: Tile[][] = [];
let wordHistory: string[] = [];
let currentParsedLevel: ParsedLevel | null = null;
let currentLevelDate: Date | null = null;
let clearedOnStr: string = '';
let leftChevronHit: { x: number; y: number; w: number; h: number } | null = null;
let rightChevronHit: { x: number; y: number; w: number; h: number } | null = null;
let undoIconHit: { x: number; y: number; w: number; h: number } | null = null;
let hasPrevLevel = false;
let hasNextLevel = false;
// Whether checkNextLevel has settled, so "+ Generate new" doesn't flash up
// while we're still finding out if a next level exists.
let nextLevelChecked = false;
// When set, the right-hand nav control reads "+ Generate new" and makes a
// draft level instead of navigating (dev drafting tools only).
let rightNavGenerates = false;
// The one draft level in progress, if any. It lives only in memory and sits
// on the day after the last official level.
let draft: Draft | null = null;
let generating = false;
// Center of the last tile of the last word committed; the splash in
// completeLevel originates here rather than at the cursor.
let lastWordEndX = 0;
let lastWordEndY = 0;

// --- splashes ---
// (All tuning knobs — duration, radius/alpha curves, max radius — live in
// splash.ts. This section is just the animation bookkeeping.)

interface Splash { x: number; y: number; startTime: number; duration: number; maxRadius: number; }
let splashes: Splash[] = [];
let splashLoopRunning = false;

function activeSplashStates(now: number): SplashState[] {
  splashes = splashes.filter(s => s.startTime + s.duration > now);
  return splashes
    .filter(s => s.startTime <= now)
    .map(s => {
      const p = (now - s.startTime) / s.duration;
      return {
        x: s.x,
        y: s.y,
        progress: p,
        radius: splashRadius(p, s.maxRadius),
      };
    });
}

// The on-screen candy color, enriched for dark mode (see toDarkLevelColor).
function themedColor(): Color {
  return isDark() ? toDarkLevelColor(color) : color;
}

function updateCopyButtonColor() {
  const c = themedColor();
  copyBtn.style.backgroundColor = `rgb(${c.r},${c.g},${c.b})`;
  copyBtn.style.color = luma(c) > 160 ? '#000' : '#fff';
}

function renderFrame(now = performance.now(), overrides: Parameters<typeof render>[5] = {}) {
  const palette = currentPalette();
  render(ctx, tiles, layout, themedColor(), palette, {
    hoveredTile, chain, cursorX, cursorY,
    splashes: activeSplashStates(now),
    hardMode,
    ...overrides,
  });
  if (showEmojiHash && layout) drawHashEmojis(ctx, layout, buildEmojiHash(), canvasH);
  drawDateLabel();
  undoIconHit = null;
  if (history.length > 0 && !levelComplete) drawUndoIcon();
}

function redraw() { renderFrame(); }

// Canvas text drawn before a webfont finishes loading keeps the fallback
// font, so repaint the emoji hash once the emoji font arrives. (DOM text
// reflows on its own; only the canvas needs this.)
document.fonts.load("1rem 'Perplexions Emoji'").then(() => { if (layout) redraw(); });

function runSplashLoop() {
  if (splashLoopRunning || animating) return;
  if (splashes.length === 0) { redraw(); return; }
  splashLoopRunning = true;
  function frame(now: number) {
    if (animating) { splashLoopRunning = false; return; }
    renderFrame(now);
    if (splashes.length > 0) {
      requestAnimationFrame(frame);
    } else {
      splashLoopRunning = false;
    }
  }
  requestAnimationFrame(frame);
}

function addSplash(x: number, y: number, duration: number, maxRadius: number) {
  splashes.push({ x, y, startTime: performance.now(), duration, maxRadius });
  if (!animating) runSplashLoop();
}

// TEMPORARY (splash-tuning branch): when enabled, init() skips the game
// entirely and fires end-of-level color bursts one after another on an empty
// canvas, so the splash curves above can be eyeballed in isolation. Goes
// through the real activeSplashStates/drawSplash pipeline, at the same
// duration and maxRadius completeLevel uses.
const SPLASH_DEMO = false;
// Pause between one demo burst dying and the next firing.
const SPLASH_DEMO_GAP_MS = 400;

function runSplashDemo() {
  for (const id of ['credits-btn', 'settings-btn', 'howto-btn']) {
    document.getElementById(id)!.style.display = 'none';
  }
  const resize = () => setCanvasSize(Math.round(window.innerWidth * 0.9), Math.round(window.innerHeight * 0.70));
  resize();
  window.addEventListener('resize', resize);

  const fire = () => {
    color = randomLevelColor((Math.random() * 2 ** 32) >>> 0);
    splashes.push({
      x: canvasW * (0.2 + Math.random() * 0.6),
      y: canvasH * (0.2 + Math.random() * 0.6),
      startTime: performance.now(),
      duration: SPLASH_DURATION_MS,
      maxRadius: splashMaxRadius(canvasW, canvasH),
    });
  };
  fire();
  setInterval(fire, SPLASH_DURATION_MS + SPLASH_DEMO_GAP_MS);

  function frame(now: number) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = currentPalette().background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    for (const s of activeSplashStates(now)) drawSplash(ctx, s, themedColor());
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

// --- local storage ---

interface LevelRecord {
  cleared?: string;
  clearedHard?: string;
}

function clearedOnLabel(dateSlug: string, hard: boolean): string {
  const d = new Date(`${dateSlug}T12:00:00`);
  const month = d.toLocaleString('en-US', { month: 'short' });
  const date = `${d.getFullYear()} ${month} ${d.getDate()}`;
  return hard ? `Hard mode cleared on ${date}` : `Cleared on ${date}`;
}

function clearedOnLabelFor(record: LevelRecord): string {
  if (record.clearedHard) return clearedOnLabel(record.clearedHard, true);
  if (record.cleared) return clearedOnLabel(record.cleared, false);
  return '';
}

function getLevelRecord(date: Date): LevelRecord {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + formatDate(date));
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function updateShowEmojiHash(record: LevelRecord) {
  const completedBefore = !!(hardMode ? record.clearedHard : record.cleared);
  showEmojiHash = completedBefore ? showHashCompletedCheckbox.checked : showHashFirstCheckbox.checked;
}

function updateLevelRecord(date: Date, updates: Partial<LevelRecord>) {
  try {
    const record = getLevelRecord(date);
    localStorage.setItem(STORAGE_PREFIX + formatDate(date), JSON.stringify({ ...record, ...updates }));
  } catch {}
}

// --- level complete ---

const endCard = document.getElementById('end-card')!;
const copyBtn = document.getElementById('copy-results') as HTMLButtonElement;
const replayHardBtn = document.getElementById('replay-no-hash') as HTMLButtonElement;
const hardModeTag = document.getElementById('hard-mode-tag') as HTMLParagraphElement;
const solutionHashEmojis = document.getElementById('solution-hash-emojis') as HTMLSpanElement;

// Overlays fade via the .overlay-visible class (opacity transition); they start
// hidden by CSS default, so creation just appends them.
const showOverlay = (o: HTMLElement) => {
  o.classList.add('overlay-visible');
  if (hoveredTile) { hoveredTile = null; redraw(); }
};
const hideOverlay = (o: HTMLElement) => o.classList.remove('overlay-visible');
const isOverlayVisible = (o: HTMLElement) => o.classList.contains('overlay-visible');

const creditsCard = document.getElementById('credits-card')!;
const creditsOverlay = document.createElement('div');
creditsOverlay.id = 'credits-overlay';
document.body.appendChild(creditsOverlay);

const endCardOverlay = document.createElement('div');
endCardOverlay.id = 'end-card-overlay';
document.body.appendChild(endCardOverlay);

// Transparent full-screen shield that swallows every pointer event during the
// gap between clearing a level and the end card appearing. Without it, the
// chevrons/undo and the menu buttons stay live in that window (see
// completeLevel), letting the player navigate away or stack a menu under the
// end card. The end-card overlay takes over the blocking once the card shows.
const inputShield = document.createElement('div');
inputShield.id = 'input-shield';
document.body.appendChild(inputShield);

endCardOverlay.addEventListener('click', () => {
  if (currentParsedLevel && currentLevelDate) {
    startLevel(currentParsedLevel, currentLevelDate, hardMode);
  }
});

document.getElementById('credits-btn')!.addEventListener('click', () => {
  creditsCard.hidden = false;
  showOverlay(creditsOverlay);
});

creditsOverlay.addEventListener('click', () => {
  hideOverlay(creditsOverlay);
  creditsCard.classList.add('sweeping-out');
  creditsCard.addEventListener('animationend', () => {
    creditsCard.hidden = true;
    creditsCard.classList.remove('sweeping-out');
  }, { once: true });
});

const settingsCard = document.getElementById('settings-card')!;
const settingsOverlay = document.createElement('div');
settingsOverlay.id = 'settings-overlay';
document.body.appendChild(settingsOverlay);

function getSetting(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(SETTINGS_PREFIX + key);
    return raw === null ? fallback : raw === 'true';
  } catch { return fallback; }
}

function setSetting(key: string, value: boolean) {
  try {
    localStorage.setItem(SETTINGS_PREFIX + key, String(value));
  } catch {}
}

const showHashCompletedCheckbox = document.getElementById('setting-show-hash-completed') as HTMLInputElement;
const showHashFirstCheckbox = document.getElementById('setting-show-hash-first') as HTMLInputElement;
const hardModeCheckbox = document.getElementById('setting-hard-mode') as HTMLInputElement;
const darkModeCheckbox = document.getElementById('setting-dark-mode') as HTMLInputElement;

showHashCompletedCheckbox.checked = getSetting('show-hash', true);
showHashFirstCheckbox.checked = getSetting('show-hash-first', false);
hardModeCheckbox.checked = getSetting('hard-mode', false);

// Default to dark mode on first visit (until the user toggles it, which
// persists): most players prefer dark, and the majority never change their
// system's light default. Overrides the system's prefers-color-scheme.
darkModeCheckbox.checked = getSetting('dark-mode', true);
setDarkMode(darkModeCheckbox.checked);

showHashCompletedCheckbox.addEventListener('change', () => {
  setSetting('show-hash', showHashCompletedCheckbox.checked);
  if (currentLevelDate) { updateShowEmojiHash(getLevelRecord(currentLevelDate)); redraw(); }
});
showHashFirstCheckbox.addEventListener('change', () => {
  setSetting('show-hash-first', showHashFirstCheckbox.checked);
  if (currentLevelDate) { updateShowEmojiHash(getLevelRecord(currentLevelDate)); redraw(); }
});
hardModeCheckbox.addEventListener('change', () => {
  setSetting('hard-mode', hardModeCheckbox.checked);
  if (currentParsedLevel && currentLevelDate) startLevel(currentParsedLevel, currentLevelDate);
});
darkModeCheckbox.addEventListener('change', () => {
  setSetting('dark-mode', darkModeCheckbox.checked);
  setDarkMode(darkModeCheckbox.checked);
  updateCopyButtonColor();
  redraw();
});

function setButtonIcon(selector: string, file: string) {
  const icon = document.querySelector(selector) as HTMLElement;
  const url = `url(${import.meta.env.BASE_URL}${file})`;
  icon.style.setProperty('-webkit-mask-image', url);
  icon.style.setProperty('mask-image', url);
}
setButtonIcon('#credits-btn .btn-icon', 'credits.svg');
setButtonIcon('#settings-btn .btn-icon', 'settings.svg');
setButtonIcon('#howto-btn .btn-icon', 'help.svg');

document.getElementById('settings-btn')!.addEventListener('click', () => {
  settingsCard.hidden = false;
  showOverlay(settingsOverlay);
});

settingsOverlay.addEventListener('click', () => {
  hideOverlay(settingsOverlay);
  settingsCard.classList.add('sweeping-out');
  settingsCard.addEventListener('animationend', () => {
    settingsCard.hidden = true;
    settingsCard.classList.remove('sweeping-out');
  }, { once: true });
});

const howtoCard = document.getElementById('howto-card')!;
const howtoOverlay = document.createElement('div');
howtoOverlay.id = 'howto-overlay';
document.body.appendChild(howtoOverlay);

const howtoTutorial = setupHowtoTutorial(document.getElementById('howto-canvas') as HTMLCanvasElement);

const howtoBtn = document.getElementById('howto-btn')!;
howtoBtn.addEventListener('click', () => {
  howtoCard.hidden = false;
  showOverlay(howtoOverlay);
  howtoTutorial.start();
});

// Pop the how-to card automatically on a player's first visit, exactly as if
// they'd clicked the button. Any pre-existing perplexions- key (level records,
// settings, data migrated from fire.casa) marks a returning player from before
// this flag existed — set the flag silently for them rather than re-showing a
// tutorial they've already seen. If localStorage is unavailable we can't
// remember having shown it, so never auto-show rather than nag every visit.
function maybeShowFirstVisitHowto() {
  try {
    if (getSetting('seen-howto', false)) return;
    let returning = false;
    for (let i = 0; i < localStorage.length; i++) {
      if (localStorage.key(i)?.startsWith(STORAGE_PREFIX)) { returning = true; break; }
    }
    setSetting('seen-howto', true);
    if (!returning) howtoBtn.click();
  } catch {}
}

howtoOverlay.addEventListener('click', () => {
  hideOverlay(howtoOverlay);
  howtoTutorial.stop();
  howtoCard.classList.add('sweeping-out');
  howtoCard.addEventListener('animationend', () => {
    howtoCard.hidden = true;
    howtoCard.classList.remove('sweeping-out');
  }, { once: true });
});

// --- level drafting (dev only) ---

const draftTools = document.getElementById('draft-tools')!;
const reviewBtn = document.getElementById('review-btn') as HTMLButtonElement;
const addWordBtn = document.getElementById('add-word-btn') as HTMLButtonElement;
const addWordCard = document.getElementById('add-word-card') as HTMLFormElement;
const addWordInput = document.getElementById('add-word-input') as HTMLInputElement;
const addWordOverlay = document.createElement('div');
addWordOverlay.id = 'add-word-overlay';
document.body.appendChild(addWordOverlay);
const reviewCard = document.getElementById('review-card')!;
const reviewSolutionList = document.getElementById('review-solution')!;
const reviewOthersList = document.getElementById('review-others')!;
const reviewOthersCount = document.getElementById('review-others-count')!;
const confirmDraftBtn = document.getElementById('confirm-draft') as HTMLButtonElement;
const reviewOverlay = document.createElement('div');
reviewOverlay.id = 'review-overlay';
document.body.appendChild(reviewOverlay);

// Set while the review dialog stands in for the end card after a draft is
// cleared: the end card follows once the dialog is closed.
let endCardAfterReview = false;

function renderReview() {
  if (!draft) return;
  renderReviewList(reviewSolutionList, draft.solution, decideWord, 'No solution words.');
  renderReviewList(reviewOthersList, draft.others, decideWord, 'Nothing else to review.');
  const pending = draft.others.filter(e => e.status === 'pending').length;
  reviewOthersCount.textContent = `(${pending} of ${draft.others.length} pending)`;
}

function decideWord(entry: ReviewEntry, status: 'blessed' | 'rejected') {
  const owner = draft;
  (status === 'blessed' ? blessWord : rejectWord)(entry.word).then(() => {
    entry.status = status;
    if (status === 'rejected') {
      // Unplayable from now on, this session included.
      words.delete(entry.word);
      if (owner?.solution.includes(entry)) owner.solutionRejected = true;
    }
    if (owner === draft) renderReview();
    redraw();
  }).catch(e => showToast(`Couldn't ${status === 'blessed' ? 'bless' : 'reject'} "${entry.word}": ${e.message}`));
}

function openReview() {
  renderReview();
  reviewCard.hidden = false;
  showOverlay(reviewOverlay);
}

function closeReview() {
  hideOverlay(reviewOverlay);
  reviewCard.hidden = true;
}

reviewOverlay.addEventListener('click', () => {
  closeReview();
  if (endCardAfterReview) { endCardAfterReview = false; showEndCard(); }
});

reviewBtn.addEventListener('click', openReview);

function openAddWord() {
  addWordInput.value = '';
  addWordCard.hidden = false;
  showOverlay(addWordOverlay);
  addWordInput.focus();
}

function closeAddWord() {
  hideOverlay(addWordOverlay);
  addWordCard.hidden = true;
}

addWordOverlay.addEventListener('click', closeAddWord);
addWordBtn.addEventListener('click', openAddWord);

// N opens the add-word dialog while the draft tools are showing.
window.addEventListener('keydown', e => {
  if (e.key.toLowerCase() !== 'n' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (draftTools.hidden || anyCardOpen()) return;
  // Keep the keystroke from also typing an "n" into the newly focused field.
  e.preventDefault();
  openAddWord();
});

// Adds the word to words.txt and blessed_words.txt, then re-analyzes the
// draft: a bigger dictionary means more legal moves and so more reachable
// board states, which can make an unpleasant word attemptable.
addWordCard.addEventListener('submit', e => {
  e.preventDefault();
  const word = addWordInput.value.trim().toLowerCase();
  if (!/^[a-z]+$/.test(word)) { showToast('Words are letters a–z only'); return; }
  closeAddWord();
  const owner = draft;
  addWord(word).then(async ({ addedToWords, addedToBlessed }) => {
    words.add(word);
    if (!addedToWords && !addedToBlessed) { showToast(`"${word}" was already in words.txt and blessed`); return; }
    showToast(addedToWords ? `Added "${word}"; re-analyzing the draft…` : `"${word}" was already in words.txt; blessed it`);
    if (!addedToWords || !owner) return;
    await reanalyzeDraft(owner);
    if (owner === draft) renderReview();
    redraw();
    showToast(owner.unpleasant
      ? `Warning: "${owner.unpleasant}" can now be attempted in this draft`
      : 'Re-analysis done: the draft still passes');
  }).catch(err => showToast(`Couldn't add "${word}": ${err.message}`));
});

// Takes over from the end card's reveal when a draft is cleared: the review
// dialog comes first, then the end card once it's closed.
function revealDraftReview() {
  endCardTimer = null;
  inputShield.style.display = 'none';
  endCardAfterReview = true;
  openReview();
}

function pushLevelUrl(date: Date, replace = false) {
  const params = new URLSearchParams();
  params.set('date', formatDate(date));
  if (devPasswordParam) params.set('dev-password', devPasswordParam);
  window.history[replace ? 'replaceState' : 'pushState'](null, '', `/puzzle/?${params}`);
}

// A draft's URL carries the level itself, so reloading (or going back to)
// it rebuilds the draft rather than losing it (see draftUrlParams).
function pushDraftUrl(d: Draft) {
  const params = new URLSearchParams(draftUrlParams(d));
  if (devPasswordParam) params.set('dev-password', devPasswordParam);
  window.history.pushState(null, '', `/puzzle/?${params}`);
}

function showDraft(d: Draft, pushUrl: boolean) {
  draft = d;
  startLevel(d.parsed, d.date);
  if (pushUrl) pushDraftUrl(d);
  if (d.unpleasant) showToast(`Warning: "${d.unpleasant}" can now be attempted in this draft`);
}

// Show the draft a URL describes: the one in memory if it matches, else one
// rebuilt by the dev server. Rejects if the URL holds no draft.
async function showDraftFromUrl(params: URLSearchParams): Promise<void> {
  const fromUrl = draftFromUrlParams(params);
  if (!fromUrl || !draftToolsEnabled()) throw new Error('no draft in URL');
  if (draft && draft.text === fromUrl.text) { showDraft(draft, false); return; }
  showDraft(await loadDraft(fromUrl.text, fromUrl.solution), false);
}

confirmDraftBtn.addEventListener('click', () => {
  const d = draft;
  if (!d || !isDraft) return;
  confirmDraftBtn.disabled = true;
  confirmDraft(d).then(() => {
    draft = null;
    forgetLevelExists(d.date);
    startLevel({ ...d.parsed, draft: false }, d.date);
    // Replace rather than push: the draft's URL would now rebuild a draft of
    // a level that is already official.
    pushLevelUrl(d.date, true);
  }).catch(e => {
    showToast(`Couldn't make the level official: ${e.message}`);
  }).finally(() => {
    confirmDraftBtn.disabled = false;
  });
});

// Escape dismisses whichever card is shown, as if its overlay were clicked.
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  for (const overlay of [creditsOverlay, settingsOverlay, howtoOverlay, addWordOverlay, reviewOverlay, endCardOverlay]) {
    if (isOverlayVisible(overlay)) { overlay.click(); break; }
  }
});

// Each card's close button dismisses it like clicking its overlay.
const cardCloseTargets: [HTMLElement, HTMLElement][] = [
  [creditsCard, creditsOverlay],
  [settingsCard, settingsOverlay],
  [howtoCard, howtoOverlay],
  [endCard, endCardOverlay],
  [reviewCard, reviewOverlay],
  [addWordCard, addWordOverlay],
];
for (const [card, overlay] of cardCloseTargets) {
  card.querySelector('.card-close')!.addEventListener('click', () => overlay.click());
}
document.getElementById('review-ok')!.addEventListener('click', () => reviewOverlay.click());

function buildResultsString(): string {
  const date = currentLevelDate ?? new Date();
  const month = date.toLocaleString('en-US', { month: 'short' });
  const dateLabel = `${date.getFullYear()} ${month} ${date.getDate()}${hardMode ? ' (hard mode)' : ''}`;
  const dateSlug = formatDate(date);
  const wordEmojis = wordHistory.map(w => WORD_EMOJIS[hashString(`${dateSlug} ${w}`) % WORD_EMOJIS.length]);
  // Share links use the /puzzle/ path: it serves the same app, but its HTML
  // has no social-embed tags, so pasted results don't unfurl (see
  // scripts/build-share-page.js). The bare-domain page keeps the embed tags.
  return [`Perplexions ${dateLabel} — ${wordEmojis.join(' ')}`, `https://perplexions.io/puzzle/?date=${dateSlug}`].join('\n');
}

copyBtn.addEventListener('click', () => {
  navigator.clipboard.writeText(buildResultsString());
  copyBtn.style.width = `${copyBtn.offsetWidth}px`;
  copyBtn.textContent = 'Copied!';
});

function buildEmojiHash(): string[] {
  const dateSlug = formatDate(currentLevelDate ?? new Date());
  return wordHistory.map(w => WORD_EMOJIS[hashString(`${dateSlug} ${w}`) % WORD_EMOJIS.length]);
}

function showEndCard() {
  // The clear was persisted in completeLevel; reflect it in the on-board
  // "cleared on" sub-label now, so its timing matches the card's appearance.
  if (currentLevelDate && !isDraft) {
    clearedOnStr = clearedOnLabelFor(getLevelRecord(currentLevelDate));
  }
  solutionHashEmojis.textContent = buildEmojiHash().join('');
  updateCopyButtonColor();
  replayHardBtn.textContent = hardMode ? 'Replay on normal mode' : 'Replay on hard mode';
  copyBtn.textContent = hardMode ? 'Copy hard-mode results' : 'Copy results';
  hardModeTag.hidden = !hardMode;
  endCard.removeAttribute('hidden');
  showOverlay(endCardOverlay);
  // The end-card overlay now blocks input; hand off from the shield. The timer
  // has fired, so drop the reference (the reveal is no longer pending).
  endCardTimer = null;
  inputShield.style.display = 'none';
  updateEmojiHashFontSize();
  redraw();
}
function hideEndCard() {
  endCard.setAttribute('hidden', '');
  hideOverlay(endCardOverlay);
  // If the level is reset during the limbo window (before the end card shows),
  // cancel the pending reveal so it can't fire on the newly-loaded level, and
  // make sure the shield doesn't stay up blocking input.
  if (endCardTimer !== null) { clearTimeout(endCardTimer); endCardTimer = null; }
  endCardAfterReview = false;
  inputShield.style.display = 'none';
  copyBtn.style.width = '';
  copyBtn.style.backgroundColor = '';
  copyBtn.style.color = '';
  copyBtn.textContent = 'Copy results';
}

document.getElementById('replay')!.addEventListener('click', () => {
  if (currentParsedLevel && currentLevelDate) {
    startLevel(currentParsedLevel, currentLevelDate, hardMode);
  }
});

replayHardBtn.addEventListener('click', () => {
  if (currentParsedLevel && currentLevelDate) {
    startLevel(currentParsedLevel, currentLevelDate, !hardMode);
  }
});

// --- input ---

function isAdjacent(a: Tile, b: Tile): boolean {
  if (hardMode) return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1;
  return Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && (a.x !== b.x || a.y !== b.y);
}

function distToCenter(tile: Tile, px: number, py: number): number {
  const cx = tilePixelX(tile, layout) + TILE_SIZE / 2;
  const cy = tilePixelY(tile, layout) + TILE_SIZE / 2;
  return Math.hypot(px - cx, py - cy);
}

function checkPrevLevel() {
  hasPrevLevel = false;
  if (!currentLevelDate) return;
  const prev = new Date(currentLevelDate.getTime() - 86400000);
  levelFileExists(prev).then(exists => {
    hasPrevLevel = exists;
    if (levelNumCols) redraw();
    if (exists) levelFileExists(new Date(prev.getTime() - 86400000));
  });
}

function isDraftDate(date: Date): boolean {
  return !!draft && formatDate(draft.date) === formatDate(date);
}

function checkNextLevel() {
  hasNextLevel = false;
  nextLevelChecked = false;
  if (!currentLevelDate) return;
  // A draft has nothing after it; from there the nav offers a re-roll.
  if (isDraft) { nextLevelChecked = true; return; }
  const next = new Date(currentLevelDate.getTime() + 86400000);
  if (!devMode && next.getTime() > effectiveToday.getTime()) { nextLevelChecked = true; return; }
  if (isDraftDate(next)) { hasNextLevel = true; nextLevelChecked = true; return; }
  const checkingFor = currentLevelDate;
  levelFileExists(next).then(exists => {
    if (currentLevelDate !== checkingFor) return;
    hasNextLevel = exists;
    nextLevelChecked = true;
    if (levelNumCols) redraw();
    if (exists) levelFileExists(new Date(next.getTime() + 86400000));
  });
}

// Generate a draft level and show it. It replaces any draft already in
// progress (on a draft, this is how "+ Generate new" re-rolls).
function generateDraftLevel() {
  if (generating || !currentLevelDate) return;
  generating = true;
  redraw();
  generateDraft().then(d => {
    showDraft(d, true);
  }).catch(e => {
    showToast(`Couldn't generate a level: ${e.message}`);
  }).finally(() => {
    generating = false;
    redraw();
  });
}

function onRightNav() {
  if (rightNavGenerates) generateDraftLevel();
  else navigateByDays(1);
}

function navigateByDays(delta: number) {
  const base = currentLevelDate ?? today;
  const date = new Date(base.getTime() + delta * 86400000);
  if (draft && isDraftDate(date)) { showDraft(draft, true); return; }
  loadLevel(date, devMode).then(parsed => {
    startLevel(parsed, date);
    pushLevelUrl(date);
  }).catch(() => {
    if (delta < 0) hasPrevLevel = false;
    if (delta > 0) hasNextLevel = false;
    redraw();
  });
}

function hitTest(r: { x: number; y: number; w: number; h: number }, px: number, py: number) {
  return px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
}

// Extends or retracts the active chain toward the cursor: backs off if the
// cursor returns near the second-to-last tile, otherwise grabs an adjacent
// tile whose center is within reach. Assumes the chain is non-empty.
function extendChain() {
  const last = chain[chain.length - 1];
  const secondToLast = chain.length >= 2 ? chain[chain.length - 2] : null;
  if (secondToLast && distToCenter(secondToLast, cursorX, cursorY) < REMOVE_RADIUS) {
    chain.pop();
  } else {
    for (const tile of tiles) {
      if (tile === last || chain.includes(tile)) continue;
      if (!isAdjacent(last, tile)) continue;
      if (distToCenter(tile, cursorX, cursorY) < ADD_RADIUS) { chain.push(tile); break; }
    }
  }
}

// Commits the active chain if it spells a valid word: records history, removes
// the tiles, and starts the cascade. Otherwise clears the chain. `rehover`
// picks what is hovered after a failed word — the mouse re-hovers the tile
// under the cursor; touch has no hover and passes false.
function commitChain(rehover: boolean) {
  if (chain.length === 0) return;
  const word = chain.map(t => t.letter).join('');
  if (words.has(word)) {
    history.push(tiles);
    wordHistory.push(word.toUpperCase());
    // Remembered in case this word empties the board: completeLevel fires
    // asynchronously (after the cascade settles), by which point chain has
    // been cleared and the tile itself is gone, so its center must be
    // captured now.
    const lastTile = chain[chain.length - 1];
    lastWordEndX = tilePixelX(lastTile, layout) + TILE_SIZE / 2;
    lastWordEndY = tilePixelY(lastTile, layout) + TILE_SIZE / 2;
    const removed = new Set(chain);
    tiles = tiles.filter(t => !removed.has(t));
    chain = [];
    hoveredTile = null;
    startCascadeAnimation();
  } else {
    chain = [];
    hoveredTile = rehover ? tileAtPixel(tiles, cursorX, cursorY, layout) : null;
    redraw();
  }
}

canvas.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  const rect = canvas.getBoundingClientRect();
  cursorX = e.clientX - rect.left;
  cursorY = e.clientY - rect.top;
  if (leftChevronHit && hitTest(leftChevronHit, cursorX, cursorY)) { navigateByDays(-1); return; }
  if (rightChevronHit && hitTest(rightChevronHit, cursorX, cursorY)) { onRightNav(); return; }
  if (undoIconHit && hitTest(undoIconHit, cursorX, cursorY)) { undo(); return; }
  if (animating || levelComplete || !layout) return;
  const hit = tileAtPixel(tiles, cursorX, cursorY, layout);
  if (hit) {
    chain = [hit];
    hoveredTile = null;
    redraw();
  }
});

// True while any menu/end card is open (its overlay covers the board).
function anyCardOpen(): boolean {
  return isOverlayVisible(settingsOverlay) || isOverlayVisible(creditsOverlay) ||
         isOverlayVisible(howtoOverlay) || isOverlayVisible(endCardOverlay) ||
         isOverlayVisible(reviewOverlay) || isOverlayVisible(addWordOverlay);
}

window.addEventListener('mousemove', e => {
  const rect = canvas.getBoundingClientRect();
  cursorX = e.clientX - rect.left;
  cursorY = e.clientY - rect.top;
  const overChevron = (leftChevronHit && hitTest(leftChevronHit, cursorX, cursorY)) ||
                      (rightChevronHit && hitTest(rightChevronHit, cursorX, cursorY)) ||
                      (undoIconHit && hitTest(undoIconHit, cursorX, cursorY));
  canvas.style.cursor = overChevron ? 'pointer' : '';
  if (animating || levelComplete || !layout) return;

  // Don't light up tiles under a card; it's distracting while using the menu.
  if (anyCardOpen()) {
    if (hoveredTile) { hoveredTile = null; redraw(); }
    return;
  }

  if (chain.length === 0) {
    const hit = tileAtPixel(tiles, cursorX, cursorY, layout);
    if (hit !== hoveredTile) { hoveredTile = hit; redraw(); }
    return;
  }

  extendChain();
  redraw();
});

canvas.addEventListener('mouseleave', () => {
  if (chain.length === 0 && hoveredTile) { hoveredTile = null; redraw(); }
});


window.addEventListener('mouseup', () => commitChain(true));

function undo() {
  if (animating || history.length === 0) return;
  tiles = history.pop()!;
  wordHistory.pop();
  levelComplete = false;
  hideEndCard();
  chain = [];
  hoveredTile = null;
  splashes = [];
  redraw();
}

window.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
    e.preventDefault();
    undo();
  }
});

canvas.addEventListener('contextmenu', e => {
  e.preventDefault();
  if (!levelComplete) undo();
});

canvas.addEventListener('touchstart', e => {
  e.preventDefault();
  const touch = e.touches[0];
  const rect = canvas.getBoundingClientRect();
  cursorX = touch.clientX - rect.left;
  cursorY = touch.clientY - rect.top;
  if (leftChevronHit && hitTest(leftChevronHit, cursorX, cursorY)) { navigateByDays(-1); return; }
  if (rightChevronHit && hitTest(rightChevronHit, cursorX, cursorY)) { onRightNav(); return; }
  if (undoIconHit && hitTest(undoIconHit, cursorX, cursorY)) { undo(); return; }
  if (animating || levelComplete || !layout) return;
  const hit = tileAtPixel(tiles, cursorX, cursorY, layout);
  if (hit) { chain = [hit]; hoveredTile = null; redraw(); }
}, { passive: false });

canvas.addEventListener('touchmove', e => {
  e.preventDefault();
  const touch = e.touches[0];
  const rect = canvas.getBoundingClientRect();
  cursorX = touch.clientX - rect.left;
  cursorY = touch.clientY - rect.top;
  if (animating || levelComplete || !layout || chain.length === 0) return;

  extendChain();
  redraw();
}, { passive: false });

canvas.addEventListener('touchend', e => {
  e.preventDefault();
  commitChain(false);
}, { passive: false });

// --- animation ---

interface FallingTile {
  tile: Tile;
  pixelY: number;
  velocityY: number;
  targetPixelY: number;
  settled: boolean;
}

// Marks the level finished: reveals the end card after a beat and fires the
// celebratory full-screen splash from the last tile of the last word.
function completeLevel() {
  levelComplete = true;
  // Persist the clear as soon as the level is finished, not when the end card
  // shows, so navigating away during the reveal delay still records it.
  // Draft levels are playtesting-only: never persist completion data.
  if (currentLevelDate && !isDraft) {
    const record = getLevelRecord(currentLevelDate);
    const slug = formatDate(new Date());
    const updates: Partial<LevelRecord> = {};
    if (!record.cleared) updates.cleared = slug;
    if (hardMode && !record.clearedHard) updates.clearedHard = slug;
    if (Object.keys(updates).length > 0) updateLevelRecord(currentLevelDate, updates);
  }
  inputShield.style.display = 'block';
  // A draft shows its word review first; the end card follows it.
  endCardTimer = setTimeout(isDraft ? revealDraftReview : showEndCard, 2000);
  addSplash(lastWordEndX, lastWordEndY, SPLASH_DURATION_MS, splashMaxRadius(canvasW, canvasH));
}

function runFallAnimation(fallingTiles: FallingTile[], onSettled?: () => void) {
  animating = true;
  const yMap = new Map<Tile, number>(fallingTiles.map(ft => [ft.tile, ft.pixelY]));
  let lastTime = performance.now();

  function frame(now: number) {
    const delta = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;

    let allSettled = true;
    for (const ft of fallingTiles) {
      if (ft.settled) continue;
      ft.velocityY += GRAVITY * delta;
      ft.pixelY += ft.velocityY * delta;
      if (ft.pixelY >= ft.targetPixelY) {
        ft.pixelY = ft.targetPixelY;
        ft.velocityY = 0;
        ft.settled = true;
      } else {
        allSettled = false;
      }
      yMap.set(ft.tile, ft.pixelY);
    }

    renderFrame(now, { getTilePixelY: tile => yMap.get(tile) ?? tilePixelY(tile, layout) });

    if (allSettled) {
      animating = false;
      if (tiles.length === 0) completeLevel();
      runSplashLoop();
      onSettled?.();
    } else {
      requestAnimationFrame(frame);
    }
  }

  requestAnimationFrame(frame);
}

// One-shot hook fired when the next entry drop finishes settling. init uses
// it to pop the first-visit tutorial only once the tiles have landed.
let onNextDropSettled: (() => void) | null = null;

function startDropAnimation() {
  const onSettled = onNextDropSettled ?? undefined;
  onNextDropSettled = null;
  runFallAnimation(tiles.map(tile => {
    const targetPixelY = tilePixelY(tile, layout);
    const fallDistance = layout.offsetY + layout.maxY * (TILE_SIZE + GAP) + TILE_SIZE
      + (tile.x - layout.minX + 1) * COLUMN_STAGGER + FALL_ENTRY_EXTRA + tile.y * PITCH * 0.5;
    return { tile, pixelY: targetPixelY - fallDistance, velocityY: 0, targetPixelY, settled: false };
  }), onSettled);
}

function startCascadeAnimation() {
  const preCascade = tiles;
  const newTiles = applyGravity(preCascade);
  tiles = newTiles;

  const fallingTiles: FallingTile[] = preCascade.map((oldTile, i) => {
    const newTile = newTiles[i];
    const startY = tilePixelY(oldTile, layout);
    const targetY = tilePixelY(newTile, layout);
    return { tile: newTile, pixelY: startY, velocityY: 0, targetPixelY: targetY, settled: startY === targetY };
  });

  if (fallingTiles.every(ft => ft.settled)) {
    if (tiles.length === 0) completeLevel();
    runSplashLoop();
    return;
  }

  runFallAnimation(fallingTiles);
}

function updateCanvasLayout() {
  if (!levelNumCols) return;
  const viewW = window.innerWidth;
  const viewH = window.innerHeight;
  const regionTop = viewH * 0.085;
  const regionH = viewH * 0.75;
  const pitch = Math.min((viewW * 0.90) / (levelNumCols + 1), regionH / (levelNumRows + 1.5));
  applyScale(pitch);
  const contentH = (levelNumRows + 1.5) * pitch;
  // Nudge every level up by a fixed amount, then back down by a fraction of its
  // pitch, tuned so a level at PRESERVED_PITCH keeps its original position while
  // smaller (smaller-pitch) levels settle a little higher.
  const VERTICAL_UP_VH = 2;
  const PRESERVED_PITCH = 106.8;
  const upPx = VERTICAL_UP_VH / 100 * viewH;
  const offsetY = regionTop + (regionH - contentH) / 2 + PITCH * 0.85 - upPx + upPx * (PITCH / PRESERVED_PITCH);
  canvas.style.width = `${viewW}px`;
  canvas.style.height = `${viewH}px`;
  canvas.style.left = '0';
  canvas.style.top = '0';
  setCanvasSize(viewW, viewH);
  layout = computeLayout(levelTiles, canvasW, canvasH, levelNumCols, offsetY);
}

const endCardH1 = document.querySelector('#end-card h1') as HTMLElement;
const solutionHashLabel = document.querySelector('.solution-hash-label') as HTMLElement;

function updateEndCardFontSize() {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const maxPx = rem * 2.475;
  const cardWidth = Math.min(Math.max(window.innerWidth * 0.5, 350), window.innerWidth * 0.85);
  const contentWidth = cardWidth - 4 * rem;
  const targetWidth = contentWidth * 0.90;
  ctx.font = '100px sans-serif';
  const fitPx = 100 * targetWidth / ctx.measureText('Level cleared!').width;
  endCardH1.style.fontSize = `${Math.min(maxPx, fitPx)}px`;
  const labelMaxPx = rem * 1.125;
  const labelFitPx = 100 * contentWidth * 0.80 / ctx.measureText('SOLUTION HASH').width;
  solutionHashLabel.style.fontSize = `${Math.min(labelMaxPx, labelFitPx)}px`;
  const tagMaxPx = rem;
  const tagText = 'HARD MODE COMPLETE';
  ctx.font = 'bold 100px sans-serif';
  const tagWidth = ctx.measureText(tagText).width + tagText.length * 0.08 * 100;
  const tagFitPx = 100 * contentWidth * 0.80 / tagWidth;
  hardModeTag.style.fontSize = `${Math.min(tagMaxPx, tagFitPx)}px`;
  updateEmojiHashFontSize(contentWidth);
}

function updateEmojiHashFontSize(contentWidth?: number) {
  if (endCard.hasAttribute('hidden')) return;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const cw = contentWidth ?? (Math.min(Math.max(window.innerWidth * 0.5, 350), window.innerWidth * 0.85) - 4 * rem);
  const maxWidth = cw * 0.90;
  solutionHashEmojis.style.fontSize = `${rem * 2.2}px`;
  solutionHashEmojis.style.width = 'max-content';
  const naturalWidth = solutionHashEmojis.getBoundingClientRect().width;
  solutionHashEmojis.style.width = '';
  if (naturalWidth > maxWidth) {
    solutionHashEmojis.style.fontSize = `${rem * 2.2 * maxWidth / naturalWidth}px`;
  }
}

function onResize() {
  updateCanvasLayout();
  updateEndCardFontSize();
  if (levelNumCols) redraw();
}

new ResizeObserver(onResize).observe(document.documentElement);
window.addEventListener('resize', onResize);
window.visualViewport?.addEventListener('resize', onResize);
window.addEventListener('pageshow', e => { if (e.persisted) onResize(); });
window.addEventListener('popstate', () => {
  const params = new URLSearchParams(window.location.search);
  if (params.has('draft')) {
    showDraftFromUrl(params).catch(e => showToast(`Couldn't load the draft: ${e.message}`));
    return;
  }
  const param = params.get('date');
  const date = param ? new Date(`${param}T12:00:00`) : effectiveToday;
  loadLevel(date, devMode).then(parsed => startLevel(parsed, date));
});

// --- init ---

const dateParam = new URLSearchParams(window.location.search).get('date');

// LEGACY SUPPORT: share links generated before 2026-07-09 pointed at the root
// (/?date=...), and such links live forever in old Discord messages, BlueSky
// posts, etc. — so ?date= must keep working on the root page, not just under
// /puzzle/. Today that support is automatic (both paths serve the same HTML,
// and date handling is path-agnostic), but if that architecture ever changes,
// root ?date= links must still load — or at least redirect to — the right
// level. Here we rewrite such URLs to the current /puzzle/ format so the
// address bar matches what we'd share today. (Cosmetic: link crawlers fetch
// the root page regardless, and the bare root without a date stays put —
// it's the homepage.)
if (dateParam !== null && window.location.pathname !== '/puzzle/') {
  window.history.replaceState(null, '', `/puzzle/${window.location.search}`);
}

// Conversely, a dateless /puzzle/ URL has no reason to exist — it's just the
// homepage under the wrong path. Send it home (preserving any other params,
// e.g. dev-password). Matching /puzzle without the trailing slash too costs
// nothing, though in production GitHub Pages already redirects it to /puzzle/.
const draftParam = new URLSearchParams(window.location.search).get('draft');
if (dateParam === null && draftParam === null && /^\/puzzle\/?$/.test(window.location.pathname)) {
  window.history.replaceState(null, '', `/${window.location.search}`);
}

const today = new Date();
const effectiveToday = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12);

const WORD_EMOJIS = [
  '🔥','💭','😭','😏','🤭','😂','🥺','🙂‍↔️','💚','😶','🙄','😬','🤧','😩','✊','👈','👉','👆','👇','🍎',
  '🧚','👕','😎',
  '🐱','🦊','🐰','🐭','🐸','🐦','🐣','🙉','🙊','🙈','🪿','🦆','🦅','🦉','🦇','🐝','🪱','🐛','🦋','🐌','🐞','🪲','🪳','🦗','🐙','🐍','🪼','🦐','🐠','🐟','🦀','🐅','🦒','🐑','🐖','🐈','🪶','🐓','🪽','🦃','🦜',
  '🌳','🍄','🪹','🪺','🍂','🍁','🌵','🌱','🍃','🌺','🌹',
  '🌑','🌕','⭐','☀️','☄️','🌧️','⛈️','💦','☂️',
  '🙂‍↕️','🍊','🍋','🍇','🍑','🍆','🍌','🥬','🫑','🥕','🌽','🧅','🦴','🥫','🧁','🍦','🍨','🍭','🎂','🫘','🍷',
  '⚽','🏀','🏈','⚾','🎾','🏹','🎣','🪁','🎱','🏆','🧩','🎷','🚀','🛸','⛏️','🪛','💎','💊','🧼','🔑','🪄','📌','✏️',
  '🩷','❤️','🧡','💛','✅','🩵','💙','💜','🩶','🤍','🤎',
  '▶️','⏸️','⏹️','🎵','⬜','🟠','🟦','🟥','🟫','🟣','🟩','🟨','🕒','🕣',
  '🍓','🍒','🥝','🌻','🌈','🍀','🐧','🎯','🎲','🔮',
];

function dateSeed(date: Date): number {
  const s = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  return hashString(s);
}

// Days that borrow another day's seeded color instead of using their own.
// Maps the special day to the date whose color it wears.
function borrowedColorDate(date: Date): Date | null {
  if (date.getFullYear() !== 2026 || date.getMonth() !== 6) return null;
  // Jul 8 borrows May 26; Jul 9 borrows May 16 (both hand-picked colors).
  if (date.getDate() === 8) return new Date(2026, 4, 26);
  if (date.getDate() === 9) return new Date(2026, 4, 16);
  return null;
}

let dateStr = '';
let isDraft = false;

const SOLUTION_REJECTED_WARNING = '⚠ An intended-solution word was rejected';
const UNPLEASANT_WARNING = '⚠ An unpleasant word can now be attempted';

function drawDateLabel() {
  if (!dateStr) return;
  const palette = currentPalette();
  const fontSize = Math.min(3 * canvasH / 100, 5 * canvasW / 100);
  const centerY = canvasH * 0.925;
  ctx.save();
  const label = isDraft ? 'DRAFT LEVEL' : dateStr;
  ctx.font = `${isDraft ? 'bold ' : ''}${fontSize}px sans-serif`;
  ctx.fillStyle = isDraft ? palette.draft : palette.dateLabel;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Drafts never record clears; their sub-label carries any warnings that
  // apply instead.
  const draftWarnings = [
    draft?.unpleasant ? UNPLEASANT_WARNING : '',
    draft?.solutionRejected ? SOLUTION_REJECTED_WARNING : '',
  ].filter(w => w);
  const subLabel = isDraft ? draftWarnings.join('  ·  ') : clearedOnStr;
  const dateOffset = subLabel ? fontSize * 1.136025 / 2 : 0;
  const dateY = centerY - dateOffset;
  ctx.fillText(label, canvasW / 2, dateY);
  const textW = ctx.measureText(label).width;

  if (subLabel) {
    ctx.font = `${isDraft ? 'bold ' : ''}${fontSize * 0.675}px sans-serif`;
    ctx.fillStyle = isDraft ? palette.draft : palette.subLabel;
    ctx.fillText(subLabel, canvasW / 2, dateY + fontSize * 1.136025);
  }
  const h = fontSize * 0.55;
  const w = fontSize * 0.30;
  const gap = fontSize * 1.21;
  ctx.strokeStyle = palette.chevron;
  ctx.lineWidth = fontSize * 0.12;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const chevronY = centerY - fontSize * 0.07;
  const pad = fontSize * 1.0;
  const showLeft = hasPrevLevel;
  const showRight = hasNextLevel;
  rightNavGenerates = !hasNextLevel && nextLevelChecked && draftToolsEnabled();

  leftChevronHit = null;
  if (showLeft) {
    const lx = canvasW / 2 - textW / 2 - gap;
    leftChevronHit = { x: lx - w - pad, y: chevronY - h / 2 - pad, w: w + pad * 2, h: h + pad * 2 };
    ctx.beginPath();
    ctx.moveTo(lx, chevronY - h / 2);
    ctx.lineTo(lx - w, chevronY);
    ctx.lineTo(lx, chevronY + h / 2);
    ctx.stroke();
  }

  rightChevronHit = null;
  if (showRight) {
    const rx = canvasW / 2 + textW / 2 + gap;
    rightChevronHit = { x: rx - pad, y: chevronY - h / 2 - pad, w: w + pad * 2, h: h + pad * 2 };
    ctx.beginPath();
    ctx.moveTo(rx, chevronY - h / 2);
    ctx.lineTo(rx + w, chevronY);
    ctx.lineTo(rx, chevronY + h / 2);
    ctx.stroke();
  } else if (rightNavGenerates) {
    const text = generating ? 'Generating…' : '+ Generate new';
    const rx = canvasW / 2 + textW / 2 + gap * 0.75;
    ctx.font = `${fontSize * 0.8}px sans-serif`;
    ctx.fillStyle = palette.chevron;
    ctx.textAlign = 'left';
    ctx.fillText(text, rx, dateY);
    const genW = ctx.measureText(text).width;
    rightChevronHit = { x: rx - pad / 2, y: dateY - fontSize / 2 - pad / 2, w: genW + pad, h: fontSize + pad };
  }

  ctx.restore();
}

function startLevel(parsed: ParsedLevel, date: Date, forceHardMode?: boolean) {
  currentParsedLevel = parsed;
  currentLevelDate = date;
  hardMode = forceHardMode ?? hardModeCheckbox.checked;
  const { tiles: loadedTiles, numCols, numRows } = parsed;
  isDraft = parsed.draft ?? false;
  draftTools.hidden = !isDraft;
  confirmDraftBtn.hidden = !isDraft;
  if (!reviewCard.hidden) closeReview();
  if (!addWordCard.hidden) closeAddWord();
  const month = date.toLocaleString('en-US', { month: 'short' });
  dateStr = `Perplexions — ${date.getFullYear()} ${month} ${date.getDate()}`;
  levelNumCols = numCols;
  levelNumRows = numRows;
  tiles = applyGravity(loadedTiles);
  levelTiles = tiles;
  // One-offs: some 2026 days wear another day's seeded color (see borrowedColorDate).
  const borrowed = borrowedColorDate(date);
  color = randomLevelColor(dateSeed(borrowed ?? date));
  history = [];
  wordHistory = [];
  const record = getLevelRecord(date);
  updateShowEmojiHash(record);
  clearedOnStr = clearedOnLabelFor(record);
  chain = [];
  hoveredTile = null;
  levelComplete = false;
  hideEndCard();
  splashes = [];
  animating = false;

  checkPrevLevel();
  checkNextLevel();
  updateCanvasLayout();
  updateEndCardFontSize();
  startDropAnimation();
}

const toastContainer = document.getElementById('toast-container')!;
function showToast(msg: string) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  toastContainer.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function showCanvasError(msg: string) {
  setCanvasSize(window.innerWidth, window.innerHeight);
  const palette = currentPalette();
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, canvasW, canvasH);
  ctx.fillStyle = palette.errorText;
  ctx.font = '1.5rem sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(msg, canvasW / 2, canvasH / 2);
}

async function init() {
  if (SPLASH_DEMO) { runSplashDemo(); return; }
  devMode = await devPasswordPromise;
  const wordsPromise = loadWords();

  // A draft URL (dev drafting tools only): rebuild that draft.
  if (draftParam !== null) {
    try {
      const params = new URLSearchParams(window.location.search);
      words = await wordsPromise;
      onNextDropSettled = () => setTimeout(maybeShowFirstVisitHowto, 750);
      await showDraftFromUrl(params);
      return;
    } catch {
      onNextDropSettled = null;
      const home = new URLSearchParams();
      if (devPasswordParam) home.set('dev-password', devPasswordParam);
      window.history.replaceState(null, '', home.size ? `/?${home}` : '/');
      showToast("Couldn't load the draft level — loaded today's level instead");
    }
  }
  const todayNoon = effectiveToday;
  let date = todayNoon;
  let parsed: ParsedLevel | null = null;
  let dateParamFailed = false;

  if (dateParam) {
    const requested = new Date(`${dateParam}T12:00:00`);
    try {
      parsed = await loadLevel(requested, devMode);
      date = requested;
    } catch {
      dateParamFailed = true;
      // Send failed date-param arrivals home to the canonical root, not the
      // /puzzle/ path the rewrite above may have put in the address bar.
      window.history.replaceState(null, '', '/');
    }
  }

  if (!parsed) {
    try {
      parsed = await loadLevel(todayNoon);
      if (dateParamFailed) showToast("Couldn't load requested level — loaded today's level instead");
    } catch {
      const searchLower = new Date('2026-07-01T12:00:00');
      const searchUpper = new Date(effectiveToday.getTime() - 86400000);

      if (searchUpper.getTime() >= searchLower.getTime()) {
        const days = Math.round((searchUpper.getTime() - searchLower.getTime()) / 86400000);
        let lo = 0, hi = days, best = -1;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const midDate = new Date(searchLower.getTime() + mid * 86400000);
          if (await levelFileExists(midDate)) { best = mid; lo = mid + 1; }
          else { hi = mid - 1; }
        }
        if (best >= 0) {
          const bestDate = new Date(searchLower.getTime() + best * 86400000);
          try {
            parsed = await loadLevel(bestDate);
            date = bestDate;
            const p = new URLSearchParams(window.location.search);
            p.set('date', formatDate(bestDate));
            window.history.replaceState(null, '', `/puzzle/?${p}`);
            showToast(dateParamFailed
              ? "Couldn't load requested level or today's level — loaded latest published level instead"
              : "Couldn't load today's level — loaded latest published level instead");
          } catch { /* fall through to error */ }
        }
      }

      if (!parsed) {
        words = await wordsPromise;
        showCanvasError("Couldn't load today's puzzle.");
        // Still tutorial-worthy: a first-timer may land here via a share link
        // to a level not yet published in their time zone.
        maybeShowFirstVisitHowto();
        return;
      }
    }
  }

  words = await wordsPromise;
  // The extra beat lets the landed board register before the card covers it.
  onNextDropSettled = () => setTimeout(maybeShowFirstVisitHowto, 750);
  startLevel(parsed, date);
}

init();

