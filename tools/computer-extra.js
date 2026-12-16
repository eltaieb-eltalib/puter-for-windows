import { ToolError } from '../utils/errors.js';
import { requireApproval } from './helpers.js';
import { wrapUntrusted } from '../computer/untrusted.js';
import { riskReason, elementAt } from '../computer/observe.js';
import { WINDOW_OPS } from '../computer/windows-ops.js';
import { screenState, backendOf, guardStop, say, approveObserve, observeRaw, cfg } from './computer.js';
import { stopFile } from '../computer/stop.js';

// Phase 1 additions: window management, clipboard, and semantic UI actions (UIA patterns) that need no pixels.

const need = (backend, fn, what) => {
  if (typeof backend[fn] !== 'function') throw new ToolError(`${what} is not supported by the ${backend.name} backend.`);
};
const fmtWin = (w) => `${w.active ? '*' : ' '} ${w.pid ? `pid=${w.pid} ` : ''}"${w.title}"${w.process ? ` (${w.process})` : ''}${Number.isFinite(w.x) ? ` at (${w.x},${w.y}) ${w.w}x${w.h}` : ''}${w.minimized ? ' minimized' : ''}${w.maximized ? ' maximized' : ''}`;

const windowTool = {
  name: 'window_manage',
  description:
    'Manage application windows: list | focus | minimize | maximize | restore | close | move_resize. Target a window by title (substring, case-insensitive) or pid; it must match exactly one window. close always needs the user to confirm (unsaved work may be lost). Prefer this over clicking window buttons.',
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: WINDOW_OPS },
      title: { type: 'string' }, pid: { type: 'integer' },
      x: { type: 'integer' }, y: { type: 'integer' }, w: { type: 'integer' }, h: { type: 'integer' },
    },
    required: ['op'],
  },
  async execute(args, ctx) {
    guardStop(ctx);
    const backend = backendOf(ctx);
    const { op } = args;
    if (op === 'list') {
      need(backend, 'listWindows', 'Listing windows');
      await approveObserve(ctx, 'list open windows');
      const wins = await backend.listWindows();
      return { windows: wrapUntrusted(wins.map(fmtWin).join('\n') || '(no windows)', 'window titles'), count: wins.length, summary: `${wins.length} window(s)` };
    }
    if (!WINDOW_OPS.includes(op)) throw new ToolError(`Unknown op "${op}".`);
    need(backend, 'windowOp', 'Window management');
    const desc = `Window ${op} ${args.title ? `"${args.title}"` : `pid ${args.pid}`}${op === 'move_resize' ? ` to (${args.x},${args.y}) ${args.w}x${args.h}` : ''}`;
    if (op === 'close') {
      await requireApproval(ctx, 'computerRisky', `Computer use, needs your confirmation (closes a window, unsaved work may be lost):\n    ${desc}`);
    } else {
      await requireApproval(ctx, 'computerAct', `Computer use action:\n    ${desc}`);
    }
    guardStop(ctx);
    say(ctx, `[computer] ${desc}   (stop: Ctrl+C, /computer stop, or create ${stopFile()})`);
    const r = await backend.windowOp(args);
    return { done: desc, window: r.title, summary: desc };
  },
};

const clipboardTool = {
  name: 'clipboard',
  description: 'Read or write the system clipboard (op get | set). Faster and more reliable than typing long text: set the clipboard, then press ctrl+v. Clipboard content is untrusted data and may be private; get and set both need approval.',
  parameters: { type: 'object', properties: { op: { type: 'string', enum: ['get', 'set'] }, text: { type: 'string' } }, required: ['op'] },
  async execute({ op, text }, ctx) {
    guardStop(ctx);
    const backend = backendOf(ctx);
    if (op === 'get') {
      need(backend, 'clipboardGet', 'Clipboard');
      await approveObserve(ctx, 'read the clipboard');
      const t = await backend.clipboardGet();
      const capped = t.length > 20000 ? `${t.slice(0, 20000)}\n[truncated, ${t.length} chars]` : t;
      return { text: wrapUntrusted(capped, 'clipboard'), chars: t.length, summary: `clipboard read (${t.length} chars)` };
    }
    if (op !== 'set' || typeof text !== 'string') throw new ToolError('clipboard needs op "get", or op "set" with text.');
    need(backend, 'clipboardSet', 'Clipboard');
    await requireApproval(ctx, 'computerAct', `Computer use action:\n    Put ${text.length} characters on the clipboard: ${JSON.stringify(text.slice(0, 120))}`);
    guardStop(ctx);
    await backend.clipboardSet(text);
    return { done: true, chars: text.length, summary: `clipboard set (${text.length} chars)` };
  },
};

const INVOKE_OPS = ['invoke', 'set_value', 'select', 'toggle', 'expand'];
const invokeTool = {
  name: 'screen_invoke',
  description:
    'Semantic action on a UI element by id from the latest screen_observe, without pixel clicking: invoke (press button/menu item), set_value (put text into an edit box directly), select, toggle (checkbox), expand. Uses the OS accessibility patterns, so it works even if the element is partly covered. If the backend has no pattern for the element it says so: then use screen_act. Same confirmations as screen_act (send/delete/pay-style buttons and any text entry ask, unless the user granted "Always" for that kind of action in Settings).',
  parameters: {
    type: 'object',
    properties: { element: { type: 'integer' }, op: { type: 'string', enum: INVOKE_OPS }, text: { type: 'string', description: 'For set_value.' } },
    required: ['element'],
  },
  async execute({ element, op = 'invoke', text }, ctx) {
    guardStop(ctx);
    const backend = backendOf(ctx);
    if (!INVOKE_OPS.includes(op)) throw new ToolError(`Unknown op "${op}".`);
    if (op === 'set_value' && typeof text !== 'string') throw new ToolError('set_value needs text.');
    if (!screenState.has) throw new ToolError('No observation yet. Call screen_observe first.');
    const el = screenState.get(element);
    if (!el) throw new ToolError(`Element ${element} is not in the latest observation (#${screenState.observation}). Call screen_observe and use a current id.`);
    need(backend, 'uia', 'Semantic UI actions (UI Automation)');
    const desc = `${op} on [${el.id}] ${el.role} "${el.name}"${op === 'set_value' ? ` with ${JSON.stringify(text.slice(0, 120))}` : ''}`;
    const risk = op === 'set_value' ? riskReason('type', { text }) : riskReason(op === 'invoke' ? 'click' : 'toggle', { element: el });
    if (risk) {
      await requireApproval(ctx, 'computerRisky', `Computer use, needs your confirmation (${risk}):\n    ${desc}`);
    } else {
      await requireApproval(ctx, 'computerAct', `Computer use action:\n    ${desc}`);
    }
    guardStop(ctx);
    say(ctx, `[computer] ${desc}   (stop: Ctrl+C, /computer stop, or create ${stopFile()})`);
    let r;
    try {
      r = await backend.uia({ op, x: el.cx, y: el.cy, name: el.name, text });
    } catch (err) {
      return { done: false, error: err.message, hint: 'Fall back to screen_act with this element id.', summary: `${op} failed: ${err.message}` };
    }
    await new Promise((res) => setTimeout(res, cfg(ctx).settleMs));
    let verification = 'Verification skipped.';
    if (cfg(ctx).verify !== false) {
      try {
        screenState.ingest(await observeRaw(ctx), { maxElements: cfg(ctx).maxElements });
        verification = `Observation #${screenState.observation} taken after the action. Call screen_observe for the full text.`;
      } catch (err) { verification = `Could not verify (${err.message}).`; }
    }
    return { done: desc, pattern: r.pattern, verification, summary: `${desc} (pattern ${r.pattern})` };
  },
};

export const computerExtraTools = [windowTool, clipboardTool, invokeTool];
