import path from 'node:path';
import fs from 'node:fs/promises';
import { ToolError } from '../utils/errors.js';
import { requireApproval, resolvePath } from './helpers.js';
import { wrapUntrusted } from '../computer/untrusted.js';
import { riskReason } from '../computer/observe.js';
import { isStopRequested, stopFile } from '../computer/stop.js';
import { BrowserSession, renderSnapshot, diffSnapshots } from '../browser/session.js';

// Browser control for models WITHOUT vision: the page becomes text (interactive elements with ref numbers + visible text),
// actions target refs (DOM, not pixels), and every action is followed by a text diff.
// Opt-in: registered only when settings.browser.enabled is true (or PUTER_BROWSER=1).

let shared = null;
export const getSession = (ctx) => ctx.browserSession ?? (shared ??= new BrowserSession({ settings: ctx.settings?.browser ?? {} }));
export async function closeBrowser(ctx = {}) {
  const s = ctx.browserSession ?? shared;
  shared = null;
  if (s) await s.close();
}
const cfg = (ctx) => ({ maxElements: 150, settleMs: 500, maxActions: 300, ...(ctx.settings?.browser ?? {}) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let actions = 0;
export const browserStats = () => ({ actions });
export const resetBrowserCounters = () => { actions = 0; };
const say = (ctx, m) => (ctx.computerLog ?? ((x) => process.stderr.write(`${x}\n`)))(m);

function guardStop(ctx) {
  if (ctx.signal?.aborted) throw new ToolError('Cancelled by the user.');
  if (isStopRequested()) throw new ToolError(`Computer use was STOPPED by the user (/computer stop or the file ${stopFile()}). Do not continue; tell the user and wait for new instructions.`);
}

function parseUrl(raw) {
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`); } catch { throw new ToolError(`"${raw}" is not a valid URL.`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new ToolError(`Only http and https pages can be opened (got ${u.protocol}). File, chrome:// and javascript: URLs are blocked.`);
  return u;
}

async function approveHost(ctx, session, url, why) {
  const host = new URL(url).host;
  if (session.allowedHosts.has(host)) return;
  await requireApproval(ctx, 'browserNavigate', `Browser: ${why} the site ${host}\n    ${url}`);
  session.allowedHosts.add(host);
}

async function approveObserve(ctx, what) {
  await requireApproval(ctx, 'browserObserve', `Browser: the agent wants to READ THE PAGE (${what}).\n    Page text is sent to the model and may include private information.`);
}

async function settle(page, ms) {
  await page.waitForLoadState('domcontentloaded', { timeout: 4000 }).catch(() => {});
  await sleep(ms);
}

/** After anything that may have navigated: a new domain needs the user's OK, else we go back to a blank page. */
async function checkLanded(ctx, session, page) {
  const url = page.url();
  if (!/^https?:/.test(url)) return;
  const host = new URL(url).host;
  if (session.allowedHosts.has(host)) return;
  try {
    await approveHost(ctx, session, url, 'the page moved to');
  } catch (err) {
    await page.goto('about:blank').catch(() => {});
    throw new ToolError(`The page moved to ${host}, which the user did not allow; the browser was sent back to a blank page. ${err.message}`);
  }
}

async function installDownloads(ctx, session) {
  if (session.downloadsHooked) return;
  session.downloadsHooked = true;
  session.downloads = [];
  const hook = (page) => page.on('download', async (d) => {
    try {
      const dir = path.join(ctx.guard.root, '.puter-downloads');
      await fs.mkdir(dir, { recursive: true });
      const name = path.basename(d.suggestedFilename()).replace(/[^\w.\-\u0600-\u06FF ]/g, '_') || 'download';
      const file = path.join(dir, `${Date.now()}-${name}`);
      await d.saveAs(file);
      session.downloads.push(path.relative(ctx.guard.root, file).split(path.sep).join('/'));
    } catch { /* download failed: reported by absence */ }
  });
  const c = await session.start();
  c.pages().forEach(hook);
  c.on('page', hook);
}

const pageResult = async (ctx, session, { withDiff = false } = {}) => {
  const { s, url, title, prev, prevUrl } = await session.snap(cfg(ctx).maxElements);
  return { url, title, text: wrapUntrusted(withDiff ? `${diffSnapshots(prev, s, prevUrl, url)}\n\nCurrent page:\n${renderSnapshot(s, { url, title, maxText: 600 })}` : renderSnapshot(s, { url, title }), 'web page'), element_count: s.items.length, captcha: s.captcha || undefined };
};

const openTool = {
  name: 'browser_open',
  requires: { modules: ['playwright-core'] },
  description: 'Open a web page (http/https) in the controlled browser and return it as TEXT: interactive elements with ref numbers, headings and visible text. The first visit to each site needs the user to allow it. Use refs with browser_act. For plain reading of a public page, web_fetch is cheaper; use the browser for logins, forms, scripts and clicking.',
  parameters: { type: 'object', properties: { url: { type: 'string' }, new_tab: { type: 'boolean' } }, required: ['url'] },
  async execute({ url, new_tab = false }, ctx) {
    guardStop(ctx);
    const u = parseUrl(url);
    const session = getSession(ctx);
    await approveHost(ctx, session, u.href, 'open');
    await approveObserve(ctx, `page text of ${u.host}`);
    guardStop(ctx);
    await installDownloads(ctx, session);
    const c = await session.start();
    const page = new_tab ? (session.current = await c.newPage()) : await session.page();
    say(ctx, `[browser] open ${u.href}   (stop: Ctrl+C, /computer stop, or create ${stopFile()})`);
    await page.goto(u.href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((err) => { throw new ToolError(`Could not open ${u.href}: ${String(err.message).split('\n')[0]}`); });
    await settle(page, cfg(ctx).settleMs);
    await checkLanded(ctx, session, page);
    const r = await pageResult(ctx, session);
    return { ...r, summary: `opened ${r.url} (${r.element_count} elements)` };
  },
};

const snapshotTool = {
  name: 'browser_snapshot',
  requires: { modules: ['playwright-core'] },
  description: 'Describe the current page as text again (interactive elements with ref numbers, headings, visible text). Refs are renumbered at every snapshot; use the latest ones.',
  parameters: { type: 'object', properties: {} },
  async execute(_a, ctx) {
    guardStop(ctx);
    const session = getSession(ctx);
    await approveObserve(ctx, 'current page');
    const r = await pageResult(ctx, session);
    return { ...r, summary: `snapshot of ${r.url} (${r.element_count} elements)` };
  },
};

const extractTool = {
  name: 'browser_extract',
  requires: { modules: ['playwright-core'] },
  description: 'Return the full visible text of the page (what=text), all links (what=links), or the text/value of one element by ref (what=element). For long pages, extract instead of scrolling through snapshots.',
  parameters: { type: 'object', properties: { what: { type: 'string', enum: ['text', 'links', 'element'] }, ref: { type: 'integer' }, max_chars: { type: 'integer' } }, required: ['what'] },
  async execute({ what, ref, max_chars = 12000 }, ctx) {
    guardStop(ctx);
    const session = getSession(ctx);
    await approveObserve(ctx, `extract ${what}`);
    const page = await session.page();
    let out;
    if (what === 'text') out = await page.evaluate(() => (document.body ? document.body.innerText : ''));
    else if (what === 'links') out = (await page.evaluate(() => [...document.querySelectorAll('a[href]')].slice(0, 300).map((a) => `${(a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 80)} -> ${a.href}`))).join('\n');
    else {
      if (!Number.isInteger(ref)) throw new ToolError('what=element needs ref.');
      const loc = page.locator(`[data-pa-ref="${ref}"]`);
      if (!(await loc.count())) throw new ToolError(`Ref ${ref} is not on the page; call browser_snapshot for current refs.`);
      out = await loc.first().evaluate((e) => (e.type === 'password' ? '' : (e.value ?? e.innerText ?? e.textContent ?? '')));
    }
    const cap = Math.min(40000, Math.max(500, max_chars));
    const text = out.length > cap ? `${out.slice(0, cap)}\n[truncated, ${out.length} chars]` : out;
    return { url: page.url(), text: wrapUntrusted(text, 'web page'), chars: out.length, summary: `extracted ${what} (${out.length} chars)` };
  },
};

const ACTIONS = ['click', 'double_click', 'hover', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'upload', 'scroll', 'back', 'forward', 'reload', 'wait'];
const actTool = {
  name: 'browser_act',
  requires: { modules: ['playwright-core'] },
  description:
    'Act on the page: click | double_click | hover | fill (replace field text) | type (append, key by key) | press (key like Enter, Tab, Control+a) | select (option text) | check | uncheck | upload (workspace file path) | scroll | back | forward | reload | wait. Target elements by ref from the latest browser_snapshot. After each action you get a TEXT DIFF of what changed. Entering text, Enter/Delete keys, password fields, uploads and send/delete/pay-style buttons need the user to confirm, unless they granted "Always" for that kind of action in Settings. CAPTCHAs must be solved by the user, never by you.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS }, ref: { type: 'integer' }, text: { type: 'string' }, key: { type: 'string' },
      option: { type: 'string' }, path: { type: 'string' }, direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'integer', description: 'Scroll screens (default 1) or wait seconds (default 1, max 10).' },
    },
    required: ['action'],
  },
  async execute(args, ctx) {
    guardStop(ctx);
    const c = cfg(ctx);
    if (actions >= c.maxActions) throw new ToolError(`Action limit (${c.maxActions}) reached for this session. Ask the user to run /computer reset.`);
    const { action } = args;
    const session = getSession(ctx);
    const page = await session.page();
    const needsRef = ['click', 'double_click', 'hover', 'fill', 'type', 'select', 'check', 'uncheck', 'upload'].includes(action);
    let el = null, loc = null;
    if (needsRef) {
      if (!Number.isInteger(args.ref)) throw new ToolError(`${action} needs ref from the latest browser_snapshot.`);
      el = session.snapshot?.items.find((e) => e.ref === args.ref) ?? null;
      loc = page.locator(`[data-pa-ref="${args.ref}"]`);
      if (!el || !(await loc.count())) throw new ToolError(`Ref ${args.ref} is not on the page. Call browser_snapshot and use a current ref.`);
    }
    if (['fill', 'type'].includes(action) && typeof args.text !== 'string') throw new ToolError(`${action} needs text.`);
    if (action === 'press' && !args.key) throw new ToolError('press needs key, e.g. "Enter".');
    if (action === 'select' && typeof args.option !== 'string') throw new ToolError('select needs option.');
    if (action === 'upload' && !args.path) throw new ToolError('upload needs path.');

    const isPassword = el?.role === 'password';
    const label = el ? `[${el.ref}] ${el.role} "${el.name}"` : '';
    const shown = isPassword ? '(hidden: password field)' : JSON.stringify(String(args.text ?? '').slice(0, 120));
    const desc = {
      click: `Click ${label}`, double_click: `Double-click ${label}`, hover: `Hover ${label}`,
      fill: `Fill ${label} with ${shown}`, type: `Type ${shown} into ${label}`, press: `Press ${args.key}`,
      select: `Select "${args.option}" in ${label}`, check: `Check ${label}`, uncheck: `Uncheck ${label}`,
      upload: `Upload ${args.path} to ${label}`, scroll: `Scroll ${args.direction ?? 'down'} x${args.amount ?? 1}`,
      back: 'Go back', forward: 'Go forward', reload: 'Reload the page', wait: `Wait ${args.amount ?? 1}s`,
    }[action];
    let risk = null;
    if (isPassword && ['fill', 'type'].includes(action)) risk = 'types into a PASSWORD field';
    else if (action === 'fill' || action === 'type') risk = riskReason('type', {});
    else if (action === 'press') risk = riskReason('key', { keys: args.key });
    else if (action === 'upload') risk = 'uploads a file from this computer';
    else if (['click', 'double_click', 'check', 'uncheck', 'select'].includes(action)) risk = riskReason('click', { element: el }) ?? (el?.role === 'button' && /submit|buy|pay/i.test(el.name) ? 'looks like a submit/purchase button' : null);

    let filePath = null;
    if (action === 'upload') filePath = await resolvePath(ctx, args.path, 'upload');
    if (!['hover', 'scroll', 'wait'].includes(action)) {
      if (risk) {
        await requireApproval(ctx, 'browserRisky', `Browser, needs your confirmation (${risk}):\n    ${desc}  on ${page.url()}`);
      } else {
        await requireApproval(ctx, 'browserAct', `Browser action:\n    ${desc}`);
      }
    }
    guardStop(ctx);
    say(ctx, `[browser] ${desc}   (stop: Ctrl+C, /computer stop, or create ${stopFile()})`);
    actions++;
    const T = { timeout: 8000 };
    const nDown = session.downloads?.length ?? 0;
    try {
      switch (action) {
        case 'click': await loc.click(T); break;
        case 'double_click': await loc.dblclick(T); break;
        case 'hover': await loc.hover(T); break;
        case 'fill': await loc.fill(args.text, T); break;
        case 'type': await loc.click(T); await page.keyboard.type(args.text, { delay: 15 }); break;
        case 'press': await page.keyboard.press(args.key); break;
        case 'select': await loc.selectOption({ label: args.option }, T); break;
        case 'check': await loc.check(T); break;
        case 'uncheck': await loc.uncheck(T); break;
        case 'upload': await loc.setInputFiles(filePath, T); break;
        case 'scroll': { const n = Math.min(20, Math.max(1, args.amount ?? 1)); await page.mouse.wheel(0, (args.direction === 'up' ? -1 : 1) * n * 600); break; }
        case 'back': await page.goBack({ timeout: 8000 }); break;
        case 'forward': await page.goForward({ timeout: 8000 }); break;
        case 'reload': await page.reload({ timeout: 15000 }); break;
        case 'wait': await sleep(Math.min(10, Math.max(0, args.amount ?? 1)) * 1000); break;
        default: throw new ToolError(`Unknown action "${action}".`);
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError(`${desc} failed: ${String(err.message).split('\n')[0]}. Take a new browser_snapshot (the element may be covered, disabled or gone).`);
    }
    await settle(page, action === 'wait' ? 0 : c.settleMs);
    await checkLanded(ctx, session, page);
    let r;
    try { r = await pageResult(ctx, session, { withDiff: true }); } catch (err) { r = { text: `Could not verify (${err.message}). Call browser_snapshot.` }; }
    const dl = (session.downloads ?? []).slice(nDown);
    return { done: desc, verification: r.text, url: r.url, captcha: r.captcha, downloaded: dl.length ? dl : undefined, summary: desc };
  },
};

const tabsTool = {
  name: 'browser_tabs',
  requires: { modules: ['playwright-core'] },
  description: 'List, switch to, open or close browser tabs (op list | switch | close). Switch/close by index from the list.',
  parameters: { type: 'object', properties: { op: { type: 'string', enum: ['list', 'switch', 'close'] }, index: { type: 'integer' } }, required: ['op'] },
  async execute({ op, index }, ctx) {
    guardStop(ctx);
    const session = getSession(ctx);
    const c = await session.start();
    const pages = c.pages();
    if (op === 'list') {
      const rows = [];
      for (let i = 0; i < pages.length; i++) rows.push(`${pages[i] === session.current ? '*' : ' '} ${i}: ${await pages[i].title().catch(() => '')} - ${pages[i].url()}`);
      return { tabs: wrapUntrusted(rows.join('\n') || '(no tabs)', 'tab titles'), count: pages.length, summary: `${pages.length} tab(s)` };
    }
    const p = pages[index];
    if (!p) throw new ToolError(`No tab with index ${index}.`);
    if (op === 'switch') { session.current = p; await p.bringToFront(); session.snapshot = null; return { done: true, summary: `switched to tab ${index}` }; }
    await requireApproval(ctx, 'browserAct', `Browser action:\n    Close tab ${index} (${p.url()})`);
    await p.close();
    if (session.current === p) session.current = null;
    return { done: true, summary: `closed tab ${index}` };
  },
};

const closeTool = {
  name: 'browser_close',
  requires: { modules: ['playwright-core'] },
  description: 'Close the controlled browser (the profile with its logins is kept for next time).',
  parameters: { type: 'object', properties: {} },
  async execute(_a, ctx) { await closeBrowser(ctx); return { done: true, summary: 'browser closed' }; },
};

export const browserTools = [openTool, snapshotTool, extractTool, actTool, tabsTool, closeTool];
