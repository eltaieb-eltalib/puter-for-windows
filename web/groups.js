// (277) Group chats for the Puter messenger. End-to-end encrypted by fan-out: the sender's phone encrypts a separate NaCl-box copy
// for every member, the server only relays them (it cannot read any). Installed onto Messenger.prototype by installGroups().
export const GROUP_MAX = 20;

export function installGroups(M, { LIMITS, MsgError, crypto }) {
  const b64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
  const P = M.prototype;

  P._gInit = function _gInit() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS groups(id TEXT PRIMARY KEY, name TEXT, owner TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS gmembers(gid TEXT, user_id TEXT, role TEXT DEFAULT 'member', joined INTEGER, PRIMARY KEY(gid, user_id));
      CREATE INDEX IF NOT EXISTS gm_u ON gmembers(user_id);
      CREATE TABLE IF NOT EXISTS gmsgs(id INTEGER PRIMARY KEY AUTOINCREMENT, mid TEXT, gid TEXT, sender TEXT, recipient TEXT, text TEXT, nonce TEXT, reply_mid TEXT, ts INTEGER, delivered INTEGER, read INTEGER, deleted_all INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS gmsg_r ON gmsgs(recipient, gid, id);
      CREATE INDEX IF NOT EXISTS gmsg_m ON gmsgs(mid);
      CREATE TABLE IF NOT EXISTS greactions(mid TEXT, user_id TEXT, emoji TEXT, ts INTEGER, PRIMARY KEY(mid, user_id));
      CREATE TABLE IF NOT EXISTS greactions2(mid TEXT, user_id TEXT, recipient TEXT, emoji TEXT, ts INTEGER, PRIMARY KEY(mid, user_id, recipient));
      CREATE TABLE IF NOT EXISTS gnames(gid TEXT, member TEXT, name TEXT, by TEXT, PRIMARY KEY(gid, member));
      CREATE TABLE IF NOT EXISTS gpins(gid TEXT, mid TEXT, by TEXT, ts INTEGER, PRIMARY KEY(gid, mid));
    `);
  };

  P._gMember = function _gMember(gid, uid) { return this.db.prepare('SELECT * FROM gmembers WHERE gid=? AND user_id=?').get(String(gid), uid) || null; };
  P._gMembers = function _gMembers(gid) { return this.db.prepare('SELECT user_id, role, joined FROM gmembers WHERE gid=? ORDER BY joined, user_id').all(gid).map((r) => ({ id: r.user_id, name: this.name(r.user_id), role: r.role })); };
  P._gPub = function _gPub(gid, viewer) {
    const g = this.db.prepare('SELECT * FROM groups WHERE id=?').get(gid); if (!g) return null;
    const out = { id: g.id, name: g.name, owner: g.owner, created: g.created, members: this._gMembers(gid) };
    if (viewer) { const n = this.db.prepare('SELECT name, by FROM gnames WHERE gid=? AND member=?').get(gid, viewer); if (n) { out.ename = n.name; out.ename_by = n.by; } }
    return out;
  };
  P._gNotify = function _gNotify(gid, kind, extra = {}) {
    const g = this._gPub(gid); if (!g) return;
    for (const m of g.members) this._event(m.id, 'group', { kind, group: g, ...extra });
  };
  P._gAdminOf = function _gAdminOf(userId, gid) {
    const mem = this._gMember(gid, userId);
    if (!mem) throw new MsgError('not_member', 'مو عضو في هذه المجموعة', 403);
    return mem;
  };
  P._gNeedAdmin = function _gNeedAdmin(userId, gid) { const mem = this._gAdminOf(userId, gid); if (mem.role !== 'admin') throw new MsgError('forbidden', 'هذا للمشرفين فقط', 403); };
  P._gCheckContact = function _gCheckContact(userId, id) {
    const r = this._rel(userId, id);
    if (!r || r.status !== 'accepted' || r.blocked || this._rel(id, userId)?.blocked) throw new MsgError('not_contact', 'تقدر تضيف جهات اتصالك المقبولة بس', 403);
    if (!this.getKey(id)) throw new MsgError('no_key', `${this.name(id)} لازم يحدّث التطبيق أولا`, 409);
  };
  const cleanName = (n) => { n = String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 60); if (!n) throw new MsgError('empty', 'اكتب اسم للمجموعة'); return n; };

  P._gSetNames = function _gSetNames(userId, gid, nameItems) {
    // nameItems: [{to, e}] one NaCl-box copy of the group name per capable member (packed "\u0001E"+ct+"\t"+nonce on the phone)
    for (const it of Array.isArray(nameItems) ? nameItems : []) {
      const to = String(it?.to || ''), e = String(it?.e || '');
      if (!to || !this._gMember(gid, to) || !e.startsWith('\u0001E') || e.length > 400 || e.slice(2).split('\t').length !== 2) continue;
      this.db.prepare('INSERT INTO gnames(gid, member, name, by) VALUES(?,?,?,?) ON CONFLICT(gid, member) DO UPDATE SET name=excluded.name, by=excluded.by').run(gid, to, e, userId);
      this._event(to, 'gname', { gid, e, by: userId });
    }
  };
  P.createGroup = function createGroup(userId, { name, members, nameItems } = {}) {
    name = cleanName(name);
    if (!this.getKey(userId)) throw new MsgError('no_key', 'افتح التشفير أولا', 409);
    const ids = [...new Set((Array.isArray(members) ? members : []).map(String))].filter((x) => x && x !== userId);
    if (!ids.length) throw new MsgError('empty', 'اختر عضو واحد على الأقل');
    if (ids.length + 1 > GROUP_MAX) throw new MsgError('too_many', `الحد الأقصى ${GROUP_MAX} عضو`);
    for (const id of ids) this._gCheckContact(userId, id);
    if (!this._rateOk(userId)) throw new MsgError('rate', 'عمليات كتيرة، استنى شوية', 429);
    const nOwn = Number(this.db.prepare("SELECT COUNT(*) n FROM groups WHERE owner=?").get(userId).n);
    if (nOwn >= 30) throw new MsgError('too_many_groups', 'وصلت حد عدد المجموعات');
    const gid = 'g' + crypto.randomBytes(9).toString('hex'); const now = Date.now();
    this.db.prepare('INSERT INTO groups(id, name, owner, created) VALUES(?,?,?,?)').run(gid, name, userId, now);
    this.db.prepare("INSERT INTO gmembers(gid, user_id, role, joined) VALUES(?,?,'admin',?)").run(gid, userId, now);
    for (const id of ids) this.db.prepare("INSERT INTO gmembers(gid, user_id, role, joined) VALUES(?,?,'member',?)").run(gid, id, now);
    this._gNotify(gid, 'created', { by: userId });
    this._gSetNames(userId, gid, nameItems);
    return this._gPub(gid, userId);
  };
  P.groupsOf = function groupsOf(userId) {
    return this.db.prepare('SELECT gid FROM gmembers WHERE user_id=?').all(userId).map((r) => this._gPub(r.gid, userId)).filter(Boolean);
  };
  P.getGroup = function getGroup(userId, gid) { this._gAdminOf(userId, gid); return this._gPub(gid, userId); };
  /** Public keys of the members (needed to encrypt a copy for each). Only a member may ask. */
  P.groupKeys = function groupKeys(userId, gid) {
    this._gAdminOf(userId, gid);
    return { keys: this._gMembers(gid).map((m) => ({ id: m.id, name: m.name, pub: this.getKey(m.id), caps: this._caps(m.id) })).filter((k) => k.pub) };
  };
  P.groupAdd = function groupAdd(userId, gid, ids) {
    this._gNeedAdmin(userId, gid);
    ids = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((x) => x && !this._gMember(gid, x));
    if (!ids.length) return this._gPub(gid);
    if (this._gMembers(gid).length + ids.length > GROUP_MAX) throw new MsgError('too_many', `الحد الأقصى ${GROUP_MAX} عضو`);
    for (const id of ids) this._gCheckContact(userId, id);
    for (const id of ids) this.db.prepare("INSERT INTO gmembers(gid, user_id, role, joined) VALUES(?,?,'member',?)").run(gid, id, Date.now());
    this._gNotify(gid, 'added', { by: userId, users: ids });
    return this._gPub(gid);
  };
  /** An admin removes a member, or a member leaves (target = himself). */
  P.groupRemove = function groupRemove(userId, gid, target) {
    target = String(target || userId);
    const me = this._gAdminOf(userId, gid);
    if (target !== userId && me.role !== 'admin') throw new MsgError('forbidden', 'هذا للمشرفين فقط', 403);
    if (!this._gMember(gid, target)) throw new MsgError('not_found', 'مو عضو', 404);
    this.db.prepare('DELETE FROM gmembers WHERE gid=? AND user_id=?').run(gid, target);
    const left = this._gMembers(gid);
    if (!left.length) { this._gDrop(gid); this._event(target, 'group', { kind: 'removed', gid, by: userId }); return { ok: true, deleted: true }; }
    if (!left.some((m) => m.role === 'admin')) this.db.prepare("UPDATE gmembers SET role='admin' WHERE gid=? AND user_id=?").run(gid, left[0].id);
    this._event(target, 'group', { kind: 'removed', gid, by: userId });
    this._gNotify(gid, target === userId ? 'left' : 'removed_member', { by: userId, users: [target] });
    return { ok: true };
  };
  P._gDrop = function _gDrop(gid) {
    this.db.prepare('DELETE FROM groups WHERE id=?').run(gid);
    this.db.prepare('DELETE FROM gmsgs WHERE gid=?').run(gid);
    this.db.prepare('DELETE FROM greactions WHERE mid NOT IN (SELECT mid FROM gmsgs)').run();
    this.db.prepare('DELETE FROM greactions2 WHERE mid NOT IN (SELECT mid FROM gmsgs)').run();
  };
  P.groupRename = function groupRename(userId, gid, name, nameItems) {
    this._gNeedAdmin(userId, gid); name = cleanName(name);
    this.db.prepare('UPDATE groups SET name=? WHERE id=?').run(name, gid);
    this._gNotify(gid, 'renamed', { by: userId });
    this._gSetNames(userId, gid, nameItems);
    return this._gPub(gid, userId);
  };
  P.groupAdmin = function groupAdmin(userId, gid, target, on) {
    this._gNeedAdmin(userId, gid);
    if (!this._gMember(gid, String(target))) throw new MsgError('not_found', 'مو عضو', 404);
    if (!on && String(target) === userId && this._gMembers(gid).filter((m) => m.role === 'admin').length < 2) throw new MsgError('last_admin', 'لازم يبقى مشرف واحد على الأقل', 400);
    this.db.prepare('UPDATE gmembers SET role=? WHERE gid=? AND user_id=?').run(on ? 'admin' : 'member', gid, String(target));
    this._gNotify(gid, 'role', { by: userId, users: [String(target)] }); return this._gPub(gid);
  };
  P.groupDelete = function groupDelete(userId, gid) {
    this._gNeedAdmin(userId, gid);
    const members = this._gMembers(gid).map((m) => m.id); this._gDrop(gid);
    for (const id of members) this._event(id, 'group', { kind: 'removed', gid, by: userId });
    return { ok: true };
  };

  /** items: [{to, ct, nonce}] one NaCl-box copy per member (made on the sender's phone). */
  P.gsend = function gsend(userId, gid, b = {}) {
    this._gAdminOf(userId, gid);
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) throw new MsgError('empty', 'الرسالة فاضية');
    if (items.length > GROUP_MAX) throw new MsgError('too_many', 'عدد النسخ أكبر من اللازم');
    if (!this._rateOk(userId)) throw new MsgError('rate', 'رسائل كتيرة، استنى شوية', 429);
    const seen = new Set();
    for (const it of items) {
      const ct = String(it?.ct ?? ''), nonce = String(it?.nonce ?? ''), to = String(it?.to ?? '');
      if (!ct || !b64.test(ct) || !b64.test(nonce) || nonce.length < 30 || nonce.length > 36) throw new MsgError('bad_payload', 'رسالة غير مشفرة');
      if (ct.length > LIMITS.maxCt) throw new MsgError('too_long', 'الرسالة طويلة');
      if (to === userId || !this._gMember(gid, to) || seen.has(to)) throw new MsgError('bad_member', 'عضو غير صالح');
      seen.add(to);
    }
    let replyMid = b.reply_mid ? String(b.reply_mid).slice(0, 40) : null;
    if (replyMid && !this.db.prepare('SELECT 1 FROM gmsgs WHERE mid=? AND gid=?').get(replyMid, gid)) replyMid = null;
    const mid = 'm' + crypto.randomBytes(9).toString('hex'); const ts = Date.now();
    for (const it of items) {
      const info = this.db.prepare('INSERT INTO gmsgs(mid, gid, sender, recipient, text, nonce, reply_mid, ts) VALUES(?,?,?,?,?,?,?,?)').run(mid, gid, userId, it.to, it.ct, it.nonce, replyMid, ts);
      this._event(it.to, 'gmessage', { id: Number(info.lastInsertRowid), mid, gid, from: userId, ct: it.ct, nonce: it.nonce, reply_mid: replyMid, ts });
    }
    this.db.prepare('INSERT INTO audit(ts, user_id, action, peer_id) VALUES(?,?,?,?)').run(ts, userId, 'gsend', gid);
    return { mid, ts, count: items.length };
  };
  P._gPubMsg = function _gPubMsg(r, viewer) {
    return { id: r.id, mid: r.mid, gid: r.gid, from: r.sender, ct: r.deleted_all ? '' : r.text, nonce: r.nonce, reply_mid: r.reply_mid, ts: r.ts, deleted: !!r.deleted_all,
      pinned: !!r.pinned, reactions: (() => { const mine = viewer ? this.db.prepare('SELECT user_id, emoji FROM greactions2 WHERE mid=? AND recipient=?').all(r.mid, viewer).map((x) => ({ user: x.user_id, emoji: x.emoji })) : []; const covered = new Set(mine.map((x) => x.user));
        return this.db.prepare('SELECT user_id, emoji FROM greactions WHERE mid=?').all(r.mid).map((x) => ({ user: x.user_id, emoji: x.emoji })).filter((x) => !covered.has(x.user)).concat(mine); })() };
  };
  /** My copies in a group after `after`; fetching marks them delivered. */
  P.gmessages = function gmessages(userId, gid, { after = 0, limit = 100 } = {}) {
    this._gAdminOf(userId, gid);
    limit = Math.max(1, Math.min(200, +limit || 100));
    const pins = new Set(this.gpinsOf(gid));
    const rows = this.db.prepare('SELECT * FROM gmsgs WHERE gid=? AND recipient=? AND id>? ORDER BY id ASC LIMIT ?').all(gid, userId, +after || 0, limit).map((r) => { r.pinned = pins.has(r.mid) ? 1 : 0; return r; });
    for (const r of rows.filter((x) => !x.delivered)) this.gDeliver(userId, r.id);
    return rows.map((r) => this._gPubMsg(r, userId));
  };
  P.gDeliver = function gDeliver(userId, id) {
    const info = this.db.prepare('UPDATE gmsgs SET delivered=? WHERE id=? AND recipient=? AND delivered IS NULL').run(Date.now(), +id, userId);
    if (info.changes) { const r = this.db.prepare('SELECT sender, mid, gid FROM gmsgs WHERE id=?').get(+id); this._event(r.sender, 'greceipt', { gid: r.gid, user: userId, kind: 'delivered', mids: [r.mid] }); }
    return !!info.changes;
  };
  P.gread = function gread(userId, gid, upto) {
    this._gAdminOf(userId, gid);
    const now = Date.now();
    const rows = this.db.prepare('SELECT id, mid, sender FROM gmsgs WHERE gid=? AND recipient=? AND id<=? AND read IS NULL').all(gid, userId, +upto || 0);
    if (!rows.length) return { changed: 0 };
    this.db.prepare('UPDATE gmsgs SET read=?, delivered=COALESCE(delivered, ?) WHERE gid=? AND recipient=? AND id<=? AND read IS NULL').run(now, now, gid, userId, +upto || 0);
    if (this._rr(userId)) { const by = new Map(); for (const r of rows) (by.get(r.sender) || by.set(r.sender, []).get(r.sender)).push(r.mid); for (const [s, mids] of by) this._event(s, 'greceipt', { gid, user: userId, kind: 'read', mids }); }
    return { changed: rows.length };
  };
  P.gdelete = function gdelete(userId, gid, mid) {
    this._gAdminOf(userId, gid);
    const r = this.db.prepare('SELECT sender, ts FROM gmsgs WHERE mid=? AND gid=? LIMIT 1').get(String(mid), gid);
    if (!r) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    if (r.sender !== userId) throw new MsgError('forbidden', 'تقدر تحذف للجميع رسائلك بس', 403);
    if (Date.now() - r.ts > LIMITS.deleteAllMs) throw new MsgError('too_old', 'فات وقت الحذف للجميع', 403);
    this.db.prepare("UPDATE gmsgs SET deleted_all=1, text='' WHERE mid=?").run(String(mid));
    this.db.prepare('DELETE FROM greactions WHERE mid=?').run(String(mid));
    this.db.prepare('DELETE FROM greactions2 WHERE mid=?').run(String(mid));
    for (const m of this._gMembers(gid)) this._event(m.id, 'gdeleted', { gid, mid: String(mid) });
    return { ok: true };
  };
  /** Pin a message in the group (max 3, WhatsApp-style); every member gets the event. */
  P.gpin = function gpin(userId, gid, mid, on = true) {
    this._gAdminOf(userId, gid); // any member may pin (WhatsApp default)
    const r = this.db.prepare('SELECT 1 FROM gmsgs WHERE mid=? AND gid=? LIMIT 1').get(String(mid), String(gid));
    if (!r) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    if (on) {
      const n = Number(this.db.prepare('SELECT COUNT(*) n FROM gpins WHERE gid=?').get(String(gid)).n);
      if (n >= 3 && !this.db.prepare('SELECT 1 FROM gpins WHERE gid=? AND mid=?').get(String(gid), String(mid))) throw new MsgError('too_many', 'الحد 3 رسائل مثبتة في المجموعة');
      this.db.prepare('INSERT OR IGNORE INTO gpins(gid, mid, by, ts) VALUES(?,?,?,?)').run(String(gid), String(mid), userId, Date.now());
    } else this.db.prepare('DELETE FROM gpins WHERE gid=? AND mid=?').run(String(gid), String(mid));
    for (const m of this._gMembers(gid)) this._event(m.id, 'gpinned', { gid: String(gid), mid: String(mid), on: !!on, by: userId });
    return { ok: true };
  };
  /** Per-member delivered/read times for one message the caller sent. */
  P.gReceipts = function gReceipts(userId, gid, mid) {
    this._gAdminOf(userId, gid);
    const rows = this.db.prepare('SELECT sender, recipient, delivered, read FROM gmsgs WHERE gid=? AND mid=?').all(String(gid), String(mid));
    if (!rows.length) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    if (rows[0].sender !== userId) throw new MsgError('forbidden', 'معلومات الرسالة لمرسلها بس', 403);
    return { receipts: rows.map((r) => ({ id: r.recipient, name: this.name(r.recipient), delivered: r.delivered || null, read: r.read && this._rr(r.recipient) ? r.read : null })) };
  };
  P.gstar = function gstar(userId, gid, mid, on = true) {
    this._gAdminOf(userId, gid); // membership check (name kept from the pins work)
    const r = this.db.prepare('SELECT 1 FROM gmsgs WHERE mid=? AND gid=? LIMIT 1').get(String(mid), String(gid));
    if (!r) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    const peer = 'g:' + String(gid);
    if (on) this.db.prepare('INSERT OR IGNORE INTO stars(user_id, peer, ref, ts) VALUES(?,?,?,?)').run(userId, peer, String(mid), Date.now());
    else this.db.prepare('DELETE FROM stars WHERE user_id=? AND peer=? AND ref=?').run(userId, peer, String(mid));
    this._event(userId, 'star', { peer, ref: String(mid), on: !!on });
    return { ok: true };
  };
  P.gpinsOf = function gpinsOf(gid) { return this.db.prepare('SELECT mid FROM gpins WHERE gid=? ORDER BY ts').all(String(gid)).map((r) => r.mid); };
  P.greact = function greact(userId, gid, mid, emoji, items) {
    this._gAdminOf(userId, gid);
    if (!this.db.prepare('SELECT 1 FROM gmsgs WHERE mid=? AND gid=? AND deleted_all=0 LIMIT 1').get(String(mid), gid)) throw new MsgError('not_found', 'الرسالة غير موجودة', 404);
    emoji = String(emoji || '');
    if (emoji && (emoji.length > 24 || /[\u0000-\u001f\t]/.test(emoji))) throw new MsgError('bad_emoji', 'تفاعل غير مدعوم'); // any picker emoji; encrypted copies bypass this
    const enc = new Map(); // member -> packed encrypted copy for members on the new app
    for (const it of Array.isArray(items) ? items : []) {
      const to = String(it?.to || ''), e = String(it?.e || '');
      if (!to || !this._gMember(gid, to) || !e.startsWith('\u0001E') || e.length > 260 || e.slice(2).split('\t').length !== 2) continue;
      enc.set(to, e);
    }
    if (emoji || enc.size) {
      if (emoji) this.db.prepare('INSERT INTO greactions(mid, user_id, emoji, ts) VALUES(?,?,?,?) ON CONFLICT(mid, user_id) DO UPDATE SET emoji=excluded.emoji, ts=excluded.ts').run(String(mid), userId, emoji, Date.now());
      for (const [to, e] of enc) this.db.prepare('INSERT INTO greactions2(mid, user_id, recipient, emoji, ts) VALUES(?,?,?,?,?) ON CONFLICT(mid, user_id, recipient) DO UPDATE SET emoji=excluded.emoji, ts=excluded.ts').run(String(mid), userId, to, e, Date.now());
    } else {
      this.db.prepare('DELETE FROM greactions WHERE mid=? AND user_id=?').run(String(mid), userId);
      this.db.prepare('DELETE FROM greactions2 WHERE mid=? AND user_id=?').run(String(mid), userId);
    }
    for (const m of this._gMembers(gid)) {
      if (m.id === userId) continue;
      const e = enc.get(m.id);
      // Capable members get their encrypted copy (or a removal); old clients keep the plaintext form they understand.
      this._event(m.id, 'greaction', { gid, mid: String(mid), user: userId, emoji: e || emoji });
    }
    return { ok: true };
  };
  /** Typing in a group: ephemeral event to the other members, nothing stored. */
  P.gTyping = function gTyping(userId, gid) {
    this._gAdminOf(userId, gid);
    const k = 'g' + gid + '>' + userId; const now = Date.now();
    if (this.typing.has(k) && now - this.typing.get(k) < 3000) return { ok: true };
    this.typing.set(k, now);
    for (const m of this._gMembers(gid)) if (m.id !== userId) this._event(m.id, 'gtyping', { gid, user: userId, name: this.name(userId) }, false);
    return { ok: true };
  };
  P.gPrune = function gPrune(now = Date.now()) {
    this.db.prepare('DELETE FROM gmsgs WHERE delivered IS NOT NULL AND ts<?').run(now - LIMITS.msgKeepDays * 24 * 3600e3);
    this.db.prepare('DELETE FROM greactions WHERE mid NOT IN (SELECT mid FROM gmsgs)').run();
  };

  /** Grant every current member access to a blob the sender uploaded (media in groups). New joiners after the share get no access. */
  P.gShareBlob = function gShareBlob(userId, gid, blobId) {
    this._gAdminOf(userId, gid);
    this.blobFor(userId, blobId);
    for (const m of this._gMembers(gid)) if (m.id !== userId) this.db.prepare('INSERT OR IGNORE INTO blob_access(blob_id, user_id) VALUES(?,?)').run(String(blobId), m.id);
    return { ok: true };
  };

  /** HTTP routes: returns a result object, or undefined when the path is not a group route. */
  M.groupRoute = async function groupRoute(m, me, req, p, seg, u, body) {
    if (p === '/m/groups' && req.method === 'GET') return { groups: m.groupsOf(me) };
    if (p === '/m/groups' && req.method === 'POST') return m.createGroup(me, await body());
    if (seg[1] !== 'groups' || !seg[2]) return undefined;
    const gid = String(seg[2]), act = seg[3] || '';
    if (!act && req.method === 'GET') return m.getGroup(me, gid);
    if (act === 'keys' && req.method === 'GET') return m.groupKeys(me, gid);
    if (act === 'receipts' && req.method === 'GET') return m.gReceipts(me, gid, String(u.searchParams.get('mid') || ''));
    if (act === 'messages' && req.method === 'GET') return { messages: m.gmessages(me, gid, { after: +u.searchParams.get('after') || 0, limit: +u.searchParams.get('limit') || 100 }) };
    if (seg[3] === 'blob' && seg[5] === 'share' && req.method === 'POST') return m.gShareBlob(me, gid, String(seg[4] || ''));
    if (req.method !== 'POST') return undefined;
    const b = await body();
    switch (act) {
      case 'send': return m.gsend(me, gid, b);
      case 'typing': return m.gTyping(me, gid);
      case 'read': return m.gread(me, gid, b.upto);
      case 'add': return m.groupAdd(me, gid, b.ids);
      case 'remove': return m.groupRemove(me, gid, b.id);
      case 'leave': return m.groupRemove(me, gid, me);
      case 'rename': return m.groupRename(me, gid, b.name, b.nameItems);
      case 'admin': return m.groupAdmin(me, gid, b.id, b.on !== false);
      case 'delete': return m.groupDelete(me, gid);
      case 'delmsg': return m.gdelete(me, gid, b.mid);
      case 'react': return m.greact(me, gid, b.mid, b.emoji, b.items);
      case 'pin': return m.gpin(me, gid, b.mid, true);
      case 'star': return m.gstar(me, gid, b.mid, b.on !== false);
      case 'unpin': return m.gpin(me, gid, b.mid, false);
      default: return undefined;
    }
  };
}
