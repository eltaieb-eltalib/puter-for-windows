// (197) Routine housekeeping: identical duplicate audio files in downloads/
// are removed (one copy kept), silently, no asking. Only byte-identical files
// are ever deleted — same size AND same SHA-256 — never a similar name alone.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const AUDIO_EXT = new Set(['.m4a', '.mp3', '.opus', '.ogg', '.oga', '.webm', '.aac', '.wav', '.flac']);

const sha256 = async (file) => {
  const h = crypto.createHash('sha256');
  const fh = await fs.open(file, 'r');
  try {
    for await (const chunk of fh.createReadStream()) h.update(chunk);
  } finally { await fh.close().catch(() => {}); }
  return h.digest('hex');
};

/** Returns { removed: string[] } (paths of deleted duplicates). Never throws. */
export async function dedupeAudioFiles(dir) {
  const removed = [];
  try {
    const names = await fs.readdir(dir);
    const files = [];
    for (const n of names) {
      if (!AUDIO_EXT.has(path.extname(n).toLowerCase())) continue;
      const abs = path.join(dir, n);
      const st = await fs.stat(abs).catch(() => null);
      if (st?.isFile() && st.size > 0) files.push({ abs, name: n, size: st.size, mtime: st.mtimeMs });
    }
    const bySize = new Map();
    for (const f of files) { if (!bySize.has(f.size)) bySize.set(f.size, []); bySize.get(f.size).push(f); }
    for (const group of bySize.values()) {
      if (group.length < 2) continue;
      const byHash = new Map();
      for (const f of group) {
        const h = await sha256(f.abs).catch(() => null);
        if (!h) continue;
        if (!byHash.has(h)) byHash.set(h, []);
        byHash.get(h).push(f);
      }
      for (const same of byHash.values()) {
        if (same.length < 2) continue;
        // Keep the cleanest name (no « (1)»/«copy» marker), then the shortest, then the oldest.
        const mark = (n) => (/\(\d+\)|copy|نسخة/i.test(n) ? 1 : 0);
        same.sort((a, b) => mark(a.name) - mark(b.name) || a.name.length - b.name.length || a.mtime - b.mtime);
        for (const dup of same.slice(1)) {
          try { await fs.unlink(dup.abs); removed.push(dup.abs); } catch { /* leave it */ }
        }
      }
    }
  } catch { /* no downloads folder: nothing to do */ }
  return { removed };
}

/** Fire-and-forget: never blocks a reply. */
export const dedupeDownloadsSoon = (workspace, log = () => {}) => {
  if (!workspace) return;
  setImmediate(() => {
    dedupeAudioFiles(path.join(workspace, 'downloads'))
      .then((r) => { if (r.removed.length) log(`housekeeping: removed ${r.removed.length} duplicate audio file(s)`); })
      .catch(() => {});
  });
};
