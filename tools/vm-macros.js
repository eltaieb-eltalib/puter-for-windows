// High-level VM macros: one tool call does a whole multi-step computer task and verifies its
// own result, so a weak model needs far fewer turns (and fewer chances to go wrong).
// Both macros drive the VM only through the external control command (settings.qemu.command);
// there is no in-guest agent. Opt-in with the computer/qemu tools.

import { ToolError } from '../utils/errors.js';
import { requireApproval } from './helpers.js';
import { vmctl, qemuConfig } from '../computer/qemu-backend.js';
import { decodePng, regionDiff } from '../computer/pxdiff.js';
import { backendOf, observeRaw, screenState, cfg, guardStop, say } from './computer.js';
import { wrapUntrusted } from '../computer/untrusted.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasArabic = (s) => /[\u0600-\u06FF]/.test(String(s ?? ''));

async function observeText(ctx) {
  // ocr=false: use the accessibility tree when the backend has one, OCR fallback otherwise
  // (the QEMU backend has no tree, so it OCRs — same behaviour on the real VM).
  const raw = await observeRaw(ctx, { ocr: false });
  screenState.ingest(raw, { maxElements: cfg(ctx).maxElements });
  return screenState.render({ compact: true });
}

async function vmRunning(ctx, name) {
  const r = await vmctl(ctx.settings, ['vm', 'status', name]);
  const out = `${r.stdout}${r.stderr}`.trim();
  if (r.code !== 0) throw new ToolError(`VM status failed: ${out.slice(0, 300) || `exit ${r.code}`}`);
  return /running/i.test(out);
}

const openSpssTool = {
  name: 'vm_open_spss',
  requires: { binaries: ['puter-vm'] },
  description:
    'Open SPSS 25 in the Win7 VM (starts the VM first if it is down) and verify it is really open: the SPSS window must be visible and the processor ready. Returns ok=true only with that evidence. One call replaces: vm_manage start + screen_observe + finding the SPSS window + checking it. Use it instead of those small steps.',
  parameters: { type: 'object', properties: { name: { type: 'string', description: 'VM name (default: settings.qemu.vm).' } } },
  async execute({ name }, ctx) {
    guardStop(ctx);
    const vm = name ?? qemuConfig(ctx.settings).vm;
    if (!vm) throw new ToolError('No VM selected. Pass name or set settings.qemu.vm.');
    await requireApproval(ctx, 'computerAct', `Open SPSS 25 in VM "${vm}" (starts the VM if it is down).`);
    const t0 = Date.now();
    if (!(await vmRunning(ctx, vm))) {
      say(ctx, `[vm] starting ${vm} for SPSS`);
      const r = await vmctl(ctx.settings, ['vm', 'start', vm], { timeoutMs: 180000 });
      if (r.code !== 0) throw new ToolError(`VM start failed: ${`${r.stdout}${r.stderr}`.trim().slice(0, 400) || `exit ${r.code}`}`);
      await sleep(5000);
    }
    // The snapshot leaves SPSS open; if it is not the active window, Alt+Tab to it once.
    let text = await observeText(ctx);
    let tries = 0;
    while (!/SPSS Statistics/i.test(text) && tries < 2) {
      tries++;
      await backendOf(ctx).key('alt+tab');
      await sleep(1500);
      text = await observeText(ctx);
    }
    const ready = /SPSS Statistics/i.test(text) && /Processor is ready|Data Editor|Statistics Viewer/i.test(text);
    const evidence = text.split('\n').filter((l) => /SPSS|Processor is ready|Data Editor|Viewer/i.test(l)).slice(0, 6).join(' | ') || '(no SPSS text found on screen)';
    return {
      ok: ready,
      vm,
      verified: ready ? 'SPSS window visible, processor ready' : 'SPSS NOT verified on screen',
      evidence: wrapUntrusted(evidence, 'screen'),
      ms: Date.now() - t0,
      summary: ready ? `SPSS 25 open and ready in ${vm}` : `SPSS not verified in ${vm} — see evidence`,
    };
  },
};

const typeVerifiedTool = {
  name: 'vm_type_verified',
  requires: { binaries: ['puter-vm'] },
  description:
    'Type text into the focused field of the VM and VERIFY it appeared (re-reads the screen with OCR and checks the text is there). Returns ok=true only when the typed text is found on screen. One call replaces: screen_act type + screen_observe + comparing. NOTE on Arabic: the text is typed with positional QMP keys, so it only comes out as Arabic when the guest keyboard layout is already Arabic; switching the layout from outside does not work on Win7 (see EVAL-REPORT.md). If Arabic text comes out as Latin letters, the layout was English — say so, do not claim success.',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Text to type.' },
      expect: { type: 'string', description: 'Text to look for on screen after typing (default: same as text).' },
    },
    required: ['text'],
  },
  async execute({ text, expect }, ctx) {
    guardStop(ctx);
    if (typeof text !== 'string' || !text) throw new ToolError('vm_type_verified needs text.');
    await requireApproval(ctx, 'computerAct', `Type into the VM: ${JSON.stringify(text.slice(0, 120))}`);
    const backend = backendOf(ctx);
    const t0 = Date.now();
    await backend.type(text);
    await sleep(cfg(ctx).settleMs ?? 450);
    const seen = await observeText(ctx);
    const want = (expect ?? text).trim();
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    // OCR mangles Arabic shaping and splits words; match word-by-word instead of exact string.
    const words = norm(want).split(' ').filter(Boolean);
    const foundWords = words.filter((w) => norm(seen).includes(w));
    const found = words.length > 0 && foundWords.length / words.length >= 0.6;
    const latinLeak = hasArabic(want) && /[a-z]{3,}/i.test(norm(seen).split('\n').find((l) => /[a-z]/i.test(l)) ?? '');
    return {
      ok: found,
      typed: text,
      found_words: `${foundWords.length}/${words.length}`,
      verified: found ? 'typed text found on screen' : 'typed text NOT found on screen',
      warning: latinLeak ? 'Arabic came out as Latin letters: the guest keyboard layout is English, not Arabic. The text was typed, but in the wrong layout.' : undefined,
      evidence: wrapUntrusted(seen.split('\n').slice(0, 12).join('\n'), 'screen'),
      ms: Date.now() - t0,
      summary: found ? `typed and verified (${foundWords.length}/${words.length} words on screen)` : `typed but NOT verified on screen (${foundWords.length}/${words.length} words)`,
    };
  },
};

// ---------- boot-time Arabic layout setup ----------
// After every restore of the office-spss-ready snapshot the guest is back to
// English-only (the snapshot predates the Arabic install), so Arabic typing
// needs this setup step at every boot. It re-applies the proven manual fix
// (install Arabic (101), make it the default, remove English (US)) through the
// GUI only — keyboard-first navigation, clicks found by OCR text (robust to
// window placement), verified at every step. Idempotent: if Arabic is already
// the only layout it only verifies typing and returns. No Latin typing is
// possible in the same session afterwards (English is removed) — that is the
// standing constraint, see EVAL-REPORT.md §4.

/** Parse the OCR text of the Text Services dialog into layout state (pure, tested). */
export function layoutStateFromText(text) {
  const t = String(text ?? '').toLowerCase().replace(/\s+/g, ' ');
  // Tolerant of tesseract's habitual misspellings: "Engish" (dropped l)
  // for English, "Instaled" for Installed (handled where that heading is
  // matched). "Arabic (101)" has read cleanly in every live observe.
  const hasEnglish = /eng[l]?ish \(united states\)/.test(t);
  const hasArabic101 = /arabic \(101\)/.test(t);
  const defaultLang = /arabic \(saudi arabia\)\s*[-–—]?\s*arabic \(101\)/.test(t)
    ? 'ar' : /eng[l]?ish \(united states\)\s*[-–—]?\s*us/.test(t) ? 'en' : null;
  return { hasEnglish, hasArabic101, defaultLang };
}

// Find a word (substring, case-insensitive) in the latest observation and
// return its screen center, optionally restricted to a vertical band and to
// lines NOT matching `exclude` (e.g. the instruction sentence that repeats a
// button's label must not be clicked as if it were the button).
function findWord(text, { yMin = 0, yMax = Infinity, exclude = null } = {}) {
  const q = String(text).toLowerCase();
  for (const el of screenState.elements ?? []) {
    if (exclude && exclude.test(String(el.name ?? ''))) continue;
    for (const w of el.words ?? []) {
      if (String(w.text).toLowerCase().includes(q)) {
        const cx = Math.round(w.x + w.w / 2), cy = Math.round(w.y + w.h / 2);
        if (cy >= yMin && cy <= yMax) return { x: cx, y: cy, word: w.text };
      }
    }
  }
  return null;
}

// Find a whole OCR line containing the phrase and return its center.
function findLine(text, { yMin = 0, yMax = Infinity, exclude = null } = {}) {
  const q = String(text).toLowerCase();
  for (const el of screenState.elements ?? []) {
    if (exclude && exclude.test(String(el.name ?? ''))) continue;
    if (String(el.name ?? '').toLowerCase().includes(q)) {
      const cx = Math.round((el.x ?? 0) + (el.w ?? 0) / 2), cy = Math.round((el.y ?? 0) + (el.h ?? 0) / 2);
      if (cy >= yMin && cy <= yMax) return { x: cx, y: cy, line: el.name };
    }
  }
  return null;
}

// Same, but the line is matched by regex — for headings tesseract spells
// inconsistently ("Installed" vs "Instaled" services).
function findLineRe(re, { yMin = 0, yMax = Infinity } = {}) {
  for (const el of screenState.elements ?? []) {
    if (re.test(String(el.name ?? ''))) {
      const cx = Math.round((el.x ?? 0) + (el.w ?? 0) / 2), cy = Math.round((el.y ?? 0) + (el.h ?? 0) / 2);
      if (cy >= yMin && cy <= yMax) return { x: cx, y: cy, line: el.name };
    }
  }
  return null;
}

// Two-step click (move, settle, click): under TCG a single click action can
// split press/release across the old and new cursor positions.
async function clickAt2(backend, x, y) {
  await backend.move(x, y);
  await sleep(350);
  await backend.click(x, y);
  await sleep(400);
}

// Observe fresh, then click the first word matching `text`. Returns the center or null.
async function observeAndClickWord(ctx, backend, text, opts = {}) {
  await observeText(ctx);
  const hit = findWord(text, opts);
  if (!hit) return null;
  await clickAt2(backend, hit.x, hit.y);
  return hit;
}
async function observeAndClickLine(ctx, backend, text, opts = {}) {
  await observeText(ctx);
  const hit = findLine(text, opts);
  if (!hit) return null;
  await clickAt2(backend, hit.x, hit.y);
  return hit;
}

// Click the first word matching `text`, skipping words on lines matching
// `excludeRe` (e.g. the "How do I change the keyboard..." help link also
// contains "keyboard", but it is not the button).
async function observeAndClickWordExcluding(ctx, backend, text, excludeRe) {
  await observeText(ctx);
  const q = String(text).toLowerCase();
  for (const el of screenState.elements ?? []) {
    if (excludeRe.test(String(el.name ?? ''))) continue;
    for (const w of el.words ?? []) {
      if (String(w.text).toLowerCase().includes(q)) {
        await clickAt2(backend, Math.round(w.x + w.w / 2), Math.round(w.y + w.h / 2));
        return { x: Math.round(w.x + w.w / 2), y: Math.round(w.y + w.h / 2), word: w.text };
      }
    }
  }
  return null;
}

// Click a dialog button. OCR text first; if the label is unread (small
// buttons are often missed or split across lines), fall back to an ANCHOR:
// a reliably-read label in the same dialog plus a fixed offset — the dialog
// layout is pixel-stable, only the dialog's screen position varies.
// spec = { text?, kind?, word?, anchor?: { text, kind }, dx, dy }.
// NOTE: keyboard accelerators (Alt+C / Alt+A / Alt+R) do NOT work through
// QMP in this guest (proven live: Alt+A did nothing) — same as Alt+Shift —
// so clicks are the only path; there is no accelerator fallback.
async function clickButton(ctx, backend, spec) {
  if (spec.text) {
    const hit = spec.kind === 'line'
      ? await observeAndClickLine(ctx, backend, spec.text, { exclude: spec.exclude })
      : await observeAndClickWord(ctx, backend, spec.text, { exclude: spec.exclude });
    if (hit) return { ...hit, via: 'text' };
  }
  if (spec.word) {
    // Skips help-link lines, plus any line matching the spec's exclude.
    const exclude = spec.exclude ? new RegExp(`how do i|${spec.exclude.source}`, 'i') : /how do i/i;
    const w = await observeAndClickWordExcluding(ctx, backend, spec.word, exclude);
    if (w) return { ...w, via: 'word' };
  }
  if (spec.anchor) {
    await observeText(ctx);
    const a = spec.anchor.re
      ? findLineRe(spec.anchor.re)
      : spec.anchor.kind === 'line' ? findLine(spec.anchor.text) : findWord(spec.anchor.text);
    if (a) {
      const x = a.x + spec.dx, y = a.y + spec.dy;
      await clickAt2(backend, x, y);
      return { x, y, via: 'anchor' };
    }
  }
  return null;
}

// Click a button (see clickButton) and wait until `expectRe` is on screen.
// Clicks under TCG can split press/release (the click focuses the button but
// does not activate it), so after a click that did not take effect, press
// Space — it activates the focused button and never triggers the dialog's
// default button (Enter would). Retries the click fresh each round.
// Observe repeatedly until `re` matches or the polls run out. OCR is flaky
// on small dialog text (a pass can return garbage while a dialog is still
// painting), so a single observe must never decide a verification.
async function pollExpect(ctx, re, { tries = 3, gap = 1500 } = {}) {
  let text = '';
  for (let i = 0; i < tries; i++) {
    text = await observeText(ctx);
    if (re.test(text)) return { ok: true, text };
    if (i < tries - 1) await sleep(gap);
  }
  return { ok: false, text };
}

async function activate(ctx, backend, spec, expectRe, { tries = 3 } = {}) {
  for (let i = 0; i < tries; i++) {
    const hit = await clickButton(ctx, backend, spec);
    if (!hit) return false;
    await sleep(2500);
    if ((await pollExpect(ctx, expectRe)).ok) return true;
    await backend.key('space');
    await sleep(2500);
    if ((await pollExpect(ctx, expectRe)).ok) return true;
    say(ctx, `[setup-ar] activate "${spec.text ?? 'button'}" attempt ${i + 1} via ${hit.via} did not take effect — retrying`);
  }
  return false;
}

// Open the Add Input Language dialog by keyboard: click a row in the
// Installed services list (focuses the list), Tab once (focus -> Add...),
// Space (activates Add). Proven live in run 15. The anchor-click path it
// replaces is unreliable: the anchor line's OCR centre jitters by up to
// ~70 px when tesseract merges it with neighbouring text, missing the
// button entirely (run 15 cursor landed 13 px right of Add...).
// Deliberately NO OCR verification here: tesseract fails on this dialog
// stack so systematically (runs 18/20: dialog open, 12 consecutive
// observes read neither the label nor any list row — the passes are not
// independent trials, the static screen segments the same way every time)
// that verification is a false-negative machine. The caller verifies the
// END state (Arabic (101) installed) instead; a blind navigation into the
// wrong dialog is harmless (Space does nothing on Text Services tree
// nodes, Enter just applies the unchanged state).
async function openAddDialog(ctx, backend, log) {
  for (let i = 0; i < 3; i++) {
    const row = await observeAndClickWord(ctx, backend, 'United', { yMin: 250 })
      ?? await observeAndClickWord(ctx, backend, 'US', { yMin: 250 })
      ?? await observeAndClickWord(ctx, backend, 'Keyboard', { yMin: 250 });
    if (!row) { log('openAdd: no list row to focus — retrying'); await sleep(1500); continue; }
    await sleep(400);
    await backend.key('tab');
    await sleep(500);
    await backend.key('space');
    await sleep(2000);
    return true;
  }
  return false;
}

// Open the Text Services dialog. Primary: a FIXED-coordinate click on the
// "Change keyboards..." button at (405,137). The Region dialog is centred
// identically on every boot (the button sat at (405,137)-(405,139) in all
// runs 7-26), so a fixed click has no OCR-anchor jitter — the anchor-based
// clicks missed because the anchor line's centre jitters by up to ~70 px.
// Then Space (activates the button if the click only focused it). The
// Tab+Space path is NOT used: in run 26 it opened the Help pane instead
// (focus was on a help link, not the button). activate() stays as fallback.
async function openTextServices(ctx, backend, log) {
  await clickAt2(backend, 405, 137);
  await sleep(2000);
  if ((await pollExpect(ctx, TS_TABS_RE, { tries: 2, gap: 1200 })).ok) return true;
  await backend.key('space');
  await sleep(2000);
  if ((await pollExpect(ctx, TS_TABS_RE, { tries: 2, gap: 1200 })).ok) return true;
  log('openTextServices: fixed click + Space did not open it — falling back to the click path');
  return activate(ctx, backend,
    { text: 'Change keyboards', kind: 'line', word: 'keyboar', exclude: /click/i, anchor: { text: 'Keyboards and other input languages', kind: 'line' }, dx: 61, dy: 47 },
    TS_TABS_RE);
}

async function waitForDesktop(ctx, tries = 24) {
  for (let i = 0; i < tries; i++) {
    const text = await observeText(ctx);
    if (/SPSS|Word|Notepad|Start/i.test(text)) return text;
    await sleep(5000);
  }
  throw new ToolError('Desktop did not appear after VM start (no SPSS/Word/Notepad text on screen).');
}

// Does the screen satisfy `check` (regex or predicate)? Full-screen OCR
// first; on failure retry on the top strip upscaled (real zoom on backends
// that implement region; NOTE: the QEMU backend currently ignores
// region/upscale, so there the retry is just a second full-screen OCR —
// see EVAL-REPORT.md §6).
async function screenHas(ctx, check) {
  const ok = typeof check === 'function' ? check : (t) => check.test(t);
  const text = await observeText(ctx);
  if (ok(text)) return text;
  // Best-effort only: if the zoomed OCR itself fails, degrade to "not found"
  // (the caller retries) instead of throwing.
  try {
    const w = screenState.screen?.w ?? 800;
    const top = await observeRaw(ctx, { ocr: true, region: { x: 0, y: 0, w, h: 140 } });
    screenState.ingest(top, { maxElements: cfg(ctx).maxElements });
    const zoomed = screenState.render({ compact: true });
    return ok(zoomed) ? zoomed : null;
  } catch {
    return null;
  }
}

// Notepad is identified by its MENU bar, not its title: tesseract misses the
// low-contrast white-on-blue title "Untitled - Notepad" on the full screen
// (proven live twice — Notepad was open, OCR saw only the menu), while the
// menu line reads reliably. SPSS is excluded by its "Data Transform" menu.
const NOTEPAD_MENU = (t) => /File\s+Edit\s+(Format\s+)?View\s+Help/.test(t) && !/Data Transform/.test(t);

async function openRunAndType(ctx, backend, text, expect) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await backend.key('win+r');
    await sleep(900);
    await backend.type(text);
    await sleep(300);
    await backend.key('enter');
    await sleep(3000);
    const seen = await screenHas(ctx, expect);
    if (seen) return seen;
    await sleep(1000);
  }
  throw new ToolError(`Could not open "${text}".`);
}

// ---------- non-OCR dialog-close verification (pixel diff) ----------
// OCR alone lies about dialog closes: runs 23/27 declared Text Services
// closed while it was still open, and the macro then walked into the
// Notepad step with the dialog on top. So a close is confirmed by PIXELS:
// the dialog's region is compared before/after the close action, and the
// dialog's body text must ALSO be absent from OCR. Either signal alone can
// lie (a repaint changes pixels while the dialog stays; one OCR pass can
// miss the dialog's text), so both must agree. Regions are fixed because
// both dialogs are centred identically on every boot (800x600 screen).
// Text Services client area — Region's client area shows through once it closes.
const TEXT_SERVICES_REGION = { x: 180, y: 150, w: 280, h: 330 };
// Region and Language client area — Notepad/desktop shows through once it closes.
const REGION_DIALOG_REGION = { x: 120, y: 90, w: 300, h: 300 };
// A real close changes far more than this (dialog content vs what is behind
// it); a moved mouse cursor is ~1% of the region, repaint noise ~0%.
const CLOSE_PIXEL_FRACTION = 0.05;

// Presence signals for the two dialogs: their TAB STRIPS, not their titles
// or body headings. The "Installed services" heading is systematically
// misread by tesseract at some dialog positions (run 29: the heading never
// appears in OCR while the dialog is open), and titles are low-contrast —
// but the tab strips read reliably ("General | Language Bar | Advanced Key
// Settings" / "Formats | Location | Keyboards and Languages |
// Administrative"). A tab strip is visible iff its dialog is the top one.
const TS_TABS_RE = /language bar/i;
const REGION_TABS_RE = /keyboards and languages/i;

/** Current screen decoded to pixels, or null when the backend has no screenshot. */
async function shotImage(ctx) {
  const backend = backendOf(ctx);
  if (typeof backend.screenshot !== 'function') return null;
  try {
    const shot = await backend.screenshot();
    return decodePng(shot.png);
  } catch {
    return null;
  }
}

// Non-OCR close gate. `firstBefore` is a shot taken while the dialog was
// definitely open (loop entry); `before` is this attempt's pre-action shot.
// Returns { closed, changed, changedFromFirst, ocrGone, pixels, text }.
// The decision uses ONLY the immediate change (before -> after) plus OCR:
// a real close always changes the immediate pixels (the dialog vanishes
// between the two shots). The vs-first term MUST NOT decide: run 32 proved
// it lies — Text Services reopening mid-loop left `changedFromFirst` at
// 21.8% forever, and one flaky OCR pass missing the tabs then declared
// Region closed while it was still open. `changedFromFirst` is kept in the
// log as a diagnostic only.
async function checkClosedPixels(ctx, firstBefore, before, re, region) {
  const after = await shotImage(ctx);
  const text = await observeText(ctx);
  const ocrGone = !re.test(text);
  if (!after || !before || !firstBefore) {
    return { closed: false, changed: 0, changedFromFirst: 0, ocrGone, pixels: false, text };
  }
  const changed = regionDiff(before, after, region).fraction;
  const changedFromFirst = regionDiff(firstBefore, after, region).fraction;
  const closed = ocrGone && changed >= CLOSE_PIXEL_FRACTION;
  return { closed, changed, changedFromFirst, ocrGone, pixels: true, text };
}

/** The boot-time setup itself, reusable from vm_manage. Returns a step log; ok=true only when Arabic typing is verified. */
export async function setupArabicLayout(ctx, vm) {
  const backend = backendOf(ctx);
  const steps = [];
  const log = (s) => { steps.push(s); say(ctx, `[setup-ar] ${s}`); };
  const t0 = Date.now();
  const skipped = { add: false, remove: false, defaultChange: false };

  if (!(await vmRunning(ctx, vm))) {
    log('VM down — starting from snapshot');
    const r = await vmctl(ctx.settings, ['vm', 'start', vm], { timeoutMs: 180000 });
    if (r.code !== 0) throw new ToolError(`VM start failed: ${`${r.stdout}${r.stderr}`.trim().slice(0, 400) || `exit ${r.code}`}`);
    await sleep(5000);
  }
  await waitForDesktop(ctx);
  log('desktop ready');

  // Open Notepad FIRST, while the layout is still English (typing "notepad"
  // in Run after the removal would come out as Arabic and fail).
  await openRunAndType(ctx, backend, 'notepad', NOTEPAD_MENU);
  log('Notepad open');

  // Record Notepad's title-bar point while it is on top: the menu line is
  // just below the title bar (evidence: menu centre y≈137, title centre
  // y≈113 on the 800x600 screen). Used at the end to bring Notepad forward
  // by clicking its title bar — Alt+Tab does NOT reach the guest via QMP
  // (proven live: Alt+Tab, Alt+Shift, Alt+A/C/D/R all do nothing), so it
  // must never be used here. Fallback is the fixed cascade position from
  // the evidence shots (Notepad opens there on every fresh boot).
  let notepadTitle = { x: 315, y: 113 };
  {
    // Same pattern as NOTEPAD_MENU: the menu reads "File Edit Format View
    // Help" — "Format" must be optional here too (a strict "File Edit View
    // Help" never matches the real menu line).
    const menu = findLineRe(/File\s+Edit\s+(Format\s+)?View\s+Help/);
    if (menu) notepadTitle = { x: menu.x, y: menu.y - 24 };
    log(`Notepad title bar at (${notepadTitle.x},${notepadTitle.y})${menu ? ' (from menu line)' : ' (fixed fallback)'}`);
  }

  // Region and Language.
  // Expect the TAB STRIP, not the title: tesseract drops the title word
  // 'Region' on some runs (run 31: title read as '[?] and Languages' while
  // the dialog was open, so the title expect threw after two attempts).
  await openRunAndType(ctx, backend, 'intl.cpl', REGION_TABS_RE);
  log('Region and Language open');
  await backend.key('ctrl+tab');
  await sleep(700);
  await backend.key('ctrl+tab');
  await sleep(700);
  // The button label is split across OCR lines ("Change" / "keyboar"), so the
  // tab check is lenient: both words present anywhere on screen, polled —
  // a single OCR pass on this dialog can return garbage (run 13).
  const KB_TAB_RE = /change[\s\S]*keyboar|keyboar[\s\S]*change/i;
  let text = (await pollExpect(ctx, KB_TAB_RE, { tries: 3, gap: 1500 })).text;
  if (!KB_TAB_RE.test(text)) {
    // Fallback: click the tab itself (tab strip, y < 70) — not the first
    // "Keyboards" word anywhere (the heading text does nothing when clicked).
    await observeText(ctx);
    const hit = findWord('Keyboards', { yMax: 70 }) ?? findWord('Keyboards');
    if (!hit) throw new ToolError('Keyboards and Languages tab not reached (no "Change keyboards" on screen).');
    await clickAt2(backend, hit.x, hit.y);
    await sleep(700);
    text = (await pollExpect(ctx, KB_TAB_RE, { tries: 3, gap: 1500 })).text;
    if (!KB_TAB_RE.test(text)) throw new ToolError('Keyboards and Languages tab not reached after clicking the tab.');
  }
  log('Keyboards and Languages tab');

  // Text Services and Input Languages. NOTE: dialog identity is checked by
  // BODY text ("Installed services"), never by the title bar — tesseract
  // misses low-contrast white-on-blue titles (proven live: the dialog was
  // open while /text services/i never matched).
  const opened = await openTextServices(ctx, backend, log);
  if (!opened) throw new ToolError('Text Services dialog did not open.');
  // The dialog remembers its last tab within the intl.cpl process: if it
  // opened on Language Bar / Advanced Key Settings, cycle back to General
  // (Ctrl+Tab wraps) until the Installed services list is visible.
  {
    let onGeneral = (await pollExpect(ctx, TS_TABS_RE)).ok;
    for (let i = 0; i < 3 && !onGeneral; i++) {
      await backend.key('ctrl+tab');
      await sleep(1200);
      onGeneral = (await pollExpect(ctx, TS_TABS_RE)).ok;
    }
    if (!onGeneral) throw new ToolError('Text Services dialog is not on the General tab.');
  }
  text = await observeText(ctx);
  let st = layoutStateFromText(text);
  log('Text Services open');
  log(`installed: english=${st.hasEnglish} arabic101=${st.hasArabic101} default=${st.defaultLang ?? '?'}`);

  // Add Arabic (101) if it is missing.
  if (!st.hasArabic101) {
    const addOpened = await openAddDialog(ctx, backend, log);
    if (!addOpened) throw new ToolError('Add Input Language dialog did not open.');
    let added = false;
    for (let attempt = 0; attempt < 2 && !added; attempt++) {
      if (attempt > 0) {
        // A retry starts from Text Services (the previous attempt's OK
        // closed the Add dialog): re-open it before navigating the list.
        // First re-read the state over 3 observes — the previous "not
        // installed" verdict may itself have been an OCR misread, and
        // re-running the Add navigation would toggle the Arabic (101)
        // checkbox back OFF.
        let re = false;
        for (let i = 0; i < 3 && !re; i++) {
          text = await observeText(ctx);
          st = layoutStateFromText(text);
          re = st.hasArabic101;
          if (!re) await sleep(1200);
        }
        if (re) { added = true; log('Add retry: Arabic (101) is installed after all — skipping'); break; }
        // If Text Services itself closed early (Enter fired its OK), re-open it.
        if (!TS_TABS_RE.test(text)) {
          const reopened = await activate(ctx, backend,
            { text: 'Change keyboards', kind: 'line', word: 'keyboar', exclude: /click/i, anchor: { text: 'Keyboards and other input languages', kind: 'line' }, dx: 61, dy: 47 },
            TS_TABS_RE);
          if (!reopened) throw new ToolError('Text Services dialog did not re-open on retry.');
        }
        const reopened2 = await openAddDialog(ctx, backend, log);
        if (!reopened2) throw new ToolError('Add Input Language dialog did not re-open on retry.');
      }
      // Fresh observe per attempt. OCR on the tree view is flaky (a pass can
      // return garbage while the dialog is still painting), so retry the
      // observe before concluding the list is empty.
      let row = null, first = null;
      for (let i = 0; i < 3 && !row && !first; i++) {
        await observeText(ctx);
        row = findWord('Saudi');
        first = row ? null : findWord('Afrikaans');
        if (!row && !first) { log(`Add list unread on observe ${i + 1} — retrying`); await sleep(1500); }
      }
      // The Saudi Arabia row is visible in the list: click it directly
      // (fallback: 15x Down from Afrikaans, the first row).
      if (row) {
        await clickAt2(backend, row.x, row.y);
      } else if (first) {
        await clickAt2(backend, first.x, first.y);
        for (let i = 0; i < 15; i++) { await backend.key('down'); await sleep(120); }
      } else {
        // Tesseract cannot read this tree's rows at all (systematic: the
        // rows are legible in screenshots but never OCR'd). The dialog
        // opens with Afrikaans selected, so Home + 15x Down reaches
        // Arabic (Saudi Arabia) with no OCR at all.
        log('Add list unread by OCR — using keyboard navigation (Home + 15x Down)');
        await backend.key('home');
        await sleep(400);
        for (let i = 0; i < 15; i++) { await backend.key('down'); await sleep(120); }
      }
      await sleep(400);
      await backend.key('right'); // expand Arabic (Saudi Arabia) -> Keyboard
      await sleep(400);
      await backend.key('down'); // Keyboard node
      await sleep(400);
      await backend.key('right'); // expand Keyboard -> Arabic (101)
      await sleep(400);
      await backend.key('down'); // Arabic (101)
      await sleep(400);
      await backend.key('space'); // check its checkbox
      await sleep(500);
      // Close with Enter: it fires the dialog's default button (OK). Do NOT
      // use activate() here — its Space fallback would toggle the Arabic
      // (101) checkbox back off (proven in run 11). Fall back to the
      // anchor click (offset re-measured from runs 8–11 screenshots) only
      // if Enter leaves the dialog open.
      let closed = false;
      await backend.key('enter');
      await sleep(1500);
      closed = (await pollExpect(ctx, TS_TABS_RE)).ok;
      if (!closed) {
        // Only fall back to the anchor click while Text Services is still
        // the top dialog: if Enter already closed everything down to the
        // Region dialog, the fallback would click Region's OK and close it.
        const top = await observeText(ctx);
        if (TS_TABS_RE.test(top) || /select the language to add|afrikaans|arabic/i.test(top)) {
          closed = await activate(ctx, backend,
            { text: 'OK', kind: 'word', anchor: { text: 'Select the language to add', kind: 'line' }, dx: 188, dy: 4 },
            TS_TABS_RE, { tries: 1 });
        } else {
          // Everything closed — the post-check below decides via the state.
          closed = true;
        }
      }
      if (!closed) throw new ToolError('Could not click OK in Add Input Language.');
      text = await observeText(ctx);
      st = layoutStateFromText(text);
      added = st.hasArabic101;
      if (!added) log(`Add attempt ${attempt + 1} did not install Arabic (101) — retrying`);
    }
    if (!added) throw new ToolError('Arabic (101) could not be added (see evidence).');
    log('Arabic (101) installed');
  } else {
    skipped.add = true;
    log('Arabic (101) already installed — skipping Add');
  }

  // Make Arabic the default BEFORE removing English.
  if (st.defaultLang !== 'ar') {
    let done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      // Click the Default dropdown (anchor-relative: the dropdown text itself
      // is mangled by OCR), then Home and Enter. Home, not Up/Down: the list
      // is alphabetical (Arabic first), so Home lands on Arabic from any
      // selection and cannot wrap (run 12: Down from English stays put).
      // The list-open check is a BRANCH, not a gate: OCR almost never reads
      // the open list's rows (runs 16/19), so gating on it blocks the keys
      // that would work. The result check below is the real verification.
      const alreadyOpen = (await pollExpect(ctx, /arabic \(saudi arabia\) - arabic/i, { tries: 2, gap: 1000 })).ok;
      if (!alreadyOpen) {
        const dd = await clickButton(ctx, backend,
          { anchor: { re: /instal+ed services/i }, dx: 144, dy: -36 });
        if (!dd) { log('default dropdown not found — retrying'); continue; }
        await sleep(1200);
      }
      // Home, not Up: the list is alphabetical (Arabic first), so Home goes
      // to Arabic from any selection — and unlike Up it cannot wrap: if the
      // default is ALREADY Arabic (but OCR misread it as unknown), Up from
      // the first item could wrap to English and break a good state. Generous
      // gaps: under TCG a 500 ms gap lets Enter arrive before the key is
      // processed, re-selecting English (run 16).
      await backend.key('home');
      await sleep(1200);
      await backend.key('enter');
      await sleep(1500);
      // Re-read until the default parses as Arabic (OCR is flaky here).
      for (let i = 0; i < 3 && !done; i++) {
        text = await observeText(ctx);
        st = layoutStateFromText(text);
        done = st.defaultLang === 'ar';
        if (!done) await sleep(1200);
      }
      if (!done && !TS_TABS_RE.test(text)) {
        // Enter may have fired OK (closed Text Services) if the list was
        // closed when Up was pressed — the change itself applied. Re-open
        // Text Services and re-read the state instead of failing.
        log('Text Services closed early — re-opening to re-check the default');
        const reopened = await activate(ctx, backend,
          { text: 'Change keyboards', kind: 'line', word: 'keyboar', exclude: /click/i, anchor: { text: 'Keyboards and other input languages', kind: 'line' }, dx: 61, dy: 47 },
          TS_TABS_RE);
        if (reopened) {
          text = await observeText(ctx);
          st = layoutStateFromText(text);
          done = st.defaultLang === 'ar';
        }
      }
      if (!done) log(`default-change attempt ${attempt + 1} did not stick — retrying`);
    }
    // Do NOT throw here: the dropdown text is the OCR-fragilest read in the
    // whole flow (run 21: the default WAS Arabic, the dropdown read as "2"),
    // while the Up+Enter action itself works every time it is exercised.
    // Proceed — the Remove step arbitrates: it can only remove English once
    // Arabic is the default, and the final Notepad typing test is the
    // ground-truth verification of the end state.
    if (!done) log('default parse inconclusive — proceeding; Remove + typing test will arbitrate');
    else log('default input language is now Arabic');
  } else {
    skipped.defaultChange = true;
    log('default already Arabic — skipping');
  }

  // Two consecutive "English gone" reads: one OCR pass can miss the English
  // row entirely, so a single absence proves nothing (run 22 false positive).
  // Also require the Text Services dialog itself to be showing: when the Add
  // dialog is on top, English is "absent" from the visible text even though
  // it is still installed (run 23: the Add dialog was open, not Text Services).
  const checkRemoved = async () => {
    let gone = 0;
    for (let i = 0; i < 3 && gone < 2; i++) {
      text = await observeText(ctx);
      st = layoutStateFromText(text);
      const onDialog = TS_TABS_RE.test(text);
      gone = onDialog && !st.hasEnglish ? gone + 1 : 0;
      if (gone < 2) await sleep(1200);
    }
    return gone >= 2;
  };

  // Two consecutive observes WITHOUT the pattern: the same "absence proves
  // nothing" rule, for dialog-close checks (run 23: both closes "succeeded"
  // on a single misread pass while the dialogs were still open).
  const checkGone = async (re) => {
    let gone = 0;
    for (let i = 0; i < 3 && gone < 2; i++) {
      text = await observeText(ctx);
      gone = re.test(text) ? 0 : gone + 1;
      if (gone < 2) await sleep(1200);
    }
    return gone >= 2;
  };

  // Run 28: the Text Services dialog had closed early (before Remove) and
  // checkRemoved() cannot tell "dialog closed" from "English installed" —
  // the Remove row lookup then threw on a Region screen. Re-open the dialog
  // here if its body text is absent, before touching the list.
  text = await observeText(ctx);
  if (!TS_TABS_RE.test(text)) {
    log('Text Services closed early — re-opening before Remove');
    const reopened = await activate(ctx, backend,
      { text: 'Change keyboards', kind: 'line', word: 'keyboar', exclude: /click/i, anchor: { text: 'Keyboards and other input languages', kind: 'line' }, dx: 61, dy: 47 },
      TS_TABS_RE);
    if (!reopened) throw new ToolError('Text Services dialog closed early and did not re-open before Remove.');
    text = await observeText(ctx);
    st = layoutStateFromText(text);
  }

  // Remove English (US). Gate on the strict check, not the single stale
  // parse: one misread "English gone" would skip the removal entirely.
  const englishGone = await checkRemoved();
  if (!englishGone) {
    let removed = false;
    for (let attempt = 0; attempt < 2 && !removed; attempt++) {
      // Select the English node: its row reads "(United States)" / "US" even
      // when OCR drops the "English" word. Restrict to the list (y > 250):
      // the Default dropdown sits at y~200 and also contains "(United
      // States)-US" while English is the default — clicking it would open
      // the dropdown instead of selecting the node.
      const row = await observeAndClickWord(ctx, backend, 'United', { yMin: 250 })
        ?? await observeAndClickWord(ctx, backend, 'US', { yMin: 250 });
      if (!row) {
        // The row is missing: either the dialog closed early again (re-open
        // and retry) or OCR cannot read the row at all (fail with evidence).
        text = await observeText(ctx);
        if (!TS_TABS_RE.test(text)) {
          log('Text Services gone mid-Remove — re-opening and retrying');
          const reopened = await activate(ctx, backend,
            { text: 'Change keyboards', kind: 'line', word: 'keyboar', exclude: /click/i, anchor: { text: 'Keyboards and other input languages', kind: 'line' }, dx: 61, dy: 47 },
            TS_TABS_RE);
          if (!reopened) throw new ToolError('Text Services dialog closed mid-Remove and did not re-open.');
          continue;
        }
        throw new ToolError('Could not select English (United States) in Installed services.');
      }
      await sleep(400);
      // Keyboard path (same idea as openAddDialog): the list has focus, so
      // Tab -> Add, Tab -> Remove, Space activates Remove. No OCR click on
      // the button itself, so the anchor jitter cannot miss it.
      await backend.key('tab');
      await sleep(300);
      await backend.key('tab');
      await sleep(300);
      await backend.key('space');
      await sleep(1500);
      // Verify with TWO consecutive "English gone" reads: one OCR pass can
      // miss the English row entirely (run 22: Remove never fired, but a
      // single misread declared it removed). Absence in one pass proves
      // nothing; two in a row is the bar.
      removed = await checkRemoved();
      if (!removed) {
        // The Tab+Space may have only focused Remove: Space activates it.
        await backend.key('space');
        await sleep(1500);
        removed = await checkRemoved();
      }
      if (!removed) log(`remove attempt ${attempt + 1} left English installed — retrying`);
    }
    if (!removed) throw new ToolError('English (US) could not be removed.');
    log('English (US) removed — Arabic is the only layout');
  } else {
    skipped.remove = true;
    log('English already gone — skipping Remove');
  }

  // Close both dialogs with Enter (fires each dialog's default button, OK).
  // Enter is safe only with a NON-button focus: the list does not consume
  // it, so click a list row first. It must NOT be pressed with focus on
  // Remove (it would remove the selected node again) or on "Change
  // keyboards..." (it would re-open Text Services) — hence the focus moves
  // below. The anchor click stays as the fallback.
  // Close verification is the PIXEL gate (checkClosedPixels), not OCR alone:
  // runs 23/27 proved OCR can declare a dialog closed while it is open.
  const firstBeforeTS = await shotImage(ctx);
  let tsClosed = false;
  for (let i = 0; i < 3 && !tsClosed; i++) {
    const before = await shotImage(ctx);
    // Close by firing the dialog's default button (OK). NEVER click a list
    // row + Enter here: the tree consumes Enter (toggles expand/collapse),
    // so the dialog stays open while the pixels change and the OCR check
    // can misread — that exact combination false-positived the close in
    // run 29. Instead focus the tab strip (tabs never consume Enter) and
    // press Enter, which the dialog manager routes to the default button.
    // The tab word is searched as the prefix 'Gener': tesseract reads the
    // tab as 'Gener!' at this dialog position (run 30), so 'General' never
    // matches, and the OK/Cancel/Apply button labels are unreadable by
    // tesseract here at all (Arabic gibberish) — no word-click on OK can
    // work on this dialog. No anchor/fixed-coordinate OK click either: a
    // miss could hit Cancel and discard the layout changes.
    await observeText(ctx);
    const tab = findWord('Gener', { yMax: 200 });
    if (tab) {
      await clickAt2(backend, tab.x, tab.y);
      await sleep(400);
      await backend.key('enter');
    } else {
      log('Text Services close: General tab not found — retrying');
    }
    await sleep(1800);
    if (before && firstBeforeTS) {
      const chk = await checkClosedPixels(ctx, firstBeforeTS, before, TS_TABS_RE, TEXT_SERVICES_REGION);
      text = chk.text;
      tsClosed = chk.closed;
      log(`Text Services close check ${i + 1}: pixels ${(chk.changed * 100).toFixed(1)}% (vs first ${(chk.changedFromFirst * 100).toFixed(1)}%), ocrGone=${chk.ocrGone}`);
    } else {
      tsClosed = await checkGone(TS_TABS_RE);
    }
    if (!tsClosed) log(`Text Services OK attempt ${i + 1} did not close it — retrying`);
  }
  if (!tsClosed) throw new ToolError('Text Services dialog would not close.');
  text = await observeText(ctx);
  if (REGION_TABS_RE.test(text)) {
    const firstBeforeRegion = await shotImage(ctx);
    let regionClosed = false;
    for (let i = 0; i < 3 && !regionClosed; i++) {
      const before = await shotImage(ctx);
      text = await observeText(ctx);
      // If Text Services reopened on a previous attempt, close it first:
      // focus returns to "Change keyboards..." afterwards, which is where
      // the Tab-walk below starts from.
      if (TS_TABS_RE.test(text)) {
        log('Region close: Text Services reopened — closing it first');
        const tsTab = findWord('Gener', { yMax: 200 });
        if (tsTab) {
          await clickAt2(backend, tsTab.x, tsTab.y);
          await sleep(400);
          await backend.key('enter');
          await sleep(1800);
        } else {
          log('Region close: General tab not found while re-closing Text Services');
        }
        text = await observeText(ctx);
      }
      // Close by Tab-walking to OK. Tab order on the Keyboards page is
      // button -> link -> link -> OK -> Cancel -> Apply (proven live in
      // run 32's post-mortem: 8 Tabs from the button land on the second
      // link; 1 Tab from there lands on OK, and Enter on it closed
      // Region). Focus starts on "Change keyboards..." (it returns there
      // when Text Services closes), so 3 Tabs reach OK. No mouse click:
      // the tab strip is only ~15 px tall and a click landing low misses
      // it, leaving the button focused so Enter re-opens Text Services —
      // that is exactly what run 32's attempt 1 did (pixels +21.8%, tabs
      // still read, then a false close). The OK button word itself is
      // unreadable by tesseract on these dialogs, so no OK word-click.
      for (let t = 0; t < 3; t++) { await backend.key('tab'); await sleep(300); }
      await backend.key('enter');
      await sleep(1200);
      if (before && firstBeforeRegion) {
        const chk = await checkClosedPixels(ctx, firstBeforeRegion, before, REGION_TABS_RE, REGION_DIALOG_REGION);
        text = chk.text;
        regionClosed = chk.closed;
        log(`Region close check ${i + 1}: pixels ${(chk.changed * 100).toFixed(1)}% (vs first ${(chk.changedFromFirst * 100).toFixed(1)}%), ocrGone=${chk.ocrGone}`);
      } else {
        regionClosed = await checkGone(REGION_TABS_RE);
      }
      if (!regionClosed) log(`Region OK attempt ${i + 1} did not close it — retrying`);
    }
    if (!regionClosed) throw new ToolError('Region and Language dialog would not close.');
  } else {
    log('Region dialog already closed — skipping');
  }
  log('dialogs closed');

  // The guest layout is Arabic now; tell the control command so later
  // Arabic typing skips the (useless) Alt+Shift toggle.
  await vmctl(ctx.settings, ['vm', 'layout', 'ar']);

  // Verify by typing Arabic in Notepad (identified by its menu bar, not its
  // title — see NOTEPAD_MENU). If Notepad is behind another window, bring
  // it forward by clicking its title bar. Alt+Tab is NEVER used here: Alt
  // keys do not reach the guest via QMP at all. The menu line is re-found
  // fresh (window layout may have shifted since open time); the recorded
  // point is the fallback. Last resort is Win+R notepad (a fresh, focused
  // Notepad — the taskbar shows icons only, no "Notepad" text to click).
  text = await screenHas(ctx, NOTEPAD_MENU);
  if (!text) {
    const menu = findLineRe(/File\s+Edit\s+(Format\s+)?View\s+Help/);
    const pt = menu ? { x: menu.x, y: menu.y - 24 } : notepadTitle;
    log(`Notepad not on top — clicking its title bar (${pt.x},${pt.y})${menu ? ' (fresh menu line)' : ' (recorded)'}`);
    await clickAt2(backend, pt.x, pt.y);
    await sleep(1000);
    text = await screenHas(ctx, NOTEPAD_MENU);
  }
  if (!text) {
    log('Notepad still not on top — re-opening it via Win+R');
    await openRunAndType(ctx, backend, 'notepad', NOTEPAD_MENU);
    text = await screenHas(ctx, NOTEPAD_MENU);
  }
  if (!text) throw new ToolError('Notepad is not the active window after setup (title-bar + re-open).');
  await backend.type('مرحبا بالعالم');
  await sleep(500);
  await backend.key('enter');
  await sleep(300);
  await backend.type('123');
  await sleep(500);
  const seen = await observeText(ctx);
  if (/Data Transform/.test(seen)) throw new ToolError('Verification typed into SPSS, not Notepad — aborting (menu shows Data Transform).');
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const words = ['مرحبا', 'بالعالم', '123'];
  const foundWords = words.filter((w) => norm(seen).includes(w));
  const found = foundWords.length / words.length >= 0.6;
  const latinLeak = /[a-z]{3,}/i.test(norm(seen).split('\n').find((l) => /[a-z]/i.test(l)) ?? '');
  if (!found) throw new ToolError(`Arabic verification failed in Notepad (${foundWords.length}/3 words on screen).`);
  log(`verified: Arabic typed in Notepad (${foundWords.length}/3 words)`);
  return {
    ok: true,
    vm,
    steps,
    skipped,
    verified: 'Arabic typed and found in Notepad',
    warning: latinLeak ? 'Latin letters also on screen — check the layout really is Arabic-only.' : undefined,
    evidence: wrapUntrusted(seen.split('\n').slice(0, 8).join('\n'), 'screen'),
    ms: Date.now() - t0,
    summary: 'Arabic-only layout set up and verified in Notepad',
  };
}

const setupArabicTool = {
  name: 'vm_setup_arabic',
  requires: { binaries: ['puter-vm'] },
  description:
    'Set up the Arabic-only keyboard layout in the Win7 VM (boot-time setup). After every boot from the office-spss-ready snapshot the guest is back to English-only (the snapshot predates the Arabic install), so run this first after booting: it opens Region and Language, installs Arabic (101) if missing, makes it the default, removes English (US), then VERIFIES by typing Arabic in Notepad. Starts the VM if it is down. Returns ok=true only when Arabic typing is verified on screen. CONSTRAINT: no Latin typing in the same session afterwards (the English layout is removed). One call replaces the whole manual intl.cpl sequence.',
  parameters: { type: 'object', properties: { name: { type: 'string', description: 'VM name (default: settings.qemu.vm).' } } },
  async execute({ name }, ctx) {
    guardStop(ctx);
    const vm = name ?? qemuConfig(ctx.settings).vm;
    if (!vm) throw new ToolError('No VM selected. Pass name or set settings.qemu.vm.');
    await requireApproval(ctx, 'computerAct', `Set up Arabic-only keyboard layout in VM "${vm}" (Region and Language: install Arabic (101), make it default, remove English (US); verifies Arabic typing in Notepad).`);
    const t0 = Date.now();
    const r = await setupArabicLayout(ctx, vm);
    return { ...r, ms: Date.now() - t0 };
  },
};

export const vmMacroTools = [openSpssTool, typeVerifiedTool, setupArabicTool];
