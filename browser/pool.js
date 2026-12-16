// (275) Per-member browsers. Each member (Telegram chat id) gets his OWN persistent profile folder
// (<workspace>/users/<chatId>/.browser-profile) and his own browser process, so cookies/logins never
// mix. Browsers start on demand, close when idle, and a global cap keeps RAM inside the server
// (~450 MB each measured; default cap 2). The owner keeps the classic profile.
import path from 'node:path';
import { BrowserSession, profileDir } from './session.js';
import { ToolError } from '../utils/errors.js';

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

export class BrowserPool {
  constructor({ max = num(process.env.PUTER_BROWSER_MAX, 2), idleMs = num(process.env.PUTER_BROWSER_IDLE_S, 180) * 1000, minHoldMs = 20000, settings = {}, loader = null } = {}) {
    this.max = max; this.idleMs = idleMs; this.minHoldMs = minHoldMs;
    this.settings = settings; this.loader = loader;
    this.entries = new Map(); // key -> BrowserSession
    this.timer = null;
  }

  configure({ settings, max, idleMs } = {}) {
    if (settings) this.settings = settings;
    if (max) this.max = max;
    if (idleMs) this.idleMs = idleMs;
  }

  /** Member roots live in <workspace>/users/<chatId>; anything else is the owner. */
  static isMemberRoot(root) { return !!root && path.basename(path.dirname(path.resolve(String(root)))) === 'users'; }
  profileFor(root) { return BrowserPool.isMemberRoot(root) ? path.join(path.resolve(root), '.browser-profile') : profileDir(); }
  keyFor(root) { return BrowserPool.isMemberRoot(root) ? path.resolve(root) : 'owner'; }

  forRoot(root, settings = null) {
    const key = this.keyFor(root);
    let s = this.entries.get(key);
    if (!s) {
      s = new BrowserSession({ settings: settings ?? this.settings, loader: this.loader, profile: this.profileFor(root), gate: () => this.admit(key) });
      s.poolKey = key;
      this.entries.set(key, s);
      this.#arm();
    }
    return s;
  }

  peek(root) { return this.entries.get(this.keyFor(root)) ?? null; }
  running() { return [...this.entries.values()].filter((s) => s.context); }

  /** Called by a session right before it launches a browser: make room or refuse politely. */
  async admit(key) {
    for (;;) {
      const run = this.running().filter((s) => s.poolKey !== key);
      if (run.length < this.max) return;
      const now = Date.now();
      const idle = run.filter((s) => now - (s.lastUsed ?? 0) >= this.minHoldMs).sort((a, b) => (a.lastUsed ?? 0) - (b.lastUsed ?? 0));
      if (!idle.length) throw new ToolError('BROWSER_BUSY: all browser slots are in use right now. Tell the user in one short line to try again in a minute.');
      await idle[0].close();
    }
  }

  async sweep(now = Date.now()) {
    for (const s of this.running()) {
      if (now - (s.lastUsed ?? 0) > this.idleMs && now >= (s.holdUntil ?? 0)) await s.close().catch(() => {});
      else await s.saveSessionCookies().catch(() => {}); // snapshot while running, in case the process dies
    }
    if (!this.running().length && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  #arm() {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep().catch(() => {}), Math.min(30000, Math.max(1000, Math.floor(this.idleMs / 2))));
    this.timer.unref?.();
  }

  async closeAll() { for (const s of this.entries.values()) await s.close().catch(() => {}); }
}

export const browserPool = new BrowserPool();
