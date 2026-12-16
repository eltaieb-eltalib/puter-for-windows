// (250) Per-member disk quota. Sizes are cached ~30s so a burst of writes does
// not walk the tree each time. A global guard also refuses member writes when
// the whole data volume is nearly full (server ceiling is about 1 GB).
import fs from 'node:fs';
import path from 'node:path';

const cache = new Map(); // root -> { at, bytes }
export const WRITE_TOOLS = new Set(['create_file', 'edit_file', 'multi_edit', 'move_file', 'create_directory', 'docx_make_report', 'docx_create', 'docx_format', 'docx_format_document', 'docx_build_analysis_chapter', 'docx_cover', 'docx_toc', 'docx_export', 'logo_download', 'download_song', 'memory_write']);

export function dirSize(root, { maxFiles = 50000 } = {}) {
  let total = 0, seen = 0;
  const stack = [root];
  while (stack.length && seen < maxFiles) {
    const d = stack.pop();
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name); seen++;
      try { if (e.isDirectory()) stack.push(p); else if (e.isFile()) total += fs.statSync(p).size; } catch {}
    }
  }
  return total;
}

export function usedBytes(root, ttlMs = 30000, now = Date.now()) {
  const c = cache.get(root);
  if (c && now - c.at < ttlMs) return c.bytes;
  const bytes = dirSize(root);
  cache.set(root, { at: now, bytes });
  return bytes;
}
export function resetQuotaCache(root) { if (root) cache.delete(root); else cache.clear(); }

/** Returns an Arabic refusal string, or null when the write may proceed. */
export function quotaRefusal({ root, capBytes, globalRoot = null, globalCapBytes = 0 }, ttlMs) {
  if (capBytes > 0) {
    const used = usedBytes(root, ttlMs);
    if (used >= capBytes) return `مساحتك ممتلئة (${Math.round(used / 1048576)} من ${Math.round(capBytes / 1048576)} ميغا). احذف ملفات قديمة ثم أعد المحاولة.`;
  }
  if (globalRoot && globalCapBytes > 0) {
    const all = usedBytes(globalRoot, ttlMs);
    if (all >= globalCapBytes) return 'مساحة السيرفر شبه ممتلئة الآن، الكتابة متوقفة مؤقتا للأعضاء. حاول لاحقا.';
  }
  return null;
}
