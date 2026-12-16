// (277) Pure-JS/WASM SQLite (vendored sql.js, MIT) so the messenger works on Node 20 with no native build
// and no node:sqlite. API mirrors the small part of node:sqlite's DatabaseSync that messenger.js uses.
// The DB lives in memory and is written to its file (atomic rename) shortly after each change.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const initSqlJs = createRequire(import.meta.url)('./vendor/sql-wasm.cjs');
const SQL = await initSqlJs({ wasmBinary: fs.readFileSync(path.join(here, 'vendor', 'sql-wasm.wasm')) });

const live = new Set();
process.on('exit', () => { for (const d of live) d.flush(); });

export class DatabaseSync {
  constructor(file) {
    this.file = file === ':memory:' ? null : file;
    let data;
    if (this.file) { try { data = fs.readFileSync(this.file); } catch { /* new db */ } }
    this.db = new SQL.Database(data);
    this.dirty = false; this.timer = null;
    live.add(this);
  }
  _touch() {
    if (!this.file || this.dirty) return;
    this.dirty = true;
    this.timer = setTimeout(() => this.flush(), 800); this.timer.unref?.();
  }
  flush() {
    clearTimeout(this.timer); this.timer = null;
    if (!this.file || !this.dirty || !this.db) return;
    this.dirty = false;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, Buffer.from(this.db.export()), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  exec(sql) { this.db.exec(sql); this._touch(); }
  prepare(sql) {
    const self = this;
    const norm = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? +v : v));
    const rows = (p) => {
      const st = self.db.prepare(sql); const out = [];
      try { st.bind(norm(p)); while (st.step()) out.push(st.getAsObject()); } finally { st.free(); }
      return out;
    };
    return {
      get: (...p) => rows(p)[0],
      all: (...p) => rows(p),
      run: (...p) => {
        self.db.run(sql, norm(p));
        const changes = self.db.getRowsModified();
        const lastInsertRowid = self.db.exec('SELECT last_insert_rowid()')[0].values[0][0];
        self._touch();
        return { changes, lastInsertRowid };
      },
    };
  }
  close() { this.flush(); live.delete(this); try { this.db.close(); } catch { /* closed */ } this.db = null; }
}
