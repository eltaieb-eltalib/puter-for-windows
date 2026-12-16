// (239) Owner-managed model/key pool.
//
// The owner adds provider+model+API-key entries from the admin panel; members
// are distributed across the enabled entries automatically (sticky assignment,
// least-used first), with failover to another entry on 429/quota errors.
//
// Security contract (his 3:20:39): keys enter only through the owner panel
// over HTTPS, are stored AES-256-GCM encrypted at rest, are never written to
// the repo/logs/chat, and are never returned to the browser after saving —
// the panel shows only the last 4 characters. Owner-only; members can never
// read them (all routes are behind the owner session check in server.js).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createProvider, PROVIDER_NAMES } from '../providers/provider-manager.js';

const COOLDOWN_MS = 5 * 60e3; // a failing key rests 5 minutes before reuse

export class ModelPool {
  constructor(workspace, { log = () => {}, providerFactory = createProvider } = {}) {
    this.file = path.join(workspace, '.puter-agent', 'model-pool.json');
    this.keyFile = path.join(workspace, '.puter-agent', 'model-pool.key');
    this.state = null;
    this.log = log;
    this.providerFactory = providerFactory;
  }

  _load() {
    if (this.state) return;
    this.state = { entries: [], assignments: {} };
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.state = { ...this.state, ...j };
    } catch { /* first run */ }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // AES-256-GCM master key: PUTER_KEYS_SECRET env (any passphrase, hashed) or a
  // generated random key file next to the data (0600, gitignored with the rest
  // of .puter-agent/). Never logged, never leaves the server.
  _master() {
    const env = String(process.env.PUTER_KEYS_SECRET ?? '').trim();
    if (env) return crypto.createHash('sha256').update(env).digest();
    try {
      return Buffer.from(fs.readFileSync(this.keyFile, 'utf8').trim(), 'hex');
    } catch {
      const key = crypto.randomBytes(32);
      fs.mkdirSync(path.dirname(this.keyFile), { recursive: true });
      fs.writeFileSync(this.keyFile, key.toString('hex'), { mode: 0o600 });
      return key;
    }
  }

  _encrypt(plain) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this._master(), iv);
    const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
  }

  _decrypt(enc) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', this._master(), Buffer.from(enc.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
  }

  /** Add an entry. Returns { ok, entry? , reason? }. The key is validated loosely (non-empty) and encrypted at once. */
  add({ provider, model, key }) {
    this._load();
    provider = String(provider ?? '').trim().toLowerCase();
    model = String(model ?? '').trim();
    key = String(key ?? '').trim();
    if (!PROVIDER_NAMES.includes(provider)) return { ok: false, reason: 'provider' };
    if (!model) return { ok: false, reason: 'model' };
    if (provider !== 'puter' && key.length < 8) return { ok: false, reason: 'key' };
    // (260) Same key twice is refused, compared by hash (never the key itself).
    if (key) { const dup = this.findByKey(key); if (dup) return { ok: false, reason: 'duplicate', existing: { id: dup.id, provider: dup.provider, model: dup.model, last4: dup.last4 } }; }
    const entry = {
      id: crypto.randomBytes(6).toString('hex'),
      keyHash: key ? this._khash(key) : '',
      provider, model,
      keyEnc: key ? this._encrypt(key) : null,
      last4: key ? key.slice(-4) : '',
      enabled: true,
      createdAt: new Date().toISOString(),
      reqCount: 0, failCount: 0, cooldownUntil: 0, lastError: '',
    };
    this.state.entries.push(entry);
    this.log(`pool: added ${provider}/${model} (…${entry.last4 || 'no-key'})`);
    this._save();
    return { ok: true, entry: this._view(entry) };
  }

  setModel(id, model) {
    this._load();
    const e = this.state.entries.find((x) => x.id === id);
    model = String(model ?? '').trim();
    if (!e) return { ok: false, reason: 'not_found' };
    if (!model) return { ok: false, reason: 'model' };
    e.model = model; e.cooldownUntil = 0; e.lastError = '';
    this._save();
    return { ok: true };
  }

  _khash(key) { return crypto.createHash('sha256').update('puter-pool-key:' + String(key).trim()).digest('hex'); }

  /** Hash of an entry's key; entries saved before (260) are hashed once from their decrypted key and remembered. */
  _hashOf(e) {
    if (e.keyHash != null && e.keyHash !== '') return e.keyHash;
    if (!e.keyEnc) return '';
    try { e.keyHash = this._khash(this._decrypt(e.keyEnc)); this._save(); } catch { return ''; }
    return e.keyHash;
  }

  findByKey(key) {
    this._load();
    const h = this._khash(key);
    return this.state.entries.find((e) => this._hashOf(e) === h) ?? null;
  }

  setEnabled(id, enabled = true) {
    this._load();
    const e = this.state.entries.find((x) => x.id === id);
    if (!e) return { ok: false, reason: 'not_found' };
    e.enabled = !!enabled;
    if (!enabled) { // drop sticky assignments pointing at a disabled entry
      for (const [chatId, entryId] of Object.entries(this.state.assignments)) if (entryId === id) delete this.state.assignments[chatId];
    }
    this._save();
    return { ok: true };
  }

  remove(id) {
    this._load();
    const e = this.state.entries.find((x) => x.id === id);
    if (!e) return { ok: false, reason: 'not_found' };
    this.state.entries = this.state.entries.filter((x) => x.id !== id);
    for (const [chatId, entryId] of Object.entries(this.state.assignments)) if (entryId === id) delete this.state.assignments[chatId];
    this.log(`pool: removed ${e.provider}/${e.model} (…${e.last4 || 'no-key'})`);
    this._save();
    return { ok: true };
  }

  _view(e) {
    // (260) duplicateOf: id of the EARLIER entry that holds the same key (flags old duplicates).
    const h = e.keyEnc ? this._hashOf(e) : '';
    const first = h ? this.state.entries.find((x) => x.keyEnc && this._hashOf(x) === h) : null;
    return {
      duplicateOf: first && first.id !== e.id ? first.id : null,
      id: e.id, provider: e.provider, model: e.model, last4: e.last4, enabled: !!e.enabled,
      createdAt: e.createdAt, reqCount: e.reqCount ?? 0, failCount: e.failCount ?? 0,
      healthy: !!e.enabled && (e.cooldownUntil ?? 0) < Date.now(),
      cooldownUntil: e.cooldownUntil ?? 0, lastError: e.lastError ?? '',
      assignedMembers: Object.entries(this.state.assignments).filter(([, v]) => v === e.id).length,
    };
  }

  /** Sanitized list for the panel — never contains key material. */
  list() {
    this._load();
    return this.state.entries.map((e) => this._view(e));
  }

  /** Enabled entries usable right now (not in cooldown), optionally narrowed to allowed ids. */
  candidates({ allowedIds = null } = {}) {
    this._load();
    const allow = Array.isArray(allowedIds) && allowedIds.length ? new Set(allowedIds) : null;
    return this.state.entries.filter((e) => e.enabled && (e.cooldownUntil ?? 0) < Date.now() && (!allow || allow.has(e.id)));
  }

  /** Load for balancing: requests served + chats currently sticking to the entry. */
  _loadOf(e) {
    const stuck = Object.values(this.state.assignments).filter((v) => v === e.id).length;
    return (e.reqCount ?? 0) + stuck;
  }

  /** Sticky, least-used assignment for a chat. Returns the entry or null when the pool is empty. */
  assign(chatId, { allowedIds = null } = {}) {
    this._load();
    const key = String(chatId);
    const current = this.state.assignments[key];
    const ok = this.candidates({ allowedIds });
    const held = current && ok.find((e) => e.id === current);
    if (held) return held;
    if (!ok.length) {
      // All allowed entries cooling down: fall back to any enabled allowed entry.
      const allow = Array.isArray(allowedIds) && allowedIds.length ? new Set(allowedIds) : null;
      const any = this.state.entries.filter((e) => e.enabled && (!allow || allow.has(e.id)));
      if (!any.length) return null;
      const pick = any.reduce((a, b) => (this._loadOf(a) <= this._loadOf(b) ? a : b));
      this.state.assignments[key] = pick.id;
      this._save();
      return pick;
    }
    const pick = ok.reduce((a, b) => (this._loadOf(a) <= this._loadOf(b) ? a : b));
    this.state.assignments[key] = pick.id;
    this._save();
    return pick;
  }

  /** Failover: rest the failing entry and hand the chat a different one. */
  markBad(id, err = '') {
    this._load();
    const e = this.state.entries.find((x) => x.id === id);
    if (!e) return;
    e.failCount = (e.failCount ?? 0) + 1;
    e.cooldownUntil = Date.now() + COOLDOWN_MS;
    e.lastError = String(err).slice(0, 160);
    this.log(`pool: ${e.provider}/${e.model} (…${e.last4 || 'no-key'}) cooling down 5m after: ${e.lastError}`);
    this._save();
  }

  reassign(chatId, { allowedIds = null } = {}) {
    this._load();
    delete this.state.assignments[String(chatId)];
    return this.assign(chatId, { allowedIds });
  }

  recordUse(id) {
    this._load();
    const e = this.state.entries.find((x) => x.id === id);
    if (!e) return;
    e.reqCount = (e.reqCount ?? 0) + 1;
    this._save();
  }

  /** Decrypted key for one entry — server-side use only (PoolProvider). */
  keyFor(id) {
    this._load();
    const e = this.state.entries.find((x) => x.id === id);
    if (!e?.keyEnc) return null;
    return this._decrypt(e.keyEnc);
  }

  /**
   * (245, his 3:36:45) Live model list for a provider+key, cached 1h. The key
   * is used for the fetch only — the cache is keyed by its hash and the plain
   * key is never stored. The panel falls back to manual entry on any error.
   */
  async modelsFor(provider, key) {
    provider = String(provider ?? '').trim().toLowerCase();
    if (!PROVIDER_NAMES.includes(provider)) return { ok: false, error: 'unknown provider' };
    if (provider === 'puter') return { ok: false, error: 'no key needed for puter — type the model name' };
    const k = String(key ?? '').trim();
    if (k.length < 8) return { ok: false, error: 'key too short' };
    const ck = `${provider}:${crypto.createHash('sha256').update(k).digest('hex').slice(0, 16)}`;
    this._load();
    this.state.modelCache = this.state.modelCache ?? {};
    const hit = this.state.modelCache[ck];
    if (hit && Date.now() - hit.at < 3600e3) return { ok: true, models: hit.models, cached: true };
    try {
      const p = this.providerFactory(provider, { apiKey: k });
      const list = await p.listModels();
      const models = [...new Set((list ?? []).map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean))].sort().slice(0, 500);
      if (!models.length) return { ok: false, error: 'provider returned no models' };
      this.state.modelCache[ck] = { models, at: Date.now() };
      this._save();
      return { ok: true, models };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 120) };
    }
  }
}

const QUOTA_RE = /429|quota|resource_exhausted|rate.?limit|too many|insufficient|exceeded/i;

export function isQuotaError(e) {
  const msg = `${e?.status ?? ''} ${e?.kind ?? ''} ${e?.message ?? e}`;
  return QUOTA_RE.test(msg);
}

/**
 * A provider facade for member chats: resolves the chat's sticky pool entry on
 * every call, creates the real provider with that entry's key, and fails over
 * to another entry on 429/quota errors. The agent never sees key material.
 */
export class PoolProvider {
  constructor(pool, chatId, { allowedIds = null, log = () => {} } = {}) {
    this.pool = pool;
    this.chatId = String(chatId);
    this.allowedIds = allowedIds;
    this.log = log;
    this.name = 'pool';
    this.defaultMaxTokens = undefined;
    this._providers = new Map(); // entryId -> provider instance (SDK reuse)
  }

  // (274) ROOT CAUSE of the member crash «reading 'chat'»: providers built per pool entry were
  // never connect()ed (the SDK client stays undefined until then), so every member model call died.
  async _providerFor(entry) {
    let p = this._providers.get(entry.id);
    if (!p) {
      p = createProvider(entry.provider, { apiKey: this.pool.keyFor(entry.id) ?? undefined });
      if (!p || typeof p.chat !== 'function') throw new Error(`model provider "${entry.provider}" is not available`);
      if (typeof p.connect === 'function') await p.connect();
      this._providers.set(entry.id, p);
    }
    return p;
  }

  async connect() { /* underlying providers connect lazily */ }

  async listModels() { return []; }

  async chat(opts = {}) {
    const entry = this.pool.assign(this.chatId, { allowedIds: this.allowedIds });
    if (!entry) throw new Error('No model is available right now. The owner has not added any API keys yet.');
    try {
      const r = await (await this._providerFor(entry)).chat({ ...opts, model: entry.model });
      this.pool.recordUse(entry.id);
      return r;
    } catch (e) {
      if (!isQuotaError(e)) throw e;
      this.pool.markBad(entry.id, e?.message);
      const next = this.pool.reassign(this.chatId, { allowedIds: this.allowedIds });
      if (!next || next.id === entry.id) throw e; // nothing else to fail over to
      this.log(`pool: failover for chat ${this.chatId} → ${next.provider}/${next.model} (…${next.last4 || 'no-key'})`);
      const r = await (await this._providerFor(next)).chat({ ...opts, model: next.model });
      this.pool.recordUse(next.id);
      return r;
    }
  }
}
