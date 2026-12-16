// (214) Multi-user foundation: the user store.
//
// One JSON file (<workspace>/.puter-agent/users.json, 0600) holds everything
// the web panel manages: registered users (Google identity + linked Telegram
// chat id), the allowlist, the cap (owner-editable from the dashboard, env
// PUTER_MAX_USERS only seeds the default), one-time Telegram-link codes and
// web sessions. No secrets beyond OAuth state and session ids.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// (240) Per-member policy (his 3:21:41): the owner sets, per member, daily and
// monthly message quotas, an hourly request cap, a daily token cap, a per-member
// rate limit, which pool entries (models/keys) the member may use, and which
// tool families are allowed. Null/empty = inherit the global default / allow all.
export const POLICY_FEATURES = ['files', 'reminders', 'webSearch', 'devices', 'docs', 'memory'];

export const DEFAULT_POLICY = {
  monthlyLimit: null, requestsPerHour: null, tokensPerDay: null, ratePerMin: null,
  diskMb: 50, // (250) per-member disk quota, MB
  models: [], // pool entry ids; empty = any enabled entry
  features: { files: true, reminders: true, webSearch: true, devices: true, docs: true, memory: true },
};

export function normalizePolicy(p = {}) {
  const num = (v, hi) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), hi) : null; };
  const features = { ...DEFAULT_POLICY.features };
  for (const f of POLICY_FEATURES) if (f in (p.features ?? {})) features[f] = !!p.features[f];
  return {
    monthlyLimit: num(p.monthlyLimit, 1000000),
    requestsPerHour: num(p.requestsPerHour, 10000),
    tokensPerDay: num(p.tokensPerDay, 100000000),
    ratePerMin: num(p.ratePerMin, 120),
    diskMb: 'diskMb' in p ? (num(p.diskMb, 1024) ?? 50) : 50,
    models: Array.isArray(p.models) ? [...new Set(p.models.map((x) => String(x)).filter((x) => /^[\w-]+$/.test(x)))].slice(0, 50) : [],
    features,
  };
}

export class UserStore {
  constructor(workspace) {
    this.file = path.join(workspace, '.puter-agent', 'users.json');
    this.state = null;
  }

  _load() {
    if (this.state) return;
    this.state = { users: [], allowlist: [], maxUsers: Number(process.env.PUTER_MAX_USERS) || 10, linkCodes: [], sessions: [], activity: [], settings: {} };
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.state = { ...this.state, ...j };
    } catch { /* first run */ }
    // (271) One-time migration of the old in-file activity lines to the JSONL log.
    try {
      if (!fs.existsSync(this.activityFile) && (this.state.activity ?? []).length) {
        fs.mkdirSync(path.dirname(this.activityFile), { recursive: true });
        fs.writeFileSync(this.activityFile, this.state.activity.map((l) => { const i = String(l).indexOf(' '); const ts = String(l).slice(0, i), msg = String(l).slice(i + 1); return JSON.stringify({ ts, type: UserStore.activityType(msg), who: (msg.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/) || [''])[0].toLowerCase(), msg: msg.slice(0, 300) }); }).join('\n') + '\n', { mode: 0o600 });
      }
    } catch { /* best effort */ }
    // (268) The panel value is authoritative: nothing re-seeds the allowlist
    // (an empty list means everyone may register; the owner is always allowed
    // by isOwner in registerGoogle, so he needs no entry).
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // (228) The cap is the owner's choice with NO ceiling (his 2:52:06): any
  // positive number is accepted as-is; empty/0 means unlimited (null).
  get maxUsers() { this._load(); return this.state.maxUsers; }
  setMaxUsers(n) {
    this._load();
    const v = Number(n);
    this.state.maxUsers = Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
    this._save();
  }

  get allowlist() { this._load(); return [...this.state.allowlist]; }
  setAllowlist(emails) {
    this._load();
    const list = [...new Set((emails ?? []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
    this.state.allowlist = list; // (268) empty stays empty = open to everyone (within the cap)
    this._save();
  }

  isOwner(email) { return String(email ?? '').trim().toLowerCase() === String(process.env.OWNER_GOOGLE_EMAIL ?? '').trim().toLowerCase(); }

  users() {
    this._load();
    const today = new Date().toISOString().slice(0, 10);
    return this.state.users.map((u) => ({
      id: u.id, email: u.email, name: u.name, telegramChatId: u.telegramChatId ?? null, appOnly: !!u.appOnly, createdAt: u.createdAt,
      banned: !!u.banned, dailyLimit: u.dailyLimit ?? null, country: u.country ?? '',
      messages: u.messages ?? 0, tasks: u.tasks ?? 0,
      today: u.day === today ? (u.dayCount ?? 0) : 0,
      monthCount: u.month === today.slice(0, 7) ? (u.monthCount ?? 0) : 0,
      dayTokens: u.day === today ? (u.dayTokens ?? 0) : 0,
      policy: { ...DEFAULT_POLICY, ...normalizePolicy(u.policy ?? {}) },
      lastActivityAt: u.lastActivityAt ?? null,
    }));
  }

  /** (240) Read a member's merged policy. */
  getPolicy(id) {
    const u = this._byId(id);
    if (!u) return null;
    return { ...DEFAULT_POLICY, ...normalizePolicy(u.policy ?? {}) };
  }

  /** (240) Replace a member's policy (owner panel). */
  setPolicy(id, patch = {}) {
    const u = this._byId(id);
    if (!u) return { ok: false, reason: 'not_found' };
    u.policy = normalizePolicy(patch);
    this.log(`policy ${u.email}: monthly=${u.policy.monthlyLimit ?? '-'} hourly=${u.policy.requestsPerHour ?? '-'} tokens=${u.policy.tokensPerDay ?? '-'} rate=${u.policy.ratePerMin ?? '-'} models=${u.policy.models.length || 'all'} features=${POLICY_FEATURES.filter((f) => !u.policy.features[f]).join(',') || 'all'}`);
    this._save();
    return { ok: true };
  }

  /** (240) The policy + live counters for a Telegram chat, or null when unlinked. */
  policyForTelegram(chatId) {
    this._load();
    const user = this.state.users.find((x) => x.telegramChatId === String(chatId));
    if (!user) return null;
    const today = new Date().toISOString().slice(0, 10);
    return {
      userId: user.id,
      dailyLimit: user.dailyLimit ?? null,
      today: user.day === today ? (user.dayCount ?? 0) : 0,
      monthCount: user.month === today.slice(0, 7) ? (user.monthCount ?? 0) : 0,
      dayTokens: user.day === today ? (user.dayTokens ?? 0) : 0,
      policy: { ...DEFAULT_POLICY, ...normalizePolicy(user.policy ?? {}) },
    };
  }

  /** (240) Add tokens used by a finished run to the member's daily counter. */
  recordTokens(chatId, tokens) {
    const n = Number(tokens);
    if (!Number.isFinite(n) || n <= 0) return;
    this._load();
    const user = this.state.users.find((x) => x.telegramChatId === String(chatId));
    if (!user) return;
    const today = new Date().toISOString().slice(0, 10);
    if (user.day !== today) { user.day = today; user.dayCount = 0; user.dayTokens = 0; }
    user.dayTokens = (user.dayTokens ?? 0) + Math.floor(n);
    this._save();
  }

  // (217) Member management.
  _byId(id) { this._load(); return this.state.users.find((x) => x.id === id) ?? null; }

  setBanned(id, banned = true) {
    const u = this._byId(id);
    if (!u || this.isOwner(u.email)) return { ok: false, reason: 'owner' };
    u.banned = !!banned;
    if (banned) this.state.sessions = this.state.sessions.filter((s) => s.userId !== u.id); // kill his web session now
    this.log(`${banned ? 'banned' : 'unbanned'} ${u.email}`);
    this._save();
    return { ok: true };
  }

  removeUser(id) {
    const u = this._byId(id);
    if (!u || this.isOwner(u.email)) return { ok: false, reason: 'owner' };
    this.state.users = this.state.users.filter((x) => x.id !== id);
    this.state.sessions = this.state.sessions.filter((s) => s.userId !== id);
    this.state.linkCodes = this.state.linkCodes.filter((c) => c.userId !== id);
    this.log(`removed ${u.email}`);
    this._save();
    return { ok: true };
  }

  setCountry(id, country) {
    const u = this._byId(id);
    if (!u) return { ok: false };
    u.country = String(country ?? '').trim().slice(0, 60);
    this._save();
    return { ok: true };
  }

  setDailyLimit(id, n) {
    const u = this._byId(id);
    if (!u) return { ok: false, reason: 'not_found' };
    const v = Number(n);
    u.dailyLimit = Number.isFinite(v) && v > 0 ? Math.min(v, 100000) : null;
    this.log(`limit ${u.email} = ${u.dailyLimit ?? 'none'}/day`);
    this._save();
    return { ok: true };
  }

  /** Count one Telegram message; returns the user view or null. */
  touchByTelegram(chatId, { task = false } = {}) {
    this._load();
    const user = this.state.users.find((x) => x.telegramChatId === String(chatId));
    if (!user) return null;
    const today = new Date().toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    if (user.day !== today) { user.day = today; user.dayCount = 0; user.dayTokens = 0; }
    if (user.month !== month) { user.month = month; user.monthCount = 0; }
    user.dayCount = (user.dayCount ?? 0) + 1;
    user.monthCount = (user.monthCount ?? 0) + 1;
    user.messages = (user.messages ?? 0) + 1;
    if (task) user.tasks = (user.tasks ?? 0) + 1;
    user.lastActivityAt = new Date().toISOString();
    this._save();
    return { banned: !!user.banned, dailyLimit: user.dailyLimit ?? null, today: user.dayCount, monthCount: user.monthCount };
  }

  isBannedChat(chatId) {
    this._load();
    const u = this.state.users.find((x) => x.telegramChatId === String(chatId));
    return !!u?.banned;
  }

  /** Register a Google sign-in. Returns { ok, user?, reason? }. */
  registerGoogle({ sub, email, name }) {
    this._load();
    email = String(email ?? '').trim().toLowerCase();
    if (!sub || !email) return { ok: false, reason: 'bad_profile' };
    const existing = this.state.users.find((u) => u.sub === sub || u.email === email);
    if (existing) { this.log(`login ${email}`); return { ok: true, user: existing }; }
    const allowed = this.state.allowlist.length === 0 || this.state.allowlist.includes(email) || this.isOwner(email);
    if (!allowed) { this.log(`rejected ${email} (not allowlisted)`); return { ok: false, reason: 'not_allowlisted' }; }
    if (this.state.maxUsers != null && this.state.users.length >= this.state.maxUsers) { this.log(`rejected ${email} (cap ${this.state.maxUsers})`); return { ok: false, reason: 'cap_reached' }; }
    const user = { id: `u_${crypto.randomBytes(6).toString('hex')}`, sub, email, name: String(name ?? ''), telegramChatId: null, createdAt: new Date().toISOString() };
    this.state.users.push(user);
    // (233, his 2:56:00) His private sandbox exists from the moment he
    // registers — pending/<id> now, renamed to <chatId> when Telegram links.
    try { fs.mkdirSync(path.join(path.dirname(path.dirname(this.file)), 'users', 'pending', user.id), { recursive: true }); } catch { /* dir is best-effort */ }
    this.log(`registered ${email}`);
    this._save();
    return { ok: true, user };
  }

  /** One-time Telegram-link code for a signed-in user (10 min TTL). */
  // ----- Member device pairing (234, his 3:00:29): a member pairs his OWN PC
  // client / phone bridge with a short code; the device serves that member
  // only, never the owner, never another member.
  mintDeviceCode(userId, kind) { // kind: 'pc' | 'phone'
    this._load(); // (266) never touch state before it is loaded (restart race)
    const user = this._byId(userId);
    if (!user) throw new Error('Unknown user.');
    if (!['pc', 'phone'].includes(kind)) throw new Error('kind must be pc or phone');
    const code = 'D-' + crypto.randomBytes(3).toString('hex').toUpperCase().replace(/[O0I1]/g, '9');
    this.state.deviceCodes = (this.state.deviceCodes || []).filter((c) => c.expiresAt > Date.now() && !(c.userId === userId && c.kind === kind));
    this.state.deviceCodes.push({ code, userId, kind, expiresAt: Date.now() + 75e3 });
    this._save();
    return { code, expiresAt: Date.now() + 75e3 };
  }

  /** Pair a device with a code. Returns { userId, kind, deviceId } or null. */
  pairDevice(code, deviceId, meta = {}) {
    this._load(); // (266) never touch state before it is loaded (restart race)
    const entry = (this.state.deviceCodes || []).find((c) => c.code === String(code || '').toUpperCase());
    if (!entry || entry.expiresAt < Date.now()) return null;
    this.state.deviceCodes = this.state.deviceCodes.filter((c) => c.code !== entry.code);
    const user = this._byId(entry.userId);
    if (!user) return null;
    user.devices = (user.devices || []).filter((d) => d.deviceId !== deviceId);
    user.devices.push({ deviceId, kind: entry.kind, pairedAt: new Date().toISOString(), name: String(meta.name || '').slice(0, 60) });
    this._save();
    return { userId: entry.userId, kind: entry.kind, deviceId };
  }

  unpairDevice(userId, deviceId) {
    this._load(); // (266) never touch state before it is loaded (restart race)
    const user = this._byId(userId);
    if (!user) return false;
    const before = (user.devices || []).length;
    user.devices = (user.devices || []).filter((d) => d.deviceId !== deviceId);
    this._save();
    return user.devices.length !== before;
  }

  /** Devices of the member a Telegram chat belongs to (never the owner's). */
  devicesForTelegram(chatId) {
    this._load(); // (266) never touch state before it is loaded (restart race)
    const user = this.byTelegram(String(chatId));
    return user ? (user.devices || []) : [];
  }

  /** (277) Telegram is optional: a member who never links it gets an internal app-only chat id (not a real Telegram id), so the bot,
   *  his files and his quota work the same. If he links Telegram later, bindTelegram moves his folder to the real id. */
  ensureAppChat(userId) {
    this._load();
    const u = this.state.users.find((x) => x.id === userId);
    if (!u) return null;
    if (u.telegramChatId) return u.telegramChatId;
    let id; do { id = String(7000000000000 + crypto.randomInt(0, 1e12)); } while (this.state.users.some((x) => x.telegramChatId === id));
    u.telegramChatId = id; u.appOnly = true;
    try {
      const ws = path.dirname(path.dirname(this.file));
      const pending = path.join(ws, 'users', 'pending', u.id), target = path.join(ws, 'users', id);
      if (fs.existsSync(pending) && !fs.existsSync(target)) fs.renameSync(pending, target);
      fs.mkdirSync(target, { recursive: true });
    } catch { /* best-effort */ }
    this.log(`app-only chat for ${u.email}`);
    this._save();
    return id;
  }

  mintLinkCode(userId) {
    this._load();
    const code = crypto.randomBytes(4).toString('hex').toUpperCase(); // 8 chars, speakable
    this.state.linkCodes = this.state.linkCodes.filter((c) => c.expiresAt > Date.now() && c.userId !== userId);
    this.state.linkCodes.push({ code, userId, expiresAt: Date.now() + 10 * 60e3 });
    this._save();
    return code;
  }

  /** The bot eats a /start CODE: bind that Telegram chat to the code's user. */
  bindTelegram(code, chatId) {
    this._load();
    const c = this.state.linkCodes.find((x) => x.code === String(code ?? '').trim().toUpperCase());
    if (!c || c.expiresAt < Date.now()) return { ok: false, reason: 'bad_code' };
    const user = this.state.users.find((u) => u.id === c.userId);
    if (!user) return { ok: false, reason: 'bad_code' };
    const oldId = user.appOnly ? user.telegramChatId : null;
    user.telegramChatId = String(chatId); delete user.appOnly;
    if (oldId) { try { const ws = path.dirname(path.dirname(this.file)); const from = path.join(ws, 'users', oldId), to = path.join(ws, 'users', String(chatId)); if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to); } catch { /* best-effort */ } }
    this.state.linkCodes = this.state.linkCodes.filter((x) => x.code !== c.code);
    // (233) The pending sandbox becomes his chat-id tree on link.
    try {
      const ws = path.dirname(path.dirname(this.file));
      const pending = path.join(ws, 'users', 'pending', user.id);
      const target = path.join(ws, 'users', String(chatId));
      if (fs.existsSync(pending) && !fs.existsSync(target)) fs.renameSync(pending, target);
      fs.mkdirSync(target, { recursive: true });
    } catch { /* best-effort */ }
    this.log(`linked ${user.email} -> tg ${chatId}`);
    this._save();
    return { ok: true, user };
  }

  userByTelegram(chatId) { this._load(); return this.state.users.find((u) => u.telegramChatId === String(chatId)) ?? null; }

  /** Web session cookie (30d). */
  mintSession(userId) {
    this._load();
    const token = crypto.randomBytes(24).toString('base64url');
    this.state.sessions = this.state.sessions.filter((s) => s.expiresAt > Date.now());
    this.state.sessions.push({ token, userId, expiresAt: Date.now() + 30 * 24 * 3600e3 });
    this._save();
    return token;
  }

  dropSession(token) {
    this._load();
    this.state.sessions = this.state.sessions.filter((s) => s.token !== token);
    this._save();
  }

  userBySession(token) {
    this._load();
    const s = this.state.sessions.find((x) => x.token === token && x.expiresAt > Date.now());
    return s ? this.state.users.find((u) => u.id === s.userId) ?? null : null;
  }

  // (271) Activity log: append-only JSONL beside users.json, rotated at 4 MB
  // (current + one previous file = 8 MB max, roughly 60k rows). users.json keeps
  // only the last 20 lines for the dashboard, so it stays small and fast.
  get activityFile() { return path.join(path.dirname(this.file), 'activity.jsonl'); }
  static activityType(line) {
    const w = String(line).trim().split(/\s+/)[0].toLowerCase();
    if (['login', 'registered', 'rejected', 'banned', 'unbanned', 'removed', 'limit', 'policy', 'linked'].includes(w)) return w;
    if (w === 'admin:') return 'admin';
    return 'other';
  }

  log(line) {
    this._load();
    const ts = new Date().toISOString();
    this.state.activity.push(`${ts} ${line}`);
    if (this.state.activity.length > 20) this.state.activity = this.state.activity.slice(-20);
    try {
      const f = this.activityFile;
      fs.mkdirSync(path.dirname(f), { recursive: true });
      try { if (fs.statSync(f).size > 4 * 1024 * 1024) fs.renameSync(f, f + '.1'); } catch { /* none yet */ }
      const who = (String(line).match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/) || [''])[0].toLowerCase();
      fs.appendFileSync(f, JSON.stringify({ ts, type: UserStore.activityType(line), who, msg: String(line).slice(0, 300) }) + '\n', { mode: 0o600 });
    } catch { /* logging must never break the request */ }
    this._save();
  }

  activity() { this._load(); return [...this.state.activity].reverse(); }

  /** Server-side filtered, paginated read (newest first). */
  queryActivity({ page = 1, per = 50, q = '', member = '', type = '', from = '', to = '' } = {}) {
    this._load();
    const rows = [];
    for (const f of [this.activityFile + '.1', this.activityFile]) {
      let txt = ''; try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
      for (const l of txt.split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch { /* skip bad line */ } }
    }
    q = String(q).trim().toLowerCase(); member = String(member).trim().toLowerCase();
    const out = rows.filter((r) => (!type || r.type === type) && (!member || r.who === member)
      && (!from || r.ts.slice(0, 10) >= from) && (!to || r.ts.slice(0, 10) <= to)
      && (!q || (r.msg + ' ' + r.who).toLowerCase().includes(q))).reverse();
    per = Math.min(Math.max(Number(per) || 50, 10), 200);
    const pages = Math.max(1, Math.ceil(out.length / per));
    page = Math.min(Math.max(Number(page) || 1, 1), pages);
    return { rows: out.slice((page - 1) * per, page * per), total: out.length, pages, page, per };
  }

  // (220) Owner-editable bot limits, from the panel. Env stays the fallback.
  getLimits() {
    this._load();
    return {
      ratePerMin: this.state.settings.ratePerMin ?? (Number(process.env.PUTER_RATE_PER_MIN) || 8),
      maxTasksPerUser: this.state.settings.maxTasksPerUser ?? (Number(process.env.PUTER_MAX_TASKS_PER_USER) || 2),
    };
  }

  setLimits({ ratePerMin, maxTasksPerUser }) {
    this._load();
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || lo));
    this.state.settings.ratePerMin = clamp(ratePerMin, 1, 120);
    this.state.settings.maxTasksPerUser = clamp(maxTasksPerUser, 1, 10);
    this.log(`admin: limits rate=${this.state.settings.ratePerMin}/min tasks=${this.state.settings.maxTasksPerUser}`);
    this._save();
  }
}
