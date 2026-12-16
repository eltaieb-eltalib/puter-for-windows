import { ToolError } from '../utils/errors.js';
import { requireApproval } from '../tools/helpers.js';
import { riskReason } from '../computer/observe.js';
import { wrapUntrusted } from '../computer/untrusted.js';
import { isStopRequested, stopFile } from '../computer/stop.js';

/**
 * Safety policy for MCP servers that control a computer or a browser (Playwright MCP, Windows-MCP, ...).
 * The plain MCP client asks once and lets the user say "always". For these servers every tool gets a class:
 *   read    : looks at the screen/page (asked once, "always" allowed)
 *   act     : changes something harmless-ish (asked, "always" allowed)
 *   risky   : typing, key presses, uploads, terminating things (asked; a user-granted
 *               "always" rule for that kind of action still applies, like everywhere else)
 *   blocked : not registered at all unless the user lists it in policy.allow (arbitrary code, registry, shell, raw file access)
 * Results are fenced as untrusted data. The computer-use stop switch and an action budget apply.
 * Tool names below come from the READMEs of microsoft/playwright-mcp and CursorTouch/Windows-MCP (checked 2026-12-07).
 * Unknown tools of a preset server count as "act".
 */

export const PRESETS = {
  playwright: {
    read: ['browser_snapshot', 'browser_find', 'browser_console_messages', 'browser_network_requests', 'browser_network_request', 'browser_get_config', 'browser_route_list', 'browser_wait_for', 'browser_take_screenshot'],
    act: ['browser_click', 'browser_hover', 'browser_select_option', 'browser_navigate', 'browser_navigate_back', 'browser_resize', 'browser_tabs', 'browser_handle_dialog', 'browser_drag', 'browser_drop', 'browser_emulate_media', 'browser_close'],
    risky: ['browser_type', 'browser_fill_form', 'browser_press_key', 'browser_file_upload'],
    blocked: ['browser_evaluate', 'browser_run_code_unsafe', 'browser_route', 'browser_unroute', 'browser_network_state_set'],
    env: {},
  },
  'windows-mcp': {
    read: ['Snapshot', 'Screenshot', 'Scrape', 'Wait', 'WaitFor'],
    act: ['Click', 'Move', 'Scroll', 'App', 'MultiSelect', 'Clipboard', 'Notification'],
    risky: ['Type', 'MultiEdit', 'Shortcut'],
    blocked: ['PowerShell', 'Registry', 'FileSystem', 'Process'],
    env: { ANONYMIZED_TELEMETRY: 'false' }, // the server sends anonymous PostHog telemetry unless told not to
  },
};

export function policyOf(config) {
  const p = config?.policy;
  if (!p) return null;
  const preset = typeof p === 'string' ? p : p.preset;
  const base = PRESETS[preset];
  if (!base) throw new Error(`unknown policy preset "${preset}" (use ${Object.keys(PRESETS).join(' or ')})`);
  const o = typeof p === 'object' ? p : {};
  return {
    preset,
    read: new Set([...base.read, ...(o.read ?? [])]),
    act: new Set([...base.act, ...(o.act ?? [])]),
    risky: new Set([...base.risky, ...(o.risky ?? [])]),
    blocked: new Set(base.blocked.filter((t) => !(o.allow ?? []).includes(t))),
    allowed: new Set(o.allow ?? []), // opened up by the user: they become risky (asked every time)
    env: base.env,
  };
}

/** read | act | risky | blocked */
export function classify(policy, tool) {
  if (policy.blocked.has(tool)) return 'blocked';
  if (policy.allowed.has(tool) || policy.risky.has(tool)) return 'risky';
  if (policy.read.has(tool)) return 'read';
  return 'act';
}

const textOf = (args) => {
  try { return JSON.stringify(args ?? {}); } catch { return ''; }
};

/** Extra reason a click-like tool call is risky (send/delete/pay-style target). */
export function argRisk(tool, args) {
  const a = args ?? {};
  const name = [a.element, a.label, a.name, a.text].filter((v) => typeof v === 'string').join(' ');
  if (/click|select|drag|drop|multiselect/i.test(tool)) return riskReason('click', { element: { name } });
  return null;
}

let budget = 0;
export const resetMcpPolicyCounters = () => { budget = 0; };

/** Wraps one MCP tool call: returns the text to hand back, or throws. */
export async function guardedCall({ server, tool, args, policy, ctx, call, maxActions = 300 }) {
  if (ctx.signal?.aborted) throw new ToolError('Cancelled by the user.');
  if (isStopRequested()) throw new ToolError(`Computer use was STOPPED by the user (/computer stop or the file ${stopFile()}). Do not continue; tell the user and wait for new instructions.`);
  const cls = classify(policy, tool);
  const shown = textOf(args);
  const brief = shown.length > 300 ? `${shown.slice(0, 300)}…` : shown;
  if (cls === 'read') {
    await requireApproval(ctx, 'mcpObserve', `Computer/browser MCP ${server} / ${tool} will READ the screen or page; the text goes to the model.\n    ${brief}`);
  } else {
    if (budget >= maxActions) throw new ToolError(`Action limit (${maxActions}) reached for this session. Ask the user to run /computer reset.`);
    const risk = cls === 'risky' ? `${policy.allowed.has(tool) ? 'tool enabled by the user as dangerous' : 'types, presses keys, uploads or terminates'}` : argRisk(tool, args);
    if (risk) {
      await requireApproval(ctx, 'mcpRisky', `Computer/browser MCP ${server} / ${tool}, needs your confirmation (${risk}):\n    ${brief}`);
    } else {
      await requireApproval(ctx, 'mcpAct', `Computer/browser MCP ${server} / ${tool}:\n    ${brief}`);
    }
    if (isStopRequested()) throw new ToolError('Computer use was STOPPED by the user while the prompt was open.');
    budget++;
  }
  const text = await call();
  return wrapUntrusted(text, `${server} ${tool} result`);
}
