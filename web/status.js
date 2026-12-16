// (277) 24-hour statuses ("الحالة") for the Puter messenger. E2E like groups: the phone encrypts one copy per
// viewer (accepted contacts only), the server stores/relays ciphertext it cannot read. Installed by installStatus().
import fs from 'node:fs';

export const STATUS_TTL_MS = 24 * 3600e3;
export const STATUS_MAX_ACTIVE = 30;

export function installStatus(M, { LIMITS, MsgError, crypto }) {
  const b64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
  const P = M.prototype;

  P._sInit = function _sInit() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS status(id TEXT PRIMARY KEY, owner TEXT, kind TEXT, blob TEXT, ts INTEGER, exp INTEGER);
      CREATE INDEX IF NOT EXISTS st_o ON status(owner, exp);
      CREATE TABLE IF NOT EXISTS status_copies(sid TEXT, viewer TEXT, ct TEXT, nonce TEXT, PRIMARY KEY(sid, viewer));
      CREATE INDEX IF NOT EXISTS sc_v ON status_copies(viewer);
      CREATE TABLE IF NOT EXISTS status_views(sid TEXT, viewer TEXT, ts INTEGER, PRIMARY KEY(sid, viewer));
    `);
  };

  /** Post a status. viewers: [{to, ct, nonce}] one encrypted copy per accepted contact. blob: id from /m/blob for media. */
  P.postStatus = function postStatus(userId, b = {}) {
    const kind = b.kind === 'media' ? 'media' : 'text';
    const items = Array.isArray(b.viewers) ? b.viewers : [];
    if (!items.length) throw new MsgError('empty', 'اختر جمهور الحالة');
    if (items.length > 500) throw new MsgError('too_many', 'عدد المشاهدين كبير');
    if (!this._rateOk(userId)) throw new MsgError('rate', 'عمليات كتيرة، استنى شوية', 429);
    const active = Number(this.db.prepare('SELECT COUNT(*) n FROM status WHERE owner=? AND exp>?').get(userId, Date.now()).n);
    if (active >= STATUS_MAX_ACTIVE) throw new MsgError('too_many', 'وصلت حد الحالات النشطة');
    let blobId = null;
    if (kind === 'media') {
      blobId = String(b.blob || '');
      this.blobFor(userId, blobId); // owner check lives here
    }
    const seen = new Set();
    for (const it of items) {
      const ct = String(it?.ct ?? ''), nonce = String(it?.nonce ?? ''), to = String(it?.to ?? '');
      if (!ct || !b64.test(ct) || !b64.test(nonce) || nonce.length < 30 || nonce.length > 36) throw new MsgError('bad_payload', 'حالة غير مشفرة');
      if (ct.length > LIMITS.maxCt) throw new MsgError('too_long', 'الحالة طويلة');
      if (to === userId || seen.has(to)) throw new MsgError('bad_member', 'مشاهد غير صالح');
      const r = this._rel(userId, to);
      if (!r || r.status !== 'accepted' || r.blocked || this._rel(to, userId)?.blocked) throw new MsgError('not_contact', 'الجمهور لازم يكون من جهات اتصالك المقبولة', 403);
      seen.add(to);
    }
    const sid = 's' + crypto.randomBytes(9).toString('hex'); const now = Date.now();
    this.db.prepare('INSERT INTO status(id, owner, kind, blob, ts, exp) VALUES(?,?,?,?,?,?)').run(sid, userId, kind, blobId, now, now + STATUS_TTL_MS);
    for (const it of items) {
      this.db.prepare('INSERT INTO status_copies(sid, viewer, ct, nonce) VALUES(?,?,?,?)').run(sid, it.to, it.ct, it.nonce);
      if (blobId) this.db.prepare('INSERT OR IGNORE INTO blob_access(blob_id, user_id) VALUES(?,?)').run(blobId, it.to);
      this._event(it.to, 'status', { kind: 'new', owner: userId }, false); // nudge online contacts to refresh
    }
    return { id: sid, ts: now, exp: now + STATUS_TTL_MS, viewers: items.length };
  };

  /** Feed: my contacts' live statuses (without copies) + my own with view counts. */
  P.statusFeed = function statusFeed(userId) {
    const now = Date.now();
    const mine = this.db.prepare('SELECT * FROM status WHERE owner=? AND exp>? ORDER BY ts').all(userId, now).map((s) => ({
      id: s.id, owner: userId, kind: s.kind, ts: s.ts, exp: s.exp,
      views: this.db.prepare('SELECT viewer, ts FROM status_views WHERE sid=? ORDER BY ts').all(s.id).map((v) => ({ user: v.viewer, name: this.name(v.viewer), ts: v.ts })),
    }));
    const rows = this.db.prepare(`SELECT s.* FROM status s JOIN status_copies c ON c.sid=s.id WHERE c.viewer=? AND s.exp>? ORDER BY s.ts`).all(userId, now);
    const byOwner = new Map();
    for (const s of rows) {
      if (!byOwner.has(s.owner)) byOwner.set(s.owner, { owner: s.owner, name: this.name(s.owner), items: [] });
      byOwner.get(s.owner).items.push({ id: s.id, kind: s.kind, ts: s.ts, exp: s.exp, seen: !!this.db.prepare('SELECT 1 FROM status_views WHERE sid=? AND viewer=?').get(s.id, userId) });
    }
    return { mine, contacts: [...byOwner.values()] };
  };
  /** My decrypted-ready copy of one status (fetch marks nothing; viewing is explicit). */
  P.statusCopy = function statusCopy(userId, sid) {
    const c = this.db.prepare('SELECT * FROM status_copies WHERE sid=? AND viewer=?').get(String(sid), userId);
    if (!c) throw new MsgError('not_found', 'الحالة غير موجودة', 404);
    const s = this.db.prepare('SELECT * FROM status WHERE id=? AND exp>?').get(c.sid, Date.now());
    if (!s) throw new MsgError('gone', 'انتهت الحالة', 410);
    return { id: s.id, owner: s.owner, kind: s.kind, blob: s.blob, ts: s.ts, exp: s.exp, ct: c.ct, nonce: c.nonce };
  };
  /** Mark viewed; the owner gets a receipt. */
  P.statusView = function statusView(userId, sid) {
    this.statusCopy(userId, sid); // validates access + liveness
    const info = this.db.prepare('INSERT OR IGNORE INTO status_views(sid, viewer, ts) VALUES(?,?,?)').run(String(sid), userId, Date.now());
    if (info.changes) { const s = this.db.prepare('SELECT owner FROM status WHERE id=?').get(String(sid)); this._event(s.owner, 'status_view', { sid: String(sid), user: userId }); }
    return { ok: true };
  };
  P.deleteStatus = function deleteStatus(userId, sid) {
    const s = this.db.prepare('SELECT * FROM status WHERE id=?').get(String(sid));
    if (!s || s.owner !== userId) throw new MsgError('not_found', 'الحالة غير موجودة', 404);
    this._sDrop(String(sid));
    return { ok: true };
  };
  P._sDrop = function _sDrop(sid) {
    const s = this.db.prepare('SELECT blob, owner FROM status WHERE id=?').get(sid);
    this.db.prepare('DELETE FROM status WHERE id=?').run(sid);
    this.db.prepare('DELETE FROM status_copies WHERE sid=?').run(sid);
    this.db.prepare('DELETE FROM status_views WHERE sid=?').run(sid);
    if (s?.blob) { const b = this.db.prepare('SELECT path FROM blobs WHERE id=?').get(s.blob); if (b) { try { fs.rmSync(b.path, { force: true }); } catch { /* ignore */ } this.db.prepare('DELETE FROM blobs WHERE id=?').run(s.blob); this.db.prepare('DELETE FROM blob_access WHERE blob_id=?').run(s.blob); } }
  };
  P.sPrune = function sPrune(now = Date.now()) {
    for (const s of this.db.prepare('SELECT id FROM status WHERE exp<?').all(now)) this._sDrop(s.id);
  };

  /** HTTP routes: undefined when the path is not a status route. */
  M.statusRoute = async function statusRoute(m, me, req, p, seg, u, body) {
    if (p === '/m/status' && req.method === 'POST') return m.postStatus(me, await body());
    if (p === '/m/status/feed' && req.method === 'GET') return m.statusFeed(me);
    if (seg[1] !== 'status' || !seg[2]) return undefined;
    const sid = String(seg[2]), act = seg[3] || '';
    if (act === 'copy' && req.method === 'GET') return m.statusCopy(me, sid);
    if (act === 'view' && req.method === 'POST') return m.statusView(me, sid);
    if (act === 'delete' && req.method === 'POST') return m.deleteStatus(me, sid);
    return undefined;
  };
}
