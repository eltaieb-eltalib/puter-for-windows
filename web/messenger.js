// (277) Puter messenger, phase 1: accounts (existing members), contacts, 1:1 chats, receipts, typing,
// and agent drafts that only leave after the user's confirm.
// END-TO-END ENCRYPTED: the phones hold the keys (NaCl box: Curve25519 + XSalsa20-Poly1305, via tweetnacl).
// This server only stores and relays opaque ciphertext + nonce. It never sees message text, so it has no
// message search; search runs on the phone. Public keys live here so contacts can find each other.
// One SQLite file (vendored sql.js WASM, Node 20 safe) inside the existing web server: ~10-20 MB RAM, ~0.3 KB/message.
// Events are rows (seq per user) so a long-poll client never misses anything.

import { DatabaseSync } from './sqlite.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { wsFrame, wsParser, wsAccept } from './ws.js';

export const LIMITS = { blobMax: 26 * 1048576, blobUserCap: 250 * 1048576, blobGlobalCap: 1024 * 1048576, blobKeepDays: 30, maxUpload: 20 * 1048576, maxDownload: 45 * 1048576, maxText: 4000, maxCt: 12000, perMin: 30, codeTtlMs: 10 * 60e3, deleteAllMs: 48 * 3600e3, draftTtlMs: 10 * 60e3, eventKeepMs: 7 * 24 * 3600e3, msgKeepDays: 90 };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const MIME = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', doc: 'application/msword', txt: 'text/plain', md: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', zip: 'application/zip', apk: 'application/vnd.android.package-archive', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm' };
export const mimeOf = (name) => MIME[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';
export class MsgError extends Error { constructor(code, msg, status = 400) { super(msg || code); this.code = code; this.status = status; } }

import { installGroups, GROUP_MAX } from './groups.js';
import { installStatus } from './status.js';
export class Messenger {
  /** @param {string} file sqlite path  @param {{users:()=>Array<{id:string,name?:string,email?:string}>}} dir  member directory */
  constructor(file, dir) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    if (file !== ':memory:') { try { fs.chmodSync(file, 0o600); } catch { /* ignore */ } }
    this.dir = dir;
    this.codes = new Map(); // login code -> {userId, exp}
    this.agentBridge = null;
    this.appCids = new Map(); // userId -> cid of his latest app message to the assistant
    this.blobDir = file === ':memory:' ? null : path.join(path.dirname(file), 'messenger-blobs');
    this.fileRoot = null; // (userId) => directory where this member's agent works (uploads land in <root>/uploads)
    this.fileCap = null; // (userId) => max total bytes of that directory, or 0 for none
    this.waiters = new Map(); // userId -> Set<fn>
    this.subs = new Map(); // userId -> Set<fn(event)> live WebSocket connections
    this.typing = new Map(); // `${from}>${to}` -> ts
    this.rate = new Map();
    this.urate = new Map(); // userId -> [ts] username set attempts
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS profile(user_id TEXT PRIMARY KEY, code TEXT UNIQUE, pub TEXT);
      CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY, user_id TEXT, created INTEGER, device TEXT);
      CREATE TABLE IF NOT EXISTS contacts(user_id TEXT, peer_id TEXT, status TEXT, blocked INTEGER DEFAULT 0, muted INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, PRIMARY KEY(user_id, peer_id));
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT, recipient TEXT, text TEXT, nonce TEXT, reply_to INTEGER, ts INTEGER, delivered INTEGER, read INTEGER, deleted_all INTEGER DEFAULT 0, via TEXT);
      CREATE INDEX IF NOT EXISTS m_pair ON messages(sender, recipient, id);
      CREATE INDEX IF NOT EXISTS m_rec ON messages(recipient, id);
      CREATE TABLE IF NOT EXISTS hidden(user_id TEXT, msg_id INTEGER, PRIMARY KEY(user_id, msg_id));
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, type TEXT, data TEXT, ts INTEGER);
      CREATE INDEX IF NOT EXISTS e_u ON events(user_id, seq);
      CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY, user_id TEXT, peer_id TEXT, text TEXT, created INTEGER, status TEXT);
      CREATE TABLE IF NOT EXISTS files(fid TEXT PRIMARY KEY, user_id TEXT, path TEXT, name TEXT, size INTEGER, mime TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY, owner TEXT, path TEXT, size INTEGER, created INTEGER);
      CREATE TABLE IF NOT EXISTS reactions(msg_id INTEGER, user_id TEXT, emoji TEXT, ts INTEGER, PRIMARY KEY(msg_id, user_id));
      CREATE TABLE IF NOT EXISTS stars(user_id TEXT, peer TEXT, ref TEXT, ts INTEGER, PRIMARY KEY(user_id, peer, ref));
      CREATE TABLE IF NOT EXISTS blob_access(blob_id TEXT, user_id TEXT, PRIMARY KEY(blob_id, user_id));
      CREATE TABLE IF NOT EXISTS audit(ts INTEGER, user_id TEXT, action TEXT, peer_id TEXT);
      CREATE TABLE IF NOT EXISTS usernames(username TEXT PRIMARY KEY, user_id TEXT UNIQUE, created INTEGER, updated INTEGER);
    `);
    for (const c of ['about TEXT', 'photo TEXT', 'display_name TEXT', "p_seen TEXT DEFAULT 'contacts'", "p_photo TEXT DEFAULT 'everyone'", "p_about TEXT DEFAULT 'everyone'", 'rr INTEGER DEFAULT 1', 'last_seen INTEGER', 'caps INTEGER DEFAULT 0']) { try { this.db.exec(`ALTER TABLE profile ADD COLUMN ${c}`); } catch { /* exists */ } }
    try { this.db.exec('ALTER TABLE blobs ADD COLUMN strict INTEGER DEFAULT 0'); } catch { /* exists */ }
    try { this.db.exec('ALTER TABLE profile ADD COLUMN u_hidden INTEGER DEFAULT 0'); } catch { /* exists */ }
    this._gInit();
    this._sInit();
    try { this.db.exec('ALTER TABLE messages ADD COLUMN pinned INTEGER DEFAULT 0'); } catch { /* has it */ }
  }
  close() { try { this.db.close(); } catch { /* closed */ } }

  // ---- members / accounts ----
  member(id) { return (this.dir.users() || []).find((u) => u.id === id) || null; }
  _caps(id) { const r = this.db.prepare('SELECT caps FROM profile WHERE user_id=?').get(id); return r ? r.caps || 0 : 0; }
  /** Client capability level (2 = encrypted reactions/group names, strict blobs). Old clients never call this and stay 0. */
  setCaps(userId, v) { this._prof(userId); this.db.prepare('UPDATE profile SET caps=? WHERE user_id=?').run(Math.min(9, Math.max(0, +v || 0)), userId); return { ok: true }; }
  name(id) {
    const m = this.member(id); if (!m) return id;
    let dn = null; try { dn = this.db.prepare('SELECT display_name FROM profile WHERE user_id=?').get(id)?.display_name; } catch { /* ignore */ }
    return dn || m.name || (m.email || '').split('@')[0] || id;
  }

  // ---- profile, privacy, last seen (P1b) ----
  _prof(userId) { this.myCode(userId); return this.db.prepare('SELECT * FROM profile WHERE user_id=?').get(userId); }
  myProfile(userId) {
    const r = this._prof(userId);
    return { id: userId, name: this.name(userId), about: r.about || '', photo: r.photo || null, username: this.usernameOf(userId), privacy: { seen: r.p_seen || 'contacts', photo: r.p_photo || 'everyone', about: r.p_about || 'everyone', hide_username: r.u_hidden === 1, receipts: r.rr !== 0 } };
  }
  setProfile(userId, b = {}) {
    this._prof(userId);
    if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 40); this.db.prepare('UPDATE profile SET display_name=? WHERE user_id=?').run(n || null, userId); }
    if (b.about !== undefined) this.db.prepare('UPDATE profile SET about=? WHERE user_id=?').run(String(b.about).trim().slice(0, 140), userId);
    if (b.photo !== undefined) {
      let ph = b.photo ? String(b.photo) : null;
      if (ph) {
        if (ph.length > 90000 || !/^[A-Za-z0-9+/=]+$/.test(ph)) throw new MsgError('bad_photo', 'الصورة غير صالحة أو كبيرة');
        const head = Buffer.from(ph.slice(0, 8), 'base64'); if (!(head[0] === 0xff && head[1] === 0xd8)) throw new MsgError('bad_photo', 'لازم تكون صورة JPEG');
      }
      this.db.prepare('UPDATE profile SET photo=? WHERE user_id=?').run(ph, userId);
    }
    for (const c of this._accepted(userId)) this._event(c, 'profile', { peer: userId });
    return this.myProfile(userId);
  }
  _accepted(userId) { return this.db.prepare("SELECT peer_id FROM contacts WHERE user_id=? AND status='accepted'").all(userId).map((r) => r.peer_id); }
  setPrivacy(userId, b = {}) {
    this._prof(userId); const ok = ['everyone', 'contacts', 'nobody'];
    for (const [k, col] of [['seen', 'p_seen'], ['photo', 'p_photo'], ['about', 'p_about']]) if (b[k] !== undefined) { if (!ok.includes(b[k])) throw new MsgError('bad_value', 'قيمة غير صالحة'); this.db.prepare(`UPDATE profile SET ${col}=? WHERE user_id=?`).run(b[k], userId); }
    if (b.receipts !== undefined) this.db.prepare('UPDATE profile SET rr=? WHERE user_id=?').run(b.receipts ? 1 : 0, userId);
    if (b.hide_username !== undefined) this.db.prepare('UPDATE profile SET u_hidden=? WHERE user_id=?').run(b.hide_username ? 1 : 0, userId);
    return this.myProfile(userId);
  }
  _rr(userId) { return this.db.prepare('SELECT rr FROM profile WHERE user_id=?').get(userId)?.rr !== 0; }

  // ---- usernames (Telegram rules: 5-32 chars, a-z 0-9 _, starts with a letter) ----
  static UNAME = /^[a-z][a-z0-9_]{3,31}$/;
  static RESERVED = new Set(['admin', 'administrator', 'support', 'help', 'system', 'puter', 'bot', 'root', 'info', 'contact', 'official', 'security', 'settings', 'setting', 'api', 'www', 'mail', 'email', 'null', 'undefined', 'group', 'channel', 'messenger', 'telegram', 'whatsapp', 'login', 'signup', 'register', 'moderator', 'staff', 'team', 'about', 'privacy', 'terms']);
  usernameOf(userId) { const r = this.db.prepare('SELECT username FROM usernames WHERE user_id=?').get(userId); return r ? r.username : null; }
  /** null when `u` is free for `forUser`, else a reason code: invalid | reserved | taken. */
  usernameProblem(u, forUser = null) {
    u = String(u || '').trim().toLowerCase().replace(/^@/, '');
    if (!Messenger.UNAME.test(u)) return 'invalid';
    if (Messenger.RESERVED.has(u)) return 'reserved';
    const r = this.db.prepare('SELECT user_id FROM usernames WHERE username=?').get(u);
    return r && r.user_id !== forUser ? 'taken' : null;
  }
  _urateOk(userId) { const now = Date.now(); const arr = (this.urate.get(userId) || []).filter((t) => now - t < 24 * 3600e3); if (arr.length >= 5) return false; arr.push(now); this.urate.set(userId, arr); return true; }
  /** Set/change the caller's username (empty removes it). Changes are rate-limited; removal is free. */
  setUsername(userId, u) {
    u = String(u || '').trim().toLowerCase().replace(/^@/, '');
    if (!u) { this.db.prepare('DELETE FROM usernames WHERE user_id=?').run(userId); for (const c of this._accepted(userId)) this._event(c, 'profile', { peer: userId }); return { username: null }; }
    if (!this._urateOk(userId)) throw new MsgError('rate', 'غيّرت اليوزرنيم مرات كتيرة اليوم، جرّب بكرة', 429);
    const p = this.usernameProblem(u, userId);
    if (p === 'invalid') throw new MsgError('invalid', 'اليوزرنيم من 5 إلى 32: حروف إنجليزية صغيرة وأرقام و _ ويبدأ بحرف');
    if (p === 'reserved') throw new MsgError('reserved', 'اليوزرنيم ده محجوز من النظام');
    if (p === 'taken') throw new MsgError('taken', 'اليوزرنيم ده محجوز، جرّب غيره', 409);
    if (this.usernameOf(userId) === u) return { username: u };
    this.db.prepare('INSERT INTO usernames(username, user_id, created, updated) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET username=excluded.username, updated=excluded.updated').run(u, userId, Date.now(), Date.now());
    for (const c of this._accepted(userId)) this._event(c, 'profile', { peer: userId });
    return { username: u };
  }
  /** Exact username lookup. A hidden user is visible only to himself and his accepted contacts. */
  lookupUsername(requester, u) {
    u = String(u || '').trim().toLowerCase().replace(/^@/, '');
    const r = this.db.prepare('SELECT user_id, username FROM usernames WHERE username=?').get(u);
    if (!r || !this.member(r.user_id)) throw new MsgError('not_found', 'ما في عضو بهذا اليوزرنيم', 404);
    const hid = this.db.prepare('SELECT u_hidden FROM profile WHERE user_id=?').get(r.user_id)?.u_hidden === 1;
    if (hid && r.user_id !== requester && !this.isContact(requester, r.user_id)) throw new MsgError('not_found', 'ما في عضو بهذا اليوزرنيم', 404);
    return { id: r.user_id, name: this.name(r.user_id), username: r.username };
  }
  addContactByUsername(userId, u) { return this._addContactUid(userId, this.lookupUsername(userId, u).id); }
  _touchSeen(userId) { try { this._prof(userId); this.db.prepare('UPDATE profile SET last_seen=? WHERE user_id=?').run(Date.now(), userId); } catch { /* ignore */ } }
  /** What `me` may see of a contact: fields hidden by his privacy are absent; if I hide my last seen, I do not see his (like WhatsApp). */
  peerProfile(me, peer) {
    if (this._rel(me, peer)?.status !== 'accepted' && this._rel(peer, me)?.status !== 'accepted') throw new MsgError('not_contact', 'مو من جهات اتصالك', 403);
    const r = this._prof(peer); const mine = this._prof(me);
    const allow = (v) => v !== 'nobody';   // viewers here are always accepted contacts
    const out = { id: peer, name: this.name(peer), caps: this._caps(peer) };
    if (r.u_hidden !== 1) { const pun = this.usernameOf(peer); if (pun) out.username = pun; }
    if (allow(r.p_about || 'everyone')) out.about = r.about || '';
    if (allow(r.p_photo || 'everyone')) out.photo = r.photo || null;
    if (allow(r.p_seen || 'contacts') && allow(mine.p_seen || 'contacts')) { out.online = this.online(peer); out.last_seen = r.last_seen || null; }
    return out;
  }
  myCode(userId) {
    const row = this.db.prepare('SELECT code FROM profile WHERE user_id=?').get(userId);
    if (row) return row.code;
    for (;;) {
      const code = crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 8);
      try { this.db.prepare('INSERT INTO profile(user_id, code) VALUES(?,?)').run(userId, code); return code; } catch { /* collision, retry */ }
    }
  }
  /** One-time code (10 min) the member types in the app; minted from his signed-in panel session. */
  mintLoginCode(userId, challenge = '') {
    if (!this.member(userId)) throw new MsgError('no_user', 'unknown member', 404);
    for (const [c, v] of this.codes) if (v.userId === userId || v.exp < Date.now()) this.codes.delete(c);
    const code = String(crypto.randomInt(0, 1e8)).padStart(8, '0');
    this.codes.set(code, { userId, exp: Date.now() + LIMITS.codeTtlMs, ch: challenge });
    return { code, expiresIn: LIMITS.codeTtlMs / 1000 };
  }
  login(code, device = '', verifier = '') {
    const v = this.codes.get(String(code || '').replace(/\D/g, ''));
    if (!v || v.exp < Date.now()) throw new MsgError('bad_code', 'الكود غلط أو انتهى', 403);
    if (v.ch && crypto.createHash('sha256').update(String(verifier || '')).digest('base64url') !== v.ch) { this.codes.delete(String(code).replace(/\D/g, '')); throw new MsgError('bad_code', 'الكود غلط أو انتهى', 403); }
    this.codes.delete(String(code).replace(/\D/g, ''));
    const token = crypto.randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO tokens(hash, user_id, created, device) VALUES(?,?,?,?)').run(sha(token), v.userId, Date.now(), String(device).slice(0, 60));
    return { token, me: this.me(v.userId) };
  }
  auth(token) {
    if (!token) return null;
    const r = this.db.prepare('SELECT user_id FROM tokens WHERE hash=?').get(sha(token));
    return r && this.member(r.user_id) ? r.user_id : null;
  }
  logout(token) { this.db.prepare('DELETE FROM tokens WHERE hash=?').run(sha(token)); }
  me(userId) { return { id: userId, name: this.name(userId), code: this.myCode(userId), ...this.myProfile(userId) }; }

  // ---- contacts ----
  _rel(a, b) { return this.db.prepare('SELECT * FROM contacts WHERE user_id=? AND peer_id=?').get(a, b); }
  addContact(userId, code) {
    const peer = this.db.prepare('SELECT user_id FROM profile WHERE code=?').get(String(code || '').trim().toUpperCase());
    if (!peer || !this.member(peer.user_id)) throw new MsgError('not_found', 'ما لقيت عضو بهذا الكود', 404);
    return this._addContactUid(userId, peer.user_id);
  }
  /** The pending-request flow for a resolved member id (code path and username path share it). */
  _addContactUid(userId, pid) {
    if (pid === userId) throw new MsgError('self', 'ده حسابك أنت');
    if (this._rel(pid, userId)?.blocked) { /* silent: look like a normal pending request */ return { peer: pid, status: 'pending_out' }; }
    const mine = this._rel(userId, pid), theirs = this._rel(pid, userId);
    if (mine?.status === 'accepted') return { peer: pid, status: 'accepted' };
    if (theirs?.status === 'pending_out') { this._accept(userId, pid); return { peer: pid, status: 'accepted' }; }
    this.db.prepare("INSERT INTO contacts(user_id, peer_id, status) VALUES(?,?, 'pending_out') ON CONFLICT(user_id, peer_id) DO UPDATE SET status='pending_out'").run(userId, pid);
    this.db.prepare("INSERT INTO contacts(user_id, peer_id, status) VALUES(?,?, 'pending_in') ON CONFLICT(user_id, peer_id) DO UPDATE SET status=CASE WHEN status='accepted' THEN status ELSE 'pending_in' END").run(pid, userId);
    this._event(pid, 'contact', { peer: userId, status: 'pending_in', name: this.name(userId) });
    return { peer: pid, status: 'pending_out' };
  }
  _accept(userId, pid) {
    for (const [a, b] of [[userId, pid], [pid, userId]]) {
      this.db.prepare("INSERT INTO contacts(user_id, peer_id, status) VALUES(?,?, 'accepted') ON CONFLICT(user_id, peer_id) DO UPDATE SET status='accepted'").run(a, b);
    }
    this._event(pid, 'contact', { peer: userId, status: 'accepted', name: this.name(userId) });
    this._event(userId, 'contact', { peer: pid, status: 'accepted', name: this.name(pid) });
  }
  acceptContact(userId, pid) {
    if (this._rel(userId, pid)?.status !== 'pending_in') throw new MsgError('no_request', 'ما في طلب', 404);
    this._accept(userId, pid); return { peer: pid, status: 'accepted' };
  }
  setFlag(userId, pid, flag, on) {
    if (!['blocked', 'muted', 'archived'].includes(flag)) throw new MsgError('bad_flag');
    if (!this._rel(userId, pid)) throw new MsgError('not_found', 'جهة الاتصال غير موجودة', 404);
    this.db.prepare(`UPDATE contacts SET ${flag}=? WHERE user_id=? AND peer_id=?`).run(on ? 1 : 0, userId, pid);
    return { peer: pid, [flag]: !!on };
  }
  removeContact(userId, pid) {
    this.db.prepare('DELETE FROM contacts WHERE user_id=? AND peer_id=?').run(userId, pid);
    const t = this._rel(pid, userId); if (t && t.status !== 'accepted') this.db.prepare('DELETE FROM contacts WHERE user_id=? AND peer_id=?').run(pid, userId);
    return { ok: true };
  }
  contacts(userId) {
    return this.db.prepare('SELECT peer_id, status, blocked, muted, archived FROM contacts WHERE user_id=?').all(userId)
      .filter((r) => this.member(r.peer_id)).map((r) => ({ id: r.peer_id, name: this.name(r.peer_id), status: r.status, blocked: !!r.blocked, muted: !!r.muted, archived: !!r.archived, caps: this._caps(r.peer_id), username: this.usernameOf(r.peer_id) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Accepted contacts only (the agent and send use this). */
  isContact(userId, pid) { const a = this._rel(userId, pid), b = this._rel(pid, userId); return a?.status === 'accepted' && b?.status === 'accepted'; }
  findContact(userId, nameQuery) {
    const q = String(nameQuery || '').trim().toLowerCase();
    if (!q) return [];
    return this.contacts(userId).filter((c) => c.status === 'accepted' && !c.blocked && c.name.toLowerCase().includes(q));
  }

  // ---- messages ----
  _rateOk(userId) {
    const now = Date.now(); const arr = (this.rate.get(userId) || []).filter((t) => now - t < 60e3);
    if (arr.length >= LIMITS.perMin) return false;
    arr.push(now); this.rate.set(userId, arr); return true;
  }
  /** payload = {ct, nonce}: base64 NaCl box ciphertext made on the sender's phone. The server cannot read it. */
  send(userId, to, payload, { replyTo = null, via = 'user' } = {}) {
    const ct = String(payload?.ct ?? ''), nonce = String(payload?.nonce ?? '');
    const b64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
    if (!ct) throw new MsgError('empty', 'الرسالة فاضية');
    if (!b64.test(ct) || !b64.test(nonce) || nonce.length < 30 || nonce.length > 36) throw new MsgError('bad_payload', 'رسالة غير مشفرة');
    if (ct.length > LIMITS.maxCt) throw new MsgError('too_long', 'الرسالة طويلة');
    if (!this.isContact(userId, to)) throw new MsgError('not_contact', 'لازم تكونوا جهات اتصال', 403);
    if (!this.getKey(userId) || !this.getKey(to)) throw new MsgError('no_key', 'الطرف الثاني لازم يحدّث التطبيق ويفتح التشفير', 409);
    if (!this._rateOk(userId)) throw new MsgError('rate', 'رسائل كتيرة، استنى شوية', 429);
    if (replyTo != null) {
      const r = this.db.prepare('SELECT sender, recipient FROM messages WHERE id=?').get(replyTo);
      if (!r || ![r.sender, r.recipient].includes(userId) || ![r.sender, r.recipient].includes(to)) replyTo = null;
    }
    const ts = Date.now();
    const info = this.db.prepare('INSERT INTO messages(sender, recipient, text, nonce, reply_to, ts, via) VALUES(?,?,?,?,?,?,?)').run(userId, to, ct, nonce, replyTo, ts, via);
    const id = Number(info.lastInsertRowid);
    const msg = this._pub(this.db.prepare('SELECT * FROM messages WHERE id=?').get(id));
    if (!this._rel(to, userId)?.blocked) this._event(to, 'message', msg); // blocked: stored for the sender only
    this._event(userId, 'message', msg);
    this.db.prepare('INSERT INTO audit(ts, user_id, action, peer_id) VALUES(?,?,?,?)').run(ts, userId, via === 'agent' ? 'send-agent' : 'send', to); // no content in the audit
    return msg;
  }
  // ---- public keys (the phone makes the key pair; only the public half comes here) ----
  setKey(userId, pub, { replace = false } = {}) {
    pub = String(pub || '');
    if (!/^[A-Za-z0-9+/_-]{43,44}={0,1}$/.test(pub)) throw new MsgError('bad_key', 'مفتاح غير صالح');
    this.myCode(userId);
    const cur = this.getKey(userId);
    if (cur && cur !== pub && !replace) throw new MsgError('key_exists', 'في مفتاح مسجل. التغيير بيحتاج تأكيد صريح', 409);
    if (cur === pub) return { pub, changed: false };
    this.db.prepare('UPDATE profile SET pub=? WHERE user_id=?').run(pub, userId);
    if (cur) for (const c of this.contacts(userId).filter((x) => x.status === 'accepted')) this._event(c.id, 'key_changed', { peer: userId, name: this.name(userId) });
    return { pub, changed: !!cur };
  }
  getKey(userId) { return this.db.prepare('SELECT pub FROM profile WHERE user_id=?').get(userId)?.pub || null; }
  /** A contact's public key (accepted or pending relations only: no directory lookup). */
  peerKey(userId, peer) {
    if (!this._rel(userId, peer)) throw new MsgError('not_found', 'جهة الاتصال غير موجودة', 404);
    const pub = this.getKey(peer);
    if (!pub) throw new MsgError('no_key', 'ما عنده تشفير بعد', 404);
    return { id: peer, pub };
  }
  _pub(r) {
    return { id: r.id, from: r.sender, to: r.recipient, ct: r.deleted_all ? '' : r.text, nonce: r.nonce, reply_to: r.reply_to, ts: r.ts, delivered: !!r.delivered, read: !!r.read && this._rr(r.recipient), deleted: !!r.deleted_all, via: r.via, pinned: !!r.pinned, reactions: this.db.prepare('SELECT user_id u, emoji e FROM reactions WHERE msg_id=?').all(r.id).map((x) => ({ user: x.u, emoji: x.e })) };
  }
  messages(userId, peer, { after = 0, before = 0, limit = 50 } = {}) {
    limit = Math.max(1, Math.min(200, +limit || 50));
    const rows = before
      ? this.db.prepare(`SELECT * FROM messages WHERE id<? AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) AND id NOT IN (SELECT msg_id FROM hidden WHERE user_id=?) ORDER BY id DESC LIMIT ?`).all(before, userId, peer, peer, userId, userId, limit).reverse()
      : this.db.prepare(`SELECT * FROM messages WHERE id>? AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) AND id NOT IN (SELECT msg_id FROM hidden WHERE user_id=?) ORDER BY id ASC LIMIT ?`).all(after, userId, peer, peer, userId, userId, limit);
    // fetching marks incoming messages as delivered
    const now = Date.now(); const undelivered = rows.filter((r) => r.recipient === userId && !r.delivered);
    for (const r of undelivered) { this.db.prepare('UPDATE messages SET delivered=? WHERE id=?').run(now, r.id); r.delivered = now; }
    if (undelivered.length) this._event(peer, 'receipt', { peer: userId, kind: 'delivered', upto: Math.max(...undelivered.map((r) => r.id)) });
    const blocked = !!this._rel(userId, peer)?.blocked; // a blocked peer's messages are never shown
    return rows.filter((r) => !(blocked && r.sender === peer)).map((r) => this._pub(r));
  }
  /** Pin a message inside a chat (max 3 per chat, like WhatsApp); both sides get the event. */
  pinMessage(userId, id, on = true) {
    const r = this.db.prepare('SELECT * FROM messages WHERE id=?').get(+id);
    if (!r || ![r.sender, r.recipient].includes(userId)) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    const peer = r.sender === userId ? r.recipient : r.sender;
    if (on) {
      const n = Number(this.db.prepare('SELECT COUNT(*) n FROM messages WHERE pinned=1 AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?))').get(userId, peer, peer, userId).n);
      if (n >= 3 && !r.pinned) throw new MsgError('too_many', 'الحد 3 رسائل مثبتة في المحادثة');
    }
    this.db.prepare('UPDATE messages SET pinned=? WHERE id=?').run(on ? 1 : 0, +id);
    this._event(peer, 'pinned', { id: +id, peer: userId, on });
    this._event(userId, 'pinned', { id: +id, peer, on });
    return { ok: true };
  }
  markRead(userId, peer, upto) {
    const now = Date.now();
    const info = this.db.prepare('UPDATE messages SET read=?, delivered=COALESCE(delivered, ?) WHERE sender=? AND recipient=? AND id<=? AND read IS NULL').run(now, now, peer, userId, +upto || 0);
    if (info.changes && this._rr(userId)) this._event(peer, 'receipt', { peer: userId, kind: 'read', upto: +upto });
    return { changed: Number(info.changes) };
  }
  /** Per-message delivery info for the info screen (participants only; read time follows the recipient's read-receipt privacy). */
  messageInfo(userId, id) {
    const r = this.db.prepare('SELECT * FROM messages WHERE id=?').get(+id);
    if (!r || ![r.sender, r.recipient].includes(userId)) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    return { id: r.id, ts: r.ts, delivered: r.delivered || null, read: r.read && this._rr(r.recipient) ? r.read : null };
  }
  /** Star/unstar a 1:1 message (participants only; refs are stored per user, like pins). */
  star(userId, id, on = true) {
    const r = this.db.prepare('SELECT sender, recipient FROM messages WHERE id=?').get(+id);
    if (!r || ![r.sender, r.recipient].includes(userId)) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    const peer = r.sender === userId ? r.recipient : r.sender;
    if (on) this.db.prepare('INSERT OR IGNORE INTO stars(user_id, peer, ref, ts) VALUES(?,?,?,?)').run(userId, peer, String(+id), Date.now());
    else this.db.prepare('DELETE FROM stars WHERE user_id=? AND peer=? AND ref=?').run(userId, peer, String(+id));
    this._event(userId, 'star', { peer, ref: String(+id), on: !!on });
    return { ok: true };
  }
  starsOf(userId, peer = null) {
    return (peer ? this.db.prepare('SELECT peer, ref, ts FROM stars WHERE user_id=? AND peer=? ORDER BY ts DESC').all(userId, String(peer))
      : this.db.prepare('SELECT peer, ref, ts FROM stars WHERE user_id=? ORDER BY ts DESC LIMIT 500').all(userId));
  }
  deleteMessage(userId, id, forAll = false) {
    const r = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id);
    if (!r || ![r.sender, r.recipient].includes(userId)) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    if (forAll) {
      if (r.sender !== userId) throw new MsgError('forbidden', 'تقدر تحذف للجميع رسائلك بس', 403);
      if (Date.now() - r.ts > LIMITS.deleteAllMs) throw new MsgError('too_old', 'فات وقت الحذف للجميع', 403);
      this.db.prepare("UPDATE messages SET deleted_all=1, text='' WHERE id=?").run(id);
      this._event(r.recipient, 'deleted', { id }); this._event(userId, 'deleted', { id });
    } else this.db.prepare('INSERT OR IGNORE INTO hidden(user_id, msg_id) VALUES(?,?)').run(userId, id);
    return { ok: true };
  }
  chats(userId) {
    const out = [];
    for (const c of this.contacts(userId).filter((x) => x.status === 'accepted')) {
      const last = this.db.prepare(`SELECT * FROM messages WHERE ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) AND id NOT IN (SELECT msg_id FROM hidden WHERE user_id=?) ORDER BY id DESC LIMIT 1`).get(userId, c.id, c.id, userId, userId);
      const unread = Number(this.db.prepare('SELECT COUNT(*) n FROM messages WHERE sender=? AND recipient=? AND read IS NULL AND id NOT IN (SELECT msg_id FROM hidden WHERE user_id=?)').get(c.id, userId, userId).n);
      out.push({ ...c, last: last && !(c.blocked && last.sender === c.id) ? this._pub(last) : null, unread: c.blocked ? 0 : unread });
    }
    return out.sort((a, b) => (b.last?.ts || 0) - (a.last?.ts || 0));
  }
  setTyping(userId, to) { if (this.isContact(userId, to)) { this.typing.set(`${userId}>${to}`, Date.now()); this._event(to, 'typing', { peer: userId }, false); } return { ok: true }; }

  // ---- events (long-poll) ----
  _event(userId, type, data, persist = true) {
    let seq = 0;
    if (persist) seq = Number(this.db.prepare('INSERT INTO events(user_id, type, data, ts) VALUES(?,?,?,?)').run(userId, type, JSON.stringify(data), Date.now()).lastInsertRowid);
    const ev = { seq, type, data };
    for (const fn of this.waiters.get(userId) || []) fn(ev);
    for (const fn of [...(this.subs.get(userId) || [])]) { try { fn(ev); } catch { /* socket gone */ } }
  }
  eventsAfter(userId, after = 0) {
    return this.db.prepare('SELECT seq, type, data FROM events WHERE user_id=? AND seq>? ORDER BY seq LIMIT 200').all(userId, +after || 0).map((e) => ({ seq: e.seq, type: e.type, data: JSON.parse(e.data) }));
  }
  /** Resolves with events after `after`, or [] after waitMs. */
  poll(userId, after = 0, waitMs = 25000) {
    const now = this.eventsAfter(userId, after);
    if (now.length || waitMs <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      let done = false; const set = this.waiters.get(userId) || new Set(); this.waiters.set(userId, set);
      const fin = () => { if (done) return; done = true; set.delete(fn); clearTimeout(t); resolve(this.eventsAfter(userId, after)); if (!set.size) this.waiters.delete(userId); };
      const fn = () => setTimeout(fin, 20);
      const t = setTimeout(fin, Math.min(waitMs, 30000)); t.unref?.();
      set.add(fn);
    });
  }

  /** The message reached the recipient's device (a live socket got it, or he fetched it). */
  markDelivered(userId, id) {
    const info = this.db.prepare('UPDATE messages SET delivered=? WHERE id=? AND recipient=? AND delivered IS NULL').run(Date.now(), id, userId);
    if (info.changes) { const r = this.db.prepare('SELECT sender FROM messages WHERE id=?').get(id); this._event(r.sender, 'receipt', { peer: userId, kind: 'delivered', upto: id }); }
    return !!info.changes;
  }
  subscribe(userId, fn) { const set = this.subs.get(userId) || new Set(); this.subs.set(userId, set); set.add(fn); this._touchSeen(userId); return () => { set.delete(fn); if (!set.size) this.subs.delete(userId); this._touchSeen(userId); }; }
  online(userId) { return (this.subs.get(userId)?.size || 0) > 0; }

  // ---- the Puter Agent chat: the member's own bot, reached through the app instead of Telegram ----
  /** agentBridge(chatId, text, onReply) is set by index.js (it runs the same bot the member uses on Telegram). */
  agentSend(userId, text, cid) {
    text = String(text ?? '').trim();
    if (!text) throw new MsgError('empty', 'اكتب شي للمساعد');
    if (cid) this.appCids.set(userId, String(cid).slice(0, 40)); // the phone's local id of this message, so the assistant can react to it
    if (text.length > 4000) throw new MsgError('too_long', 'الرسالة طويلة');
    const chatId = this.member(userId)?.telegramChatId || this.dir.ensureChat?.(userId);
    if (!chatId) throw new MsgError('no_user', 'unknown member', 404);
    if (!this.agentBridge) throw new MsgError('agent_down', 'المساعد غير متاح الآن', 503);
    if (!this._rateOk(userId)) throw new MsgError('rate', 'رسائل كتيرة، استنى شوية', 429);
    const reply = (t) => this._event(userId, 'agent_msg', { text: String(t).slice(0, 8000), ts: Date.now() });
    const onFile = (abs) => this.agentFile(userId, abs);
    Promise.resolve(this.agentBridge(String(chatId), text, reply, onFile)).catch(() => reply('⚠ المساعد تعثر. جرب تاني.'));
    return { ok: true };
  }

  /** A late agent message (reminder, finished background task) for an app-only member. */
  agentNotify(userId, text) { this._event(userId, 'agent_msg', { text: String(text).slice(0, 8000), ts: Date.now() }); }
  /** The assistant reacts to the member's latest app message (the agent chat is server-readable by design; nothing to encrypt). */
  agentReact(userId, emoji) {
    emoji = String(emoji || '');
    if (!emoji || emoji.length > 24 || /[\u0000-\u001f\t]/.test(emoji)) throw new MsgError('bad_emoji', 'تفاعل غير مدعوم');
    const cid = this.appCids.get(userId);
    if (!cid) throw new MsgError('no_target', 'ما في رسالة حديثة من التطبيق للتفاعل معها', 404);
    this._event(userId, 'agent_react', { cid, emoji });
    return { ok: true, cid };
  }

  // ---- files in the agent chat (not E2E: the agent reads them by design; the server holds them in the member's own folder) ----
  _fileRow(userId, abs, name) {
    const st = fs.statSync(abs); const fid = crypto.randomBytes(12).toString('hex');
    const nm = String(name || path.basename(abs)).slice(0, 120);
    this.db.prepare('INSERT INTO files(fid, user_id, path, name, size, mime, created) VALUES(?,?,?,?,?,?,?)').run(fid, userId, abs, nm, st.size, mimeOf(nm), Date.now());
    return { fid, name: nm, size: st.size, mime: mimeOf(nm) };
  }
  /** The agent made a file for the member: offer it in the chat as a downloadable file message. */
  agentFile(userId, abs) {
    const root = this.fileRoot?.(userId); const real = fs.realpathSync(abs);
    if (!root || !(real + path.sep).startsWith(fs.realpathSync(root) + path.sep)) return false;
    const st = fs.statSync(real); if (!st.isFile() || st.size > LIMITS.maxDownload) return false;
    const f = this._fileRow(userId, real, path.basename(real));
    this._event(userId, 'agent_file', { ...f, ts: Date.now() });
    return true;
  }
  fileInfo(userId, fid) {
    const r = this.db.prepare('SELECT * FROM files WHERE fid=? AND user_id=?').get(String(fid), userId);
    if (!r) throw new MsgError('not_found', 'الملف غير موجود', 404);
    try { if (!fs.statSync(r.path).isFile()) throw 0; } catch { throw new MsgError('gone', 'الملف انحذف من مساحتك', 410); }
    return r;
  }
  _dirBytes(dir) { let n = 0; try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) n += this._dirBytes(p); else if (e.isFile()) n += fs.statSync(p).size; } } catch { /* ignore */ } return n; }
  /** Phone -> agent: stream the body to <root>/uploads/<name> under the size cap and the member's disk quota, then tell the agent. */
  async saveUpload(userId, req, name, caption = '') {
    const root = this.fileRoot?.(userId);
    if (!root) throw new MsgError('no_user', 'ما لقيت مساحتك. سجل خروج وادخل تاني', 404);
    if (!this._rateOk(userId)) throw new MsgError('rate', 'رسائل كتيرة، استنى شوية', 429);
    const clean = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file';
    const declared = +req.headers['content-length'] || 0;
    if (declared > LIMITS.maxUpload) throw new MsgError('too_big', `الملف كبير. الحد ${LIMITS.maxUpload / 1048576} ميغا`, 413);
    const cap = this.fileCap?.(userId) || 0;
    if (cap && this._dirBytes(root) + declared > cap) throw new MsgError('quota', `مساحتك ممتلئة (${Math.round(cap / 1048576)} ميغا). احذف ملفات قديمة`, 413);
    const dir = path.join(root, 'uploads'); fs.mkdirSync(dir, { recursive: true });
    let dest = path.join(dir, clean); const ext = path.extname(clean);
    for (let i = 1; fs.existsSync(dest); i++) dest = path.join(dir, `${path.basename(clean, ext)} (${i})${ext}`);
    const tmp = dest + '.part'; const out = fs.createWriteStream(tmp, { mode: 0o600 }); let size = 0;
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (c) => { size += c.length; if (size > LIMITS.maxUpload) { reject(new MsgError('too_big', `الملف كبير. الحد ${LIMITS.maxUpload / 1048576} ميغا`, 413)); req.destroy(); } else if (!out.write(c)) { req.pause(); out.once('drain', () => req.resume()); } });
        req.on('end', () => out.end(resolve)); req.on('error', reject); req.on('aborted', () => reject(new MsgError('aborted', 'انقطع الرفع')));
      });
      if (cap && this._dirBytes(root) - 0 > cap) throw new MsgError('quota', `مساحتك ممتلئة (${Math.round(cap / 1048576)} ميغا). احذف ملفات قديمة`, 413);
      fs.renameSync(tmp, dest);
    } catch (e) { try { out.destroy(); fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw e; }
    const f = this._fileRow(userId, dest, path.basename(dest));
    const rel = 'uploads/' + path.basename(dest);
    const note = `[المستخدم أرسل ملف: ${rel} (${Math.ceil(size / 1024)} ك.ب)]${caption ? '\n' + String(caption).slice(0, 2000) : ''}`;
    this.agentSend(userId, note);
    return { ok: true, ...f };
  }

  // ---- encrypted media between contacts: the phone encrypts the file (random key, NaCl secretbox) and uploads only ciphertext;
  // the key travels inside the E2E message. The server cannot read these blobs. ----
  async saveBlob(userId, req, strict = false) {
    if (!this.blobDir) throw new MsgError('no_store', 'التخزين غير متاح', 503);
    if (!this._rateOk(userId)) throw new MsgError('rate', 'رسائل كتيرة، استنى شوية', 429);
    const declared = +req.headers['content-length'] || 0;
    if (declared > LIMITS.blobMax) throw new MsgError('too_big', `الملف كبير. الحد ${Math.floor(LIMITS.blobMax / 1048576) - 1} ميغا`, 413);
    const used = Number(this.db.prepare('SELECT COALESCE(SUM(size),0) n FROM blobs WHERE owner=?').get(userId).n);
    const all = Number(this.db.prepare('SELECT COALESCE(SUM(size),0) n FROM blobs').get().n);
    if (used + declared > LIMITS.blobUserCap) throw new MsgError('quota', 'وصلت حد التخزين للوسائط المرسلة (250 ميغا). تنمسح الوسائط بعد 30 يوم', 413);
    if (all + declared > LIMITS.blobGlobalCap) throw new MsgError('full', 'مساحة الوسائط على السيرفر ممتلئة الآن', 507);
    fs.mkdirSync(this.blobDir, { recursive: true });
    const id = crypto.randomBytes(18).toString('hex'); const dest = path.join(this.blobDir, id); const out = fs.createWriteStream(dest, { mode: 0o600 }); let size = 0;
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (c) => { size += c.length; if (size > LIMITS.blobMax) { reject(new MsgError('too_big', 'الملف كبير', 413)); req.destroy(); } else if (!out.write(c)) { req.pause(); out.once('drain', () => req.resume()); } });
        req.on('end', () => out.end(resolve)); req.on('error', reject); req.on('aborted', () => reject(new MsgError('aborted', 'انقطع الرفع')));
      });
    } catch (e) { try { out.destroy(); fs.rmSync(dest, { force: true }); } catch { /* ignore */ } throw e; }
    if (size < 40) { fs.rmSync(dest, { force: true }); throw new MsgError('bad_blob', 'ملف غير صالح'); }
    this.db.prepare('INSERT INTO blobs(id, owner, path, size, created, strict) VALUES(?,?,?,?,?,?)').run(id, userId, dest, size, Date.now(), strict ? 1 : 0);
    return { id, size };
  }
  /** The uploader, or a contact of the uploader, may fetch a blob (the id is unguessable and the content is ciphertext). */
  blobFor(userId, id) {
    const r = this.db.prepare('SELECT * FROM blobs WHERE id=?').get(String(id));
    if (!r) throw new MsgError('not_found', 'الملف غير موجود', 404);
    const granted = this.db.prepare('SELECT 1 x FROM blob_access WHERE blob_id=? AND user_id=?').get(r.id, userId);
    const legacy = !r.strict && this._rel(userId, r.owner)?.status === 'accepted'; // old uploads keep the contact rule; new uploads are grant-only
    if (r.owner !== userId && !legacy && !granted) throw new MsgError('not_found', 'الملف غير موجود', 404);
    if (!fs.existsSync(r.path)) throw new MsgError('gone', 'انتهت صلاحية الملف (تنمسح الوسائط بعد 30 يوم)', 410);
    return r;
  }

  /** Forwarding encrypted media: the sender (who can read the blob) grants one of his accepted contacts access to it. */
  shareBlob(userId, blobId, to) {
    this.blobFor(userId, blobId);
    const ids = Array.isArray(to) ? to.map(String) : [String(to)];
    for (const t of ids) {
      if (t === userId) continue;
      if (this._rel(userId, t)?.status !== 'accepted') throw new MsgError('not_contact', 'مو من جهات اتصالك', 403);
      this.db.prepare('INSERT OR IGNORE INTO blob_access(blob_id, user_id) VALUES(?,?)').run(String(blobId), t);
    }
    return { ok: true };
  }
  // ---- reactions: one per person per message; the emoji is visible to the server (the message text is not) ----
  react(userId, id, emoji, eemoji) {
    const r = this.db.prepare('SELECT sender, recipient, deleted_all FROM messages WHERE id=?').get(+id);
    if (!r || r.deleted_all || (r.sender !== userId && r.recipient !== userId)) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    emoji = String(emoji || '');
    eemoji = String(eemoji || '');
    if (eemoji) {
      // Encrypted emoji (NaCl box to the other party, packed on the phone). Stored verbatim: the server cannot read it.
      if (!eemoji.startsWith('\u0001E') || eemoji.length > 260 || eemoji.slice(2).split('\t').length !== 2) throw new MsgError('bad_emoji', 'تفاعل غير صالح');
      emoji = eemoji;
    } else if (emoji && (emoji.length > 24 || /[\u0000-\u001f\t]/.test(emoji))) throw new MsgError('bad_emoji', 'تفاعل غير مدعوم'); // any picker emoji; encrypted copies bypass this
    if (emoji) this.db.prepare('INSERT INTO reactions(msg_id, user_id, emoji, ts) VALUES(?,?,?,?) ON CONFLICT(msg_id, user_id) DO UPDATE SET emoji=excluded.emoji, ts=excluded.ts').run(+id, userId, emoji, Date.now());
    else this.db.prepare('DELETE FROM reactions WHERE msg_id=? AND user_id=?').run(+id, userId);
    const other = r.sender === userId ? r.recipient : r.sender;
    this._event(other, 'reaction', { id: +id, user: userId, emoji });
    return { ok: true };
  }

  // ---- agent drafts: nothing leaves without the user's confirm ----
  /** Called by the agent tool. Only to accepted contacts; creates a pending draft, never sends. */
  createDraft(userId, peerId, text) {
    text = String(text ?? '').trim();
    if (!text || text.length > LIMITS.maxText) throw new MsgError('bad_text', 'نص غير صالح');
    if (!this.isContact(userId, peerId)) throw new MsgError('not_contact', 'هذا مش في جهات اتصالك', 403);
    const id = crypto.randomBytes(9).toString('base64url');
    this.db.prepare("INSERT INTO drafts(id, user_id, peer_id, text, created, status) VALUES(?,?,?,?,?, 'pending')").run(id, userId, peerId, text, Date.now());
    const d = this._draft(this.db.prepare('SELECT * FROM drafts WHERE id=?').get(id));
    this._event(userId, 'draft', d);
    return d;
  }
  _draft(r) { return { id: r.id, to: r.peer_id, to_name: this.name(r.peer_id), text: r.text, status: r.status, created: r.created }; }
  drafts(userId) {
    this.db.prepare("UPDATE drafts SET status='expired', text='' WHERE status='pending' AND created<?").run(Date.now() - LIMITS.draftTtlMs);
    return this.db.prepare("SELECT * FROM drafts WHERE user_id=? AND status='pending' ORDER BY created").all(userId).map((r) => this._draft(r));
  }
  /** Only the signed-in user (the app's Send tap) reaches this. The phone encrypts the (possibly edited) draft and posts {ct, nonce}. */
  confirmDraft(userId, id, payload) {
    this.drafts(userId);
    const r = this.db.prepare("SELECT * FROM drafts WHERE id=? AND user_id=? AND status='pending'").get(id, userId);
    if (!r) throw new MsgError('no_draft', 'المسودة انتهت أو غير موجودة', 404);
    const msg = this.send(userId, r.peer_id, payload, { via: 'agent' });
    this.db.prepare("UPDATE drafts SET status='sent', text='' WHERE id=?").run(id); // plaintext scrubbed once sent
    return msg;
  }
  cancelDraft(userId, id) {
    const info = this.db.prepare("UPDATE drafts SET status='canceled', text='' WHERE id=? AND user_id=? AND status='pending'").run(id, userId);
    return { ok: !!info.changes };
  }

  /** Housekeeping: old events and messages. Call on a slow timer. */
  prune(now = Date.now()) {
    this.db.prepare('DELETE FROM events WHERE ts<?').run(now - LIMITS.eventKeepMs);
    this.db.prepare('DELETE FROM drafts WHERE created<?').run(now - 24 * 3600e3);
    this.db.prepare('DELETE FROM messages WHERE delivered IS NOT NULL AND ts<?').run(now - LIMITS.msgKeepDays * 24 * 3600e3);
    this.gPrune(now);
    this.sPrune(now);
    this.db.prepare('DELETE FROM hidden WHERE msg_id NOT IN (SELECT id FROM messages)').run();
    this.db.prepare('DELETE FROM reactions WHERE msg_id NOT IN (SELECT id FROM messages)').run();
    this.db.prepare('DELETE FROM audit WHERE ts<?').run(now - 180 * 24 * 3600e3);
    for (const b of this.db.prepare('SELECT id, path FROM blobs WHERE created<?').all(now - LIMITS.blobKeepDays * 24 * 3600e3)) { try { fs.rmSync(b.path, { force: true }); } catch { /* ignore */ } this.db.prepare('DELETE FROM blobs WHERE id=?').run(b.id); }
  }
}

installGroups(Messenger, { LIMITS, MsgError, crypto });
installStatus(Messenger, { LIMITS, MsgError, crypto });

// ---- HTTP layer: JSON, Bearer token. Returns true when it handled the request. ----
export async function handleMessengerHttp(m, req, res, u, { readBody, sessionUserId }) {
  const p = u.pathname;
  if (!p.startsWith('/m/')) return false;
  const send = (status, obj) => { const b = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(b); return true; };
  try {
    const body = async () => { const t = await readBody(req); try { return JSON.parse(t || '{}'); } catch { throw new MsgError('bad_json', 'JSON غير صالح'); } };
    // panel session mints the one-time app code
    if (p === '/m/app-code' && req.method === 'POST') {
      const uid = sessionUserId(req); if (!uid) return send(401, { error: 'sign in to the panel first' });
      return send(200, m.mintLoginCode(uid));
    }
    if (p === '/m/login' && req.method === 'POST') { const b = await body(); return send(200, m.login(b.code, b.device, b.verifier)); }
    const auth = String(req.headers.authorization || '');
    const me = m.auth(auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (!me) return send(401, { error: 'unauthorized' });
    const seg = p.split('/').filter(Boolean); // ['m', ...]
    const id = (i) => String(seg[i] || '');
    if (p === '/m/me') return send(200, { ...m.me(me), pub: m.getKey(me) });
    if (p === '/m/profile' && req.method === 'GET') return send(200, m.myProfile(me));
    if (p === '/m/profile' && req.method === 'POST') return send(200, m.setProfile(me, await body()));
    if (p === '/m/username/check' && req.method === 'GET') { const pr = m.usernameProblem(u.searchParams.get('u') || '', me); return send(200, { available: !pr, reason: pr }); }
    if (p === '/m/username' && req.method === 'POST') return send(200, m.setUsername(me, (await body()).username));
    if (p === '/m/username/lookup' && req.method === 'GET') return send(200, { user: m.lookupUsername(me, u.searchParams.get('u') || '') });
    if (p === '/m/privacy' && req.method === 'POST') return send(200, m.setPrivacy(me, await body()));
    if (seg[1] === 'profile' && seg[2] && req.method === 'GET') return send(200, m.peerProfile(me, id(2)));
    if (p === '/m/key' && req.method === 'POST') { const b = await body(); return send(200, m.setKey(me, b.pub, { replace: b.replace === true })); }
    if (p === '/m/key' && req.method === 'GET') return send(200, m.peerKey(me, u.searchParams.get('user') || ''));
    if (p === '/m/logout' && req.method === 'POST') { m.logout(auth.slice(7)); return send(200, { ok: true }); }
    if (p === '/m/contacts' && req.method === 'GET') return send(200, { contacts: m.contacts(me) });
    if (p === '/m/contacts' && req.method === 'POST') { const b = await body(); return send(200, b.username ? m.addContactByUsername(me, b.username) : m.addContact(me, b.code)); }
    if (seg[1] === 'contacts' && seg[2] && req.method === 'POST') {
      const act = seg[3];
      if (act === 'accept') return send(200, m.acceptContact(me, id(2)));
      if (['block', 'unblock', 'mute', 'unmute', 'archive', 'unarchive'].includes(act)) {
        const flag = { block: 'blocked', unblock: 'blocked', mute: 'muted', unmute: 'muted', archive: 'archived', unarchive: 'archived' }[act];
        return send(200, m.setFlag(me, id(2), flag, !act.startsWith('un')));
      }
      if (act === 'remove') return send(200, m.removeContact(me, id(2)));
    }
    { const gr = await Messenger.groupRoute(m, me, req, p, seg, u, body); if (gr !== undefined) return send(200, gr); }
    { const sr = await Messenger.statusRoute(m, me, req, p, seg, u, body); if (sr !== undefined) return send(200, sr); }
    if (p === '/m/pin' && req.method === 'POST') { const b = await body(); return send(200, m.pinMessage(me, +b.id, b.on !== false)); }
    if (p === '/m/star' && req.method === 'POST') { const b = await body(); return send(200, m.star(me, +b.id, b.on !== false)); }
    if (p === '/m/message-info' && req.method === 'GET') return send(200, m.messageInfo(me, +u.searchParams.get('id')));
    if (p === '/m/stars' && req.method === 'GET') return send(200, { stars: m.starsOf(me, u.searchParams.get('peer') || null) });
    if (p === '/m/chats') return send(200, { chats: m.chats(me) });
    if (p === '/m/messages' && req.method === 'GET') return send(200, { messages: m.messages(me, u.searchParams.get('peer') || '', { after: +u.searchParams.get('after') || 0, before: +u.searchParams.get('before') || 0, limit: +u.searchParams.get('limit') || 50 }) });
    if (p === '/m/send' && req.method === 'POST') { const b = await body(); return send(200, m.send(me, String(b.to || ''), b, { replyTo: b.reply_to ?? null })); }
    if (p === '/m/read' && req.method === 'POST') { const b = await body(); return send(200, m.markRead(me, String(b.peer || ''), b.upto)); }
    if (p === '/m/delete' && req.method === 'POST') { const b = await body(); return send(200, m.deleteMessage(me, +b.id, !!b.for_all)); }
    if (p === '/m/typing' && req.method === 'POST') return send(200, m.setTyping(me, String((await body()).to || '')));
        if (p === '/m/poll') return send(200, { events: await m.poll(me, +u.searchParams.get('after') || 0, Math.min(30, +u.searchParams.get('wait') || 25) * 1000) });
    if (p === '/m/react' && req.method === 'POST') { const b = await body(); return send(200, m.react(me, b.id, b.emoji, b.eemoji)); }
    if (p === '/m/caps' && req.method === 'POST') { const b = await body(); return send(200, m.setCaps(me, b.v)); }
    if (seg[1] === 'blob' && seg[3] === 'share' && req.method === 'POST') return send(200, m.shareBlob(me, id(2), String((await body()).to || '')));
    if (p === '/m/blob' && req.method === 'POST') return send(200, await m.saveBlob(me, req, u.searchParams.get('strict') === '1'));
    if (seg[1] === 'blob' && seg[2] && req.method === 'GET') {
      const bl = m.blobFor(me, id(2));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bl.size, 'cache-control': 'no-store' });
      fs.createReadStream(bl.path).pipe(res); return true;
    }
    if (p === '/m/file' && req.method === 'POST') return send(200, await m.saveUpload(me, req, u.searchParams.get('name') || 'file', u.searchParams.get('caption') || ''));
    if (seg[1] === 'file' && seg[2] && req.method === 'GET') {
      const f = m.fileInfo(me, id(2));
      res.writeHead(200, { 'content-type': f.mime, 'content-length': f.size, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'cache-control': 'no-store' });
      fs.createReadStream(f.path).pipe(res); return true;
    }
    if (p === '/m/agent' && req.method === 'POST') { const b = await body(); return send(200, m.agentSend(me, b.text, b.cid)); }
    if (p === '/m/drafts' && req.method === 'GET') return send(200, { drafts: m.drafts(me) });
    if (seg[1] === 'drafts' && seg[2] && req.method === 'POST') {
      if (seg[3] === 'confirm') return send(200, m.confirmDraft(me, id(2), await body()));
      if (seg[3] === 'cancel') return send(200, m.cancelDraft(me, id(2)));
    }
    return send(404, { error: 'not found' });
  } catch (e) {
    if (e instanceof MsgError) return send(e.status, { error: e.message, code: e.code });
    return send(500, { error: 'server error' });
  }
}

// ---- WebSocket: GET /m/ws with Authorization: Bearer <token>. Frames are JSON.
// client -> {t:'hello', after}, {t:'send', cid, to, ct, nonce, reply_to}, {t:'read', peer, upto}, {t:'typing', to}, {t:'ping'}
// server -> {t:'ready', me, seq}, {t:'ack', cid, msg}, {t:'err', cid, code, error}, {t:'event', seq, type, data}, {t:'pong'}
export function handleMessengerUpgrade(m, req, socket) {
  const url = new URL(req.url, 'http://x');
  const deny = (code, msg) => { try { socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ } socket.destroy(); };
  if (url.pathname !== '/m/ws') return false;
  const auth = String(req.headers.authorization || '');
  const me = m.auth(auth.startsWith('Bearer ') ? auth.slice(7) : '');
  if (!me) { deny(401, 'Unauthorized'); return true; }
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { deny(400, 'Bad Request'); return true; }
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
  socket.setNoDelay(true); socket.setTimeout(0);
  const out = (o) => { if (!socket.destroyed) socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(o)))); };
  let last = 0, ready = false; const queue = [];
  const push = (ev) => {
    if (ev.seq && ev.seq <= last) return;
    if (ev.seq) last = ev.seq;
    out({ t: 'event', seq: ev.seq, type: ev.type, data: ev.data });
    if (ev.type === 'message' && ev.data.to === me) m.markDelivered(me, ev.data.id); // reached the phone
    if (ev.type === 'gmessage' && ev.data.from !== me) m.gDeliver(me, ev.data.id);
  };
  const off = m.subscribe(me, (ev) => (ready ? push(ev) : queue.push(ev)));
  const start = (after) => {
    for (const ev of m.eventsAfter(me, after)) push(ev);
    ready = true; for (const ev of queue.splice(0)) push(ev);
  };
  let alive = Date.now();
  const ping = setInterval(() => { if (Date.now() - alive > 70000) return socket.destroy(); /* no pong: half-open */ if (!socket.destroyed) socket.write(wsFrame(0x9, Buffer.alloc(0))); }, 20000); ping.unref?.();
  const fail = (cid, e) => out({ t: 'err', cid, code: e.code || 'error', error: e instanceof MsgError ? e.message : 'server error' });
  const feed = wsParser((msg) => {
    alive = Date.now(); let f; try { f = JSON.parse(msg); } catch { return; }
    try {
      if (f.t === 'hello') { out({ t: 'ready', me: m.me(me), seq: 0 }); start(+f.after || 0); }
      else if (f.t === 'send') out({ t: 'ack', cid: f.cid, msg: m.send(me, String(f.to || ''), f, { replyTo: f.reply_to ?? null }) });
      else if (f.t === 'read') m.markRead(me, String(f.peer || ''), f.upto);
      else if (f.t === 'typing') m.setTyping(me, String(f.to || ''));
      else if (f.t === 'ping') out({ t: 'pong' });
    } catch (e) { fail(f.cid, e); }
  }, (op, data) => { alive = Date.now(); if (op === 0x9) socket.write(wsFrame(0xA, data)); else if (op === 0x8) { try { socket.write(wsFrame(0x8, data)); } catch { /* gone */ } socket.destroy(); } }, () => socket.destroy(), 64 * 1024);
  socket.on('data', feed); socket.on('end', () => socket.destroy());
  socket.on('close', () => { clearInterval(ping); off(); });
  socket.on('error', () => {});
  return true;
}
