import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { resolvePath, requireApproval, display, recordChange } from './helpers.js';
import { loadDocx, getText, splitBody, paraText, hasArabic } from '../documents/ooxml.js';
import { renderPdf, run, which, findWordcraft } from '../documents/renderer.js';

// render_check: turn a .docx (or a PDF) into page images and run the automatic checks a person would do by eye.
// It never needs the model to read a PDF: the checks are plain code, so a small model can rely on them.

const normFont = (s) => s.replace(/^[A-Z]{6}\+/, '').replace(/[-_,\s]?(Bold|Italic|Regular|MT|PS)\b.*$/i, '').replace(/[\s_-]/g, '').toLowerCase();

/** Parse a binary PGM (P5) from pdftoppm -gray. */
export function parsePgm(buf) {
  let i = 0;
  const tok = () => { while (/\s/.test(String.fromCharCode(buf[i]))) i++; let s = ''; while (i < buf.length && !/\s/.test(String.fromCharCode(buf[i]))) s += String.fromCharCode(buf[i++]); return s; };
  if (tok() !== 'P5') return null;
  const w = +tok(), h = +tok(); tok(); i++;
  return { w, h, data: buf.subarray(i, i + w * h) };
}

/** Ink statistics of one page image: bounding box and fraction of dark pixels. */
export function inkStats({ w, h, data }, threshold = 200) {
  let minX = w, minY = h, maxX = -1, maxY = -1, dark = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[y * w + x] < threshold) { dark++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  return { dark, ratio: dark / (w * h), bbox: dark ? { x0: minX / w, y0: minY / h, x1: (maxX + 1) / w, y1: (maxY + 1) / h } : null };
}

const arWords = (s) => (s.normalize('NFKC').match(/[\u0621-\u064A]{4,}/g) ?? []);
/** Do Arabic words come out in logical order (found as-is) or reversed (visual order, a sign of broken shaping/bidi)? */
export function reversedArabicRatio(docText, pdfText) {
  const words = [...new Set(arWords(docText))].slice(0, 400);
  if (words.length < 8) return null;
  const pdfSet = new Set(arWords(pdfText));
  let fwd = 0, rev = 0;
  for (const w of words) { if (pdfSet.has(w)) fwd++; else if (pdfSet.has([...w].reverse().join(''))) rev++; }
  return { checked: words.length, found: fwd, reversed: rev };
}

function pagesFromRange(spec, total) {
  if (!spec || spec === 'all') return Array.from({ length: total }, (_, i) => i + 1);
  const out = new Set();
  for (const part of String(spec).split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!m) throw new ToolError('pages must look like "1-3,7" or "all".');
    for (let p = +m[1]; p <= +(m[2] ?? m[1]); p++) if (p >= 1 && p <= total) out.add(p);
  }
  return [...out].sort((a, b) => a - b);
}

export async function analyzePdf(pdf, { docxText = '', expectFont = null, rtl = false, imageDir, dpi = 60, imagePages = 'all', maxImages = 8, signal }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const result = { pages: 0 };
  const info = await run('pdfinfo', [pdf], { signal });
  if (info.code !== 0) { add('poppler', 'skipped', 'pdfinfo (poppler-utils) is not installed, so only the file was produced. Install poppler to get page checks.'); return { ...result, checks }; }
  result.pages = +/Pages:\s+(\d+)/.exec(info.out)?.[1] || 0;
  const size = /Page size:\s+([\d.]+) x ([\d.]+)/.exec(info.out);
  if (size) { const [w, h] = [+size[1], +size[2]]; result.pageSize = Math.abs(w - 595) < 6 && Math.abs(h - 842) < 6 ? 'A4' : Math.abs(w - 612) < 6 && Math.abs(h - 792) < 6 ? 'Letter' : `${w}x${h}pt`; }

  const fontsOut = await run('pdffonts', [pdf], { signal });
  if (fontsOut.code === 0) {
    const rows = fontsOut.out.split('\n').slice(2).filter(Boolean).map((l) => { const c = l.trim().split(/\s+/); return { name: c[0], emb: /\byes\b/.test(l.slice(l.indexOf(c[0]) + c[0].length).split(/\s{2,}/).join(' ').slice(0, 60)) || / yes /.test(l) }; });
    result.fonts = [...new Set(rows.map((r) => r.name.replace(/^[A-Z]{6}\+/, '')))];
    const bad = rows.filter((r) => !r.emb);
    add('fonts embedded', bad.length ? 'warn' : 'pass', bad.length ? `${bad.length} font(s) not embedded` : `${result.fonts.length} font(s), all embedded`);
    if (expectFont) {
      const want = normFont(expectFont);
      const hit = result.fonts.some((f) => normFont(f).includes(want) || want.includes(normFont(f)));
      add('expected font', hit ? 'pass' : 'fail', hit ? `${expectFont} is in the PDF` : `${expectFont} is NOT in the PDF (got: ${result.fonts.slice(0, 4).join(', ')}). The renderer substituted another font, so page breaks and page numbers will differ from Word. Install the font and render again.`);
    }
  }

  const txt = await run('pdftotext', ['-layout', pdf, '-'], { signal, timeout: 120000 });
  if (txt.code === 0) {
    const pagesText = txt.out.split('\f');
    if (pagesText.length && !pagesText[pagesText.length - 1].trim()) pagesText.pop();
    const blank = pagesText.map((t, i) => (t.replace(/\s/g, '').length < 4 ? i + 1 : 0)).filter(Boolean);
    add('blank pages', blank.length ? 'warn' : 'pass', blank.length ? `page(s) ${blank.slice(0, 10).join(', ')} have no text` : 'none');
    if (rtl && docxText) {
      const r = reversedArabicRatio(docxText, txt.out);
      if (r) add('arabic order', r.reversed > r.found ? 'fail' : 'pass', r.reversed > r.found ? `${r.reversed} of ${r.checked} words appear reversed (letters in visual order): shaping/bidi problem in this renderer` : `${r.found} of ${r.checked} words read in logical order`);
    }
  }

  // page images + ink checks
  await fs.mkdir(imageDir, { recursive: true });
  const stem = path.join(imageDir, 'ink');
  const g = await run('pdftoppm', ['-gray', '-r', '30', pdf, stem], { signal, timeout: 120000 });
  if (g.code === 0) {
    const files = (await fs.readdir(imageDir)).filter((f) => /^ink-\d+\.pgm$/.test(f)).sort();
    const edge = [], empty = [], tall = [];
    for (const f of files) {
      const n = +/ink-(\d+)\.pgm/.exec(f)[1];
      const img = parsePgm(await fs.readFile(path.join(imageDir, f)));
      await fs.rm(path.join(imageDir, f));
      if (!img) continue;
      const s = inkStats(img);
      if (!s.bbox) { empty.push(n); continue; }
      if (s.bbox.x0 < 0.03 || s.bbox.x1 > 0.97 || s.bbox.y0 < 0.02) edge.push(n);
      if (s.ratio < 0.004) tall.push(n);
    }
    add('content inside margins', edge.length ? 'warn' : 'pass', edge.length ? `ink touches the page edge on page(s) ${edge.slice(0, 10).join(', ')} (table or picture wider than the text area?)` : 'all pages');
    if (tall.length) add('nearly empty pages', 'warn', `page(s) ${tall.slice(0, 10).join(', ')} are almost empty (a stray line or a forced break?)`);
    if (empty.length && !checks.some((c) => c.name === 'blank pages' && c.status === 'warn')) add('blank pages', 'warn', `page(s) ${empty.slice(0, 10).join(', ')} are blank`);
  } else add('page images', 'skipped', 'pdftoppm not available');

  // PNGs to look at (only when asked for pages)
  const wanted = pagesFromRange(imagePages, result.pages).slice(0, maxImages);
  const images = [];
  for (const p of wanted) {
    const base = path.join(imageDir, `page-${String(p).padStart(3, '0')}`);
    const r = await run('pdftoppm', ['-png', '-r', String(dpi), '-f', String(p), '-l', String(p), '-singlefile', pdf, base], { signal });
    if (r.code === 0) images.push(`${base}.png`);
  }
  result.images = images;
  if (images.length > 1 && (await which('montage'))) {
    const sheet = path.join(imageDir, 'sheet.png');
    const r = await run('montage', [...images, '-tile', `${Math.min(4, images.length)}x`, '-geometry', '+6+6', '-background', '#888', sheet], { signal });
    if (r.code === 0) result.contactSheet = sheet;
  }
  result.checks = checks;
  return result;
}

const renderCheckTool = {
  name: 'render_check',
  description:
    'RENDER AND CHECK a document in one call. Input .docx (rendered to PDF first) or .pdf. Returns page count, fonts, a list of automatic checks (expected font present, Arabic order, blank pages, content inside margins, page count vs expect_pages) and PNG page images plus a contact sheet you can look at with image_describe. ' +
    'engine: auto (WordCraft when installed, else LibreOffice) | wordcraft | libreoffice. Options: pages ("1-3,7" or "all", default first 8), dpi, expect_pages, expect_font, out_dir. The PDF is written next to the document unless pdf_out is given. Use after format_docx instead of reading the PDF text yourself.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' }, engine: { type: 'string', enum: ['auto', 'wordcraft', 'libreoffice'] }, pdf_out: { type: 'string' }, out_dir: { type: 'string' },
      pages: { type: 'string' }, dpi: { type: 'integer' }, expect_pages: { type: 'integer' }, expect_font: { type: 'string' }, rtl: { type: 'boolean' },
    },
    required: ['path'],
  },
  async execute(a, ctx) {
    const abs = await resolvePath(ctx, a.path, 'read');
    if (!/\.(docx|pdf)$/i.test(abs)) throw new ToolError('Give a .docx or .pdf file.');
    try { await fs.access(abs); } catch { throw new ToolError(`File not found: ${a.path}`); }
    const isPdf = /\.pdf$/i.test(abs);
    let docxText = '', expectFont = a.expect_font ?? null, rtl = a.rtl;
    if (!isPdf) {
      const doc = await loadDocx(abs);
      docxText = splitBody(doc.xml).blocks.filter((b) => b.kind === 'p').map((b) => paraText(b.xml)).join('\n');
      rtl = rtl ?? hasArabic(docxText);
      if (!expectFont) { const st = getText(doc, 'word/styles.xml') ?? ''; expectFont = /<w:style\b[^>]*w:styleId="Normal"[\s\S]*?<\/w:style>/.exec(st)?.[0].match(/w:(?:ascii|cs)="([^"]+)"/)?.[1] ?? null; }
    }
    const base = abs.replace(/\.[^.]+$/, '');
    const pdf = isPdf ? abs : a.pdf_out ? await resolvePath(ctx, a.pdf_out, 'write a PDF at') : `${base}.pdf`;
    const imageDir = a.out_dir ? await resolvePath(ctx, a.out_dir, 'write page images at') : `${base}-check`;
    let engineInfo = null;
    if (!isPdf) {
      const pexists = await fs.access(pdf).then(() => true, () => false);
      await requireApproval(ctx, pexists ? 'overwriteFile' : 'createFile', `${pexists ? 'Overwrite' : 'Create'} file: ${display(ctx, pdf)}`);
      await requireApproval(ctx, 'runCommand', `Run a document renderer to convert ${display(ctx, abs)} to PDF and check its pages`);
      engineInfo = await renderPdf(abs, pdf, { engine: a.engine ?? 'auto', settings: ctx.settings, signal: ctx.signal });
      recordChange(ctx, 'pdf written', pdf);
    }
    await fs.rm(imageDir, { recursive: true, force: true });
    const r = await analyzePdf(pdf, { docxText, expectFont: isPdf ? a.expect_font ?? null : expectFont, rtl: !!rtl, imageDir, dpi: a.dpi ?? 60, imagePages: a.pages ?? '1-8', signal: ctx.signal });
    if (a.expect_pages !== undefined && r.pages) r.checks.push({ name: 'page count', status: r.pages === a.expect_pages ? 'pass' : 'fail', detail: `${r.pages} pages, expected ${a.expect_pages}` });
    const failed = r.checks.filter((c) => c.status === 'fail').length, warned = r.checks.filter((c) => c.status === 'warn').length;
    const wc = engineInfo ? engineInfo.engine : 'n/a';
    return {
      pdf: display(ctx, pdf), engine: engineInfo?.engine, engineMs: engineInfo?.ms, ...(engineInfo?.note ? { engineNote: engineInfo.note } : {}),
      pages: r.pages, pageSize: r.pageSize, fonts: r.fonts, checks: r.checks,
      images: r.images?.map((p) => display(ctx, p)), contactSheet: r.contactSheet ? display(ctx, r.contactSheet) : undefined,
      wordcraftAvailable: !!(await findWordcraft(ctx.settings).catch(() => null)),
      summary: `${r.pages} page(s) via ${wc}; ${failed} failed, ${warned} warning(s)${failed ? ': ' + r.checks.filter((c) => c.status === 'fail').map((c) => c.name).join(', ') : ''}`,
    };
  },
};

export const renderCheckTools = [renderCheckTool];
