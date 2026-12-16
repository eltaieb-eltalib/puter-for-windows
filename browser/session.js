import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { ToolError } from '../utils/errors.js';

/**
 * Browser session on Playwright (optional dependency: `npm i playwright-core`; it uses the Chrome/Edge already installed,
 * or a Chromium from `npx playwright-core install chromium`). One persistent context in its OWN profile folder
 * (~/.puter-agent/browser-profile), never the user's everyday browser profile.
 */

export const profileDir = () => process.env.PUTER_BROWSER_PROFILE || path.join(os.homedir(), '.puter-agent', 'browser-profile');

// Runs inside the page: tags every visible interactive element with data-pa-ref and returns a compact description.
export const SNAPSHOT_FN = `(max) => {
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
  document.querySelectorAll('[data-pa-ref]').forEach((e) => e.removeAttribute('data-pa-ref'));
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
  const txt = (e) => (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim();
  const nameOf = (e) => {
    const al = e.getAttribute('aria-label'); if (al) return al.trim();
    const lb = e.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(txt).join(' ').trim(); if (t) return t; }
    if (e.labels && e.labels.length) { const t = [...e.labels].map(txt).join(' ').trim(); if (t) return t; }
    const alt = e.getAttribute('alt') || e.getAttribute('title'); if (alt) return alt.trim();
    const t = txt(e); if (t) return t;
    return (e.getAttribute('placeholder') || e.getAttribute('name') || e.value || '').toString().trim();
  };
  const roleOf = (e) => {
    const r = e.getAttribute('role'); if (r) return r;
    const t = e.tagName.toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'input') { const ty = (e.type || 'text').toLowerCase(); return ['button', 'submit', 'reset', 'image'].includes(ty) ? 'button' : ty === 'checkbox' ? 'checkbox' : ty === 'radio' ? 'radio' : ty === 'password' ? 'password' : 'textbox'; }
    if (t === 'select') return 'combobox';
    if (t === 'textarea') return 'textbox';
    return t === 'summary' ? 'button' : t;
  };
  const items = []; let n = 0;
  for (const e of document.querySelectorAll(sel)) {
    if (items.length >= max) break;
    if (!vis(e)) continue;
    n++; e.setAttribute('data-pa-ref', String(n));
    const r = e.getBoundingClientRect();
    items.push({ ref: n, role: roleOf(e), name: nameOf(e).slice(0, 100), value: (e.type === 'password' ? '' : (e.value ?? '')).toString().slice(0, 80), checked: e.checked === true ? true : undefined, disabled: e.disabled === true ? true : undefined, href: e.tagName === 'A' ? e.href : undefined, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
  }
  const heads = [...document.querySelectorAll('h1,h2,h3')].filter(vis).slice(0, 25).map((h) => h.tagName.toLowerCase() + ' ' + txt(h).slice(0, 120));
  const body = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 4000);
  const captcha = !!document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="challenges.cloudflare"],.g-recaptcha,.h-captcha,#cf-challenge-running') || /verify you are (a )?human|are you a robot|captcha/i.test(body.slice(0, 2000));
  return { items, heads, body, captcha, frames: document.querySelectorAll('iframe').length, truncated: document.querySelectorAll(sel).length > max };
}`;

export function renderSnapshot(s, { url, title, maxText = 1500 } = {}) {
  const lines = [`Page: ${title || '(no title)'}`, `URL: ${url}`];
  if (s.captcha) lines.push('CAPTCHA / human check detected: do NOT try to solve or bypass it. Ask the user to solve it in the browser window, then continue.');
  if (s.heads.length) lines.push('Headings:', ...s.heads.map((h) => `  ${h}`));
  lines.push(`Interactive elements (${s.items.length}${s.truncated ? ', more not shown' : ''}); use ref numbers with browser_act:`);
  for (const e of s.items) {
    const extra = [e.value ? `value="${e.value}"` : '', e.checked !== undefined ? (e.checked ? 'checked' : 'unchecked') : '', e.disabled ? 'disabled' : '', e.href ? `href=${e.href.slice(0, 100)}` : ''].filter(Boolean).join(' ');
    lines.push(`  [${e.ref}] ${e.role} "${e.name}"${extra ? ` ${extra}` : ''}`);
  }
  if (s.frames) lines.push(`(${s.frames} iframe(s) on the page: their content is not listed.)`);
  lines.push('Visible text (start):', s.body.slice(0, maxText));
  return lines.join('\n');
}

/** Text diff of two snapshots (refs are renumbered each snapshot; compare by role+name). */
export function diffSnapshots(a, b, urlA, urlB) {
  if (!a) return 'No earlier snapshot to compare.';
  const key = (e) => `${e.role}|${e.name}|${e.value ?? ''}|${e.checked ?? ''}|${e.disabled ?? ''}`;
  const ka = new Map(); for (const e of a.items) ka.set(key(e), (ka.get(key(e)) ?? 0) + 1);
  const kb = new Map(); for (const e of b.items) kb.set(key(e), (kb.get(key(e)) ?? 0) + 1);
  const added = b.items.filter((e) => (ka.get(key(e)) ?? 0) < (kb.get(key(e)) ?? 0) && (ka.set(key(e), (ka.get(key(e)) ?? 0) + 1), true));
  const removed = a.items.filter((e) => !kb.has(key(e)));
  const lines = [];
  if (urlA !== urlB) lines.push(`URL changed: ${urlA} -> ${urlB}`);
  if (added.length) lines.push(`Appeared (${added.length}):`, ...added.slice(0, 20).map((e) => `  [${e.ref}] ${e.role} "${e.name}"${e.value ? ` value="${e.value}"` : ''}`));
  if (removed.length) lines.push(`Disappeared (${removed.length}):`, ...removed.slice(0, 20).map((e) => `  ${e.role} "${e.name}"`));
  if (a.body !== b.body && !added.length && !removed.length && urlA === urlB) lines.push('Page text changed.');
  return lines.length ? lines.join('\n') : 'NO VISIBLE CHANGE on the page. The action may not have had any effect: verify before assuming it worked.';
}

export class BrowserSession {
  constructor({ settings = {}, loader = null } = {}) {
    this.settings = settings;
    this.loader = loader; // test hook: async () => ({ chromium })
    this.context = null;
    this.snapshot = null;
    this.snapUrl = null;
    this.allowedHosts = new Set();
  }

  async #lib() {
    try {
      return this.loader ? await this.loader() : await import('playwright-core');
    } catch {
      throw new ToolError('Browser tools need Playwright: run `npm install playwright-core` in the agent folder (it uses your installed Chrome or Edge).');
    }
  }

  async start() {
    if (this.context) return this.context;
    const { chromium } = await this.#lib();
    const s = this.settings;
    await fs.mkdir(profileDir(), { recursive: true });
    const args = [];
    if (process.env.PUTER_BROWSER_NOSANDBOX === '1' || (typeof process.getuid === 'function' && process.getuid() === 0)) args.push('--no-sandbox');
    // Google (and many other sites) wall automated browsers with "unusual traffic" CAPTCHAs.
    // Hiding the automation fingerprint keeps normal browsing working in the persistent profile.
    args.push('--disable-blink-features=AutomationControlled');
    const base = {
      headless: s.headless === true,
      args,
      acceptDownloads: true,
      viewport: s.headless === true ? { width: 1280, height: 800 } : null,
      ignoreDefaultArgs: ['--enable-automation'],
    };
    const tries = s.executablePath ? [{ executablePath: s.executablePath }] : [{ channel: s.channel || 'chrome' }, { channel: 'msedge' }, {}];
    let last;
    for (const t of tries) {
      try {
        this.context = await chromium.launchPersistentContext(profileDir(), { ...base, ...t });
        break;
      } catch (err) {
        last = err;
      }
    }
    if (!this.context) throw new ToolError(`Could not start a browser (${String(last?.message).split('\n')[0]}). Install Chrome or Edge, or run \`npx playwright-core install chromium\`, or set browser.executablePath.`);
    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    this.context.on('close', () => { this.context = null; });
    return this.context;
  }

  async page() {
    const ctx = await this.start();
    const pages = ctx.pages();
    return this.current && !this.current.isClosed() ? this.current : (this.current = pages[pages.length - 1] ?? (await ctx.newPage()));
  }

  async snap(max = 150) {
    const page = await this.page();
    const prev = this.snapshot, prevUrl = this.snapUrl;
    const s = await page.evaluate(`(${SNAPSHOT_FN})(${Number(max) || 150})`);
    this.snapshot = s; this.snapUrl = page.url();
    return { s, url: page.url(), title: await page.title().catch(() => ''), prev, prevUrl };
  }

  async close() {
    const c = this.context;
    this.context = null; this.current = null; this.snapshot = null;
    if (c) await c.close().catch(() => {});
  }

  /**
   * Recovery fallback: relaunch the browser VISIBLE (headless: false) in the
   * SAME persistent profile, so logins/cookies survive. Used when a headless
   * launch fails or a page shows a human check that only a visible window can
   * pass (the user solves it; the agent never does). The profile dir is
   * unchanged, so auth survives the restart.
   */
  async restartVisible() {
    await this.close();
    this.settings = { ...this.settings, headless: false };
    await this.start();
    return { restarted: true, headless: false, profileDir: profileDir() };
  }
}
