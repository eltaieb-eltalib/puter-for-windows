// (211) Timed reminders and scheduled tasks.
//
// «ذكّرني الساعة 6 أشرب الدوا» / «كل يوم الساعة 8 الصبح ابعتلي ملخص»
// were impossible: job_* are background processes, not timed triggers.
// A ReminderStore keeps the entries in <workspace>/.puter-agent/reminders.json;
// the Telegram channel ticks it every 30s and fires what is due — a plain
// reminder is sent as a message, a scheduled task runs through the agent.
//
// Times are stored as epoch ms. The user speaks in Sudan local time
// (Africa/Khartoum, UTC+2, no DST), so the tool accepts local wall time and
// converts; recurring entries advance by exactly 24h / 7d.

import fs from 'node:fs';
import path from 'node:path';

export const KHARTOUM_OFFSET_MS = 2 * 60 * 60 * 1000; // UTC+2, no DST

/** Parse "YYYY-MM-DDTHH:mm" (optionally :SS) as Sudan local wall time → epoch ms. */
export function parseKhartoumLocal(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)) - KHARTOUM_OFFSET_MS;
  if (Number.isNaN(ms)) return null;
  return ms;
}

export class ReminderStore {
  constructor(workspace) {
    this.file = path.join(workspace, '.puter-agent', 'reminders.json');
    this.items = null; // lazy
  }

  _load() {
    if (this.items) return;
    this.items = [];
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(j)) this.items = j.filter((r) => r && Number.isFinite(r.atMs) && r.text);
    } catch { /* missing or corrupt file: start empty */ }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.items, null, 1));
    fs.renameSync(tmp, this.file);
  }

  /** Add an entry. kind: 'remind' (send the text) or 'task' (run the agent with the text). */
  add({ chatId, text, atMs, recur = null, kind = 'remind', attempts = 0 }) {
    this._load();
    const id = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const item = { id, chatId: String(chatId ?? 'local'), text: String(text), atMs, recur, kind, attempts };
    this.items.push(item);
    this._save();
    return item;
  }

  list(chatId = null) {
    this._load();
    return this.items
      .filter((r) => !chatId || r.chatId === String(chatId))
      .sort((a, b) => a.atMs - b.atMs);
  }

  /** Cancel by id, or by a text fragment when id is null. Returns the removed entries. */
  cancel({ id = null, query = null, chatId = null }) {
    this._load();
    const q = String(query ?? '').toLowerCase();
    const hit = this.items.filter((r) =>
      (!chatId || r.chatId === String(chatId)) &&
      (id ? r.id === id : q && r.text.toLowerCase().includes(q)));
    if (hit.length) {
      const drop = new Set(hit.map((r) => r.id));
      this.items = this.items.filter((r) => !drop.has(r.id));
      this._save();
    }
    return hit;
  }

  /**
   * Return the entries due at nowMs and advance the store past them:
   * recurring entries move to their next fire, one-shots are removed.
   */
  takeDue(nowMs) {
    this._load();
    const due = [];
    const keep = [];
    for (const r of this.items) {
      if (r.atMs <= nowMs) {
        due.push(r);
        if (r.recur === 'daily' || r.recur === 'weekly') {
          const step = r.recur === 'daily' ? 24 * 3600e3 : 7 * 24 * 3600e3;
          let next = r.atMs + step;
          while (next <= nowMs) next += step; // never fire twice for missed cycles
          keep.push({ ...r, atMs: next });
        }
      } else keep.push(r);
    }
    if (due.length) { this.items = keep; this._save(); }
    return due;
  }
}
