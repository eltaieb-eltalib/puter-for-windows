import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { requireApproval } from './helpers.js';
import { detectBackend, ocrObserve } from '../computer/backend.js';
import { ScreenState, diffObservations, elementAt, renderElement, riskReason } from '../computer/observe.js';
import { createQemuBackend } from '../computer/qemu-backend.js';
import { wrapUntrusted } from '../computer/untrusted.js';
import { isStopRequested, clearStop, stopFile } from '../computer/stop.js';
import { setPendingScreenshot } from '../core/screen-image.js';

// Computer use for models WITHOUT vision: the screen is described as text (accessibility tree, OCR fallback)
// with pixel-exact bounds, and every action is followed by a text diff of what changed.
// Opt-in: registered only when settings.computer.enabled is true (or PUTER_COMPUTER_USE=1).

export const screenState = new ScreenState();
let actions = 0;
export const computerStats = () => ({ actions, observation: screenState.observation });
export function resetComputer() {
  screenState.reset();
  actions = 0;
}

export const cfg = (ctx) => ({ maxElements: 150, settleMs: 450, maxActions: 300, ocrLang: 'eng', ...(ctx.settings?.computer ?? {}) });
let qemuCache = null;
export const backendOf = (ctx) => {
  if (ctx.computerBackend) return ctx.computerBackend;
  const q = ctx.settings?.qemu;
  if (q?.enabled === true || process.env.PUTER_QEMU === '1') {
    const key = JSON.stringify(q ?? {});
    if (qemuCache?.key !== key) qemuCache = { key, backend: createQemuBackend(ctx.settings) };
    return qemuCache.backend;
  }
  return detectBackend();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const say = (ctx, msg) => (ctx.computerLog ?? ((m) => process.stderr.write(`${m}\n`)))(msg);

export function guardStop(ctx) {
  if (ctx.signal?.aborted) throw new ToolError('Cancelled by the user.');
  if (isStopRequested()) throw new ToolError(`Computer use was STOPPED by the user (/computer stop or the file ${stopFile()}). Do not continue; tell the user and wait for new instructions.`);
}

export async function observeRaw(ctx, { ocr = false, region = null } = {}) {
  const backend = backendOf(ctx);
  const c = cfg(ctx);
  if (!ocr && typeof backend.observe === 'function') {
    const raw = c.windowsEngine === 'pywinauto' && backend.observePywinauto ? await backend.observePywinauto({ maxScan: 600 }) : await backend.observe({ maxScan: 600 });
    const hasUseful = (raw.elements ?? []).length > 0;
    if (hasUseful || c.ocr === false) return raw;
    // Accessibility tree empty (games, remote desktops, some Electron apps): fall back to OCR.
    const o = await ocrObserve(backend, { lang: c.ocrLang, engine: c.ocrEngine });
    return { ...o, windows: raw.windows ?? [], screen: raw.screen?.w ? raw.screen : o.screen };
  }
  const o = await ocrObserve(backend, { lang: c.ocrLang, region, engine: c.ocrEngine });
  let windows = [];
  try { windows = (await backend.observe?.({ maxScan: 1 }))?.windows ?? []; } catch { /* windows are optional */ }
  return { ...o, windows };
}

export async function approveObserve(ctx, what) {
  await requireApproval(ctx, 'computerObserve', `Computer use: the agent wants to READ THE SCREEN (${what}).\n    Screen text may include private information; it is sent to the model.`);
}

const observeTool = {
  name: 'screen_observe',
  description:
    'Describe the whole screen as TEXT (no image needed): active window, window list, and every visible UI element with an id, role, label, pixel-exact bounds and center, from the accessibility tree (falls back to OCR text lines). Call it before screen_act and whenever unsure what is on screen. ids stay stable while the element stays on screen.',
  parameters: {
    type: 'object',
    properties: {
      ocr: { type: 'boolean', description: 'Force OCR text lines instead of the accessibility tree (for apps that expose no elements).' },
      compact: { type: 'boolean', description: 'Short one-line-per-element form (id, role, label, center only; no bounds/size). Default true for weak models, false otherwise.' },
    },
  },
  async execute({ ocr = false, compact }, ctx) {
    guardStop(ctx);
    await approveObserve(ctx, ocr ? 'OCR' : 'accessibility tree');
    const raw = await observeRaw(ctx, { ocr });
    screenState.ingest(raw, { maxElements: cfg(ctx).maxElements });
    const isCompact = compact ?? cfg(ctx).compactObserve ?? ctx.settings?.assist?.weakModel === true;
    return { description: wrapUntrusted(screenState.render({ compact: isCompact }), 'screen'), observation: screenState.observation, element_count: screenState.elements.length, summary: `observed screen (#${screenState.observation}, ${screenState.elements.length} elements, ${raw.source})` };
  },
};

const findTool = {
  name: 'screen_find',
  description: 'Search the latest observation (or a fresh one) for elements whose label/value contains the text (case-insensitive). Returns matching ids with exact bounds. Cheaper than reading the whole screen again.',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string', description: 'Text to look for.' }, refresh: { type: 'boolean', description: 'Observe again first (default false).' } },
    required: ['text'],
  },
  async execute({ text, refresh = false }, ctx) {
    guardStop(ctx);
    if (refresh || !screenState.has) {
      await approveObserve(ctx, 'accessibility tree');
      screenState.ingest(await observeRaw(ctx), { maxElements: cfg(ctx).maxElements });
    }
    const q = text.toLowerCase();
    const hits = screenState.elements.filter((e) => `${e.name} ${e.value ?? ''}`.toLowerCase().includes(q));
    const matches = hits.map((e) => renderElement(e));
    // OCR lines: also point at the exact WORD (a line like "(Save) (Delete)" holds several click targets).
    const words = [];
    for (const e of screenState.elements) {
      for (const w of e.words ?? []) if (w.text.toLowerCase().includes(q)) words.push(`word "${w.text}" in line [${e.id}] bounds=(${w.x},${w.y})-(${w.x + w.w},${w.y + w.h}) center=(${Math.round(w.x + w.w / 2)},${Math.round(w.y + w.h / 2)}) (click it with x,y)`);
    }
    return { matches: [wrapUntrusted([...matches, ...words].join('\n'), 'screen')], count: matches.length + words.length, observation: screenState.observation, summary: `${matches.length + words.length} match(es) for "${text}"` };
  },
};

const zoomTool = {
  name: 'screen_zoom',
  description:
    'Read the text inside one screen REGION with OCR (the region is cropped and enlarged first for accuracy). Use it for text the accessibility tree does not expose, small fonts, images, charts. Returns text lines with exact screen-pixel bounds. Region is x,y (top-left) and w,h in screen pixels.',
  parameters: {
    type: 'object',
    properties: {
      x: { type: 'integer' }, y: { type: 'integer' }, w: { type: 'integer' }, h: { type: 'integer' },
      upscale: { type: 'number', description: 'Enlarge factor before OCR (default 3, max 6).' },
    },
    required: ['x', 'y', 'w', 'h'],
  },
  async execute({ x, y, w, h, upscale = 3 }, ctx) {
    guardStop(ctx);
    if (w < 8 || h < 8) throw new ToolError('Region too small (min 8x8 px).');
    await approveObserve(ctx, `region ${x},${y} ${w}x${h}`);
    const backend = backendOf(ctx);
    const o = await ocrObserve(backend, { lang: cfg(ctx).ocrLang, engine: cfg(ctx).ocrEngine, region: { x, y, w, h }, upscale: Math.min(6, Math.max(1, upscale)) });
    const lines = o.elements.map((e, i) => `${i + 1}. "${e.name}" bounds=(${e.x},${e.y})-(${e.x + e.w},${e.y + e.h}) center=(${Math.round(e.x + e.w / 2)},${Math.round(e.y + e.h / 2)})`);
    return { region: { x, y, w, h }, text: wrapUntrusted(lines.join('\n'), 'screen OCR (text with bounds)'), summary: `OCR region: ${lines.length} line(s)` };
  },
};

const captureTool = {
  name: 'screen_capture',
  description: 'Save a PNG screenshot (optionally of one region) into the workspace folder .puter-screens/ and return its path and size. Only needed to show the user or to hand to a vision model; text tools need no image. The screenshot is attached as an image to your next model call — look at it before deciding what to do; screen_observe is for element ids and coordinates when you need to act.',
  parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, w: { type: 'integer' }, h: { type: 'integer' } } },
  async execute({ x, y, w, h }, ctx) {
    guardStop(ctx);
    await approveObserve(ctx, 'save a screenshot file and send it to the model as an image');
    const region = [x, y, w, h].every(Number.isInteger) ? { x, y, w, h } : null;
    const shot = await backendOf(ctx).screenshot({ maxWidth: 4000, ...(region ? { region, upscale: 1 } : {}) });
    const dir = path.join(ctx.guard.root, '.puter-screens');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `screen-${Date.now()}.png`);
    await fs.writeFile(file, shot.png);
    // Vision input: the next model call sees this screenshot as an image
    // (Chat Completions image_url) — the model no longer has to guess the
    // screen from text alone. The loop sends it as its own user message
    // with every call while it is current and removes the message right
    // after each call; a provider without image input never sees it, and a
    // screen_act clears it (the screen changed).
    setPendingScreenshot(path.relative(ctx.guard.root, file).split(path.sep).join('/'));
    return { path: path.relative(ctx.guard.root, file).split(path.sep).join('/'), width: shot.width, height: shot.height, bytes: shot.png.length, summary: `screenshot saved (${shot.width}x${shot.height}) — attached as an image to your next reply; look at it to see the screen` };
  },
};

const ACTIONS = ['click', 'double_click', 'right_click', 'move', 'type', 'key', 'scroll', 'drag', 'focus_window', 'wait'];

const actTool = {
  name: 'screen_act',
  description:
    'Act on the computer: click | double_click | right_click | move | type | key | scroll | drag | focus_window | wait. Target by element id from the latest screen_observe, OR by exact screen pixels x,y (drag also x2,y2). type: text (optionally element to click/focus first). key: combo like "enter", "ctrl+a", "alt+tab". scroll: direction up/down/left/right and amount (notches). focus_window: title. After every action the screen is observed again and a TEXT DIFF of what changed is returned; if it says NO VISIBLE CHANGE, the action probably did nothing. Typing, Enter/Delete keys, and clicks on send/delete/pay-style buttons need the user to confirm, unless they granted "Always" for that kind of action in Settings.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS },
      element: { type: 'integer', description: 'Element id from the latest observation.' },
      x: { type: 'integer', description: 'Screen pixel x (alternative to element).' },
      y: { type: 'integer', description: 'Screen pixel y.' },
      x2: { type: 'integer' }, y2: { type: 'integer' },
      text: { type: 'string' }, keys: { type: 'string' }, title: { type: 'string' },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      amount: { type: 'integer', description: 'Scroll notches (default 3) or wait seconds (default 1, max 10).' },
    },
    required: ['action'],
  },
  async execute(args, ctx) {
    guardStop(ctx);
    const c = cfg(ctx);
    if (actions >= c.maxActions) throw new ToolError(`Action limit (${c.maxActions}) reached for this session. Ask the user to run /computer reset.`);
    const { action } = args;
    const backend = backendOf(ctx);
    const screen = screenState.raw?.screen;

    // Resolve the target to exact screen pixels.
    let target = null;
    let el = null;
    if (args.element !== undefined) {
      if (!screenState.has) throw new ToolError('No observation yet. Call screen_observe first.');
      el = screenState.get(args.element);
      if (!el) throw new ToolError(`Element ${args.element} is not in the latest observation (#${screenState.observation}); the screen changed. Call screen_observe and use a current id.`);
      target = { x: el.cx, y: el.cy };
    } else if (Number.isFinite(args.x) && Number.isFinite(args.y)) {
      target = { x: Math.round(args.x), y: Math.round(args.y) };
      if (screen?.w && (target.x < 0 || target.y < 0 || target.x >= screen.w || target.y >= screen.h)) {
        throw new ToolError(`Point (${target.x},${target.y}) is outside the screen (${screen.w}x${screen.h}).`);
      }
      el = screenState.has ? elementAt(screenState.elements, target.x, target.y) : null;
    }
    const pointing = ['click', 'double_click', 'right_click', 'move', 'drag'].includes(action);
    if (pointing && !target) throw new ToolError(`${action} needs element=<id> or x and y.`);
    if (action === 'type' && typeof args.text !== 'string') throw new ToolError('type needs text.');
    if (action === 'key' && !args.keys) throw new ToolError('key needs keys, e.g. "enter" or "ctrl+a".');
    if (action === 'focus_window' && !args.title) throw new ToolError('focus_window needs title.');
    if (action === 'drag' && !(Number.isFinite(args.x2) && Number.isFinite(args.y2))) throw new ToolError('drag needs x2 and y2.');

    // What is at the target, for the confirmation and for the model.
    const where = target ? `(${target.x},${target.y})${el ? ` on [${el.id}] ${el.role} "${el.name}"` : ' (no known element there)'}` : '';
    const desc = {
      click: `Click ${where}`, double_click: `Double-click ${where}`, right_click: `Right-click ${where}`, move: `Move mouse to ${where}`,
      type: `Type ${JSON.stringify(String(args.text ?? '').slice(0, 120))}${target ? ` after clicking ${where}` : ' into the focused field'}`,
      key: `Press ${args.keys}`, scroll: `Scroll ${args.direction ?? 'down'} x${args.amount ?? 3}${target ? ` at ${where}` : ''}`,
      drag: `Drag from ${where} to (${args.x2},${args.y2})`, focus_window: `Focus window "${args.title}"`, wait: `Wait ${args.amount ?? 1}s`,
    }[action];

    // Backend policy (policy engine of the QEMU backend): deny stops, ask becomes a confirmation.
    const pol = backend.policy?.(action, { text: args.text, keys: args.keys });
    if (pol?.verdict === 'deny') throw new ToolError(`Blocked by policy: ${pol.reason}.`);
    const risk = riskReason(action, { element: el, text: args.text, keys: args.keys }) ?? (pol?.verdict === 'ask' ? pol.reason : null);
    if (action !== 'wait' && action !== 'move') {
      if (risk) {
        // Risky actions ask — unless the user granted "Always" for this kind of
        // action (a pattern rule in Settings, e.g. typing): then they do not ask.
        await requireApproval(ctx, 'computerRisky', `Computer use, needs your confirmation (${risk}):\n    ${desc}`);
      } else {
        await requireApproval(ctx, 'computerAct', `Computer use action:\n    ${desc}`);
      }
    }
    guardStop(ctx); // the user may have hit stop while the prompt was open

    say(ctx, `[computer] ${desc}   (stop: Ctrl+C, /computer stop, or create ${stopFile()})`);
    const before = { elements: screenState.elements, raw: screenState.raw };
    actions++;
    switch (action) {
      case 'click': await backend.click(target.x, target.y, { button: 'left' }); break;
      case 'double_click': await backend.click(target.x, target.y, { button: 'left', double: true }); break;
      case 'right_click': await backend.click(target.x, target.y, { button: 'right' }); break;
      case 'move': await backend.move(target.x, target.y); break;
      case 'drag': await backend.drag(target.x, target.y, Math.round(args.x2), Math.round(args.y2)); break;
      case 'type':
        if (target) { await backend.click(target.x, target.y, { button: 'left' }); await sleep(120); }
        await backend.type(args.text);
        break;
      case 'key': await backend.key(args.keys); break;
      case 'scroll': {
        const n = Math.min(30, Math.max(1, args.amount ?? 3));
        const d = args.direction ?? 'down';
        const at = target ?? { x: Math.round((screen?.w ?? 800) / 2), y: Math.round((screen?.h ?? 600) / 2) };
        await backend.scroll(at.x, at.y, d === 'right' ? n : d === 'left' ? -n : 0, d === 'down' ? n : d === 'up' ? -n : 0);
        break;
      }
      case 'focus_window':
        if (!backend.focus) throw new ToolError('focus_window is not supported by this backend.');
        await backend.focus(args.title);
        break;
      case 'wait': await sleep(Math.min(10, Math.max(0, args.amount ?? 1)) * 1000); break;
      default: throw new ToolError(`Unknown action "${action}".`);
    }

    // Verify: observe again after the screen settles and report what changed, as text.
    await sleep(action === 'wait' ? 0 : c.settleMs);
    let verification = 'Verification skipped (computer.verify is false).';
    let changed = null;
    if (c.verify !== false) {
      try {
        const raw = await observeRaw(ctx);
        const { elements, previous, prevRaw } = screenState.ingest(raw, { maxElements: c.maxElements });
        if (before.raw) {
          const d = diffObservations(previous.length ? previous : before.elements, elements, prevRaw ?? before.raw, raw);
          verification = `After the action (observation #${screenState.observation}):\n${wrapUntrusted(d.text, 'screen')}`;
          changed = !d.same;
        } else {
          verification = `Observation #${screenState.observation} taken after the action; no earlier observation to compare:\n${wrapUntrusted(screenState.render(), 'screen')}`;
        }
      } catch (err) {
        verification = `Could not verify (${err.message}). Call screen_observe to check the result.`;
      }
    }
    return { done: desc, target: target ?? undefined, hit_element: el ? { id: el.id, role: el.role, name: el.name } : undefined, changed, verification, summary: desc };
  },
};

export const computerTools = [observeTool, findTool, zoomTool, captureTool, actTool];
export { clearStop };
