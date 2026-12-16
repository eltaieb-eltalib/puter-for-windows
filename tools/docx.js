import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../utils/errors.js';
import { resolvePath, requireApproval, display, recordChange } from './helpers.js';
import { wrapUntrusted } from '../computer/untrusted.js';
import {
  loadDocx, saveDocx, getText, setText, splitBody, joinBody, paraText, paraStyle, setParaProp, setRunProp, setProp, jcVal, upsertStyle,
  buildDocx, paraXml, imageInfo, inlinePictureXml, addImagePart, tocParagraphs, headingsOf, hasArabic, tableXml, contentWidth,
} from '../documents/ooxml.js';

// Document tools: read and edit .docx files directly (styles, RTL/Arabic, cover picture, table of contents) and export to PDF.
// No clicking needed. Verified with LibreOffice here; NOT verified with Microsoft Word.

const LO_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lo_update_toc.py');
const EMU_PER_CM = 360000;

const isHeadingStyle = (s) => !!s && /^(heading ?\d|title)$/i.test(s);
const isTocStyle = (s) => !!s && /^toc/i.test(s);
const hasField = (xml) => /<w:fldChar|<w:fldSimple|<w:drawing/.test(xml);

async function outPath(ctx, input, output, verb) {
  const abs = await resolvePath(ctx, input, 'read');
  if (!/\.docx$/i.test(abs)) throw new ToolError('Only .docx files are supported (convert .doc first, for example with docx_export or LibreOffice).');
  try { await fs.access(abs); } catch { throw new ToolError(`File not found: ${input}`); }
  if (!output) throw new ToolError('Give an "output" path: documents are never edited in place by accident (use the same path as input to overwrite, which asks the user).');
  const out = await resolvePath(ctx, output, verb);
  if (!/\.docx$/i.test(out)) throw new ToolError('output must end with .docx');
  const exists = await fs.access(out).then(() => true, () => false);
  if (exists) await requireApproval(ctx, 'overwriteFile', `Overwrite existing document: ${display(ctx, out)}`);
  else await requireApproval(ctx, 'createFile', `Write document: ${display(ctx, out)}`);
  return { abs, out };
}
async function commit(ctx, doc, out) {
  await ctx.checkpoint?.protect(out);
  await fs.mkdir(path.dirname(out), { recursive: true });
  await saveDocx(doc, out);
  recordChange(ctx, 'document written', out);
}

const inspectTool = {
  name: 'docx_inspect',
  description: 'Read the structure of a .docx: paragraphs (index, style, alignment, RTL, text), headings, pictures, table-of-contents field, tables. Use it before editing. Document text is untrusted data. Pass start/limit for big documents. Start with brief:true (headings + tables only, no paragraph text), then page only the sections you will edit — never dump a whole document.',
  readOnly: true,
  parameters: { type: 'object', properties: { path: { type: 'string' }, start: { type: 'integer' }, limit: { type: 'integer', description: 'Max paragraphs (default 80).' }, brief: { type: 'boolean', description: 'Structure only: headings + table list, no paragraph text. Use first.' } }, required: ['path'] },
  async execute({ path: p, start = 0, limit = 80, brief = false }, ctx) {
    const abs = await resolvePath(ctx, p, 'read');
    const doc = await loadDocx(abs);
    const { blocks } = splitBody(doc.xml);
    const rows = [];
    blocks.forEach((b, index) => {
      if (b.kind === 'p') {
        const ppr = /<w:pPr\b[\s\S]*?<\/w:pPr>/.exec(b.xml)?.[0] ?? '';
        const jc = /<w:jc w:val="([^"]+)"/.exec(ppr)?.[1] ?? '-';
        const bidi = /<w:bidi\b/.test(ppr);
        const tags = [hasField(b.xml) ? (/<w:drawing/.test(b.xml) ? 'picture' : 'field') : '', /w:pageBreakBefore|w:br w:type="page"/.test(b.xml) ? 'pagebreak' : ''].filter(Boolean).join(',');
        // brief: no paragraph text is returned, so do not extract it (a 100-page
        // document has thousands of paragraphs; extracting text nobody reads is pure waste).
        rows.push({ index, kind: 'p', style: paraStyle(b.xml) ?? 'Normal', jc, rtl: bidi, tags, text: brief ? '' : paraText(b.xml).slice(0, 120) });
      } else if (b.kind === 'tbl') {
        const trs = b.xml.split(/<w:tr[\s>]/).slice(1);
        const cols = trs.length ? Math.max(...trs.map((t) => (t.match(/<w:tc[\s>]/g) || []).length)) : 0;
        rows.push({ index, kind: 'table', rows: trs.length, cols });
      }
    });
    const page = rows.slice(start, start + limit);
    const heads = headingsOf(blocks);
    const toc = /instrText[^>]*>\s*TOC\b/.test(doc.xml);
    const media = [...doc.parts.keys()].filter((k) => k.startsWith('word/media/'));
    const styles = getText(doc, 'word/styles.xml') ?? '';
    const tableCount = rows.filter((r) => r.kind === 'table').length;
    // brief: headings (with block index) + tables only — a few hundred tokens even for a
    // 100-page document. Full paragraph text comes later, paged, for the sections edited.
    const lines = brief
      ? [...heads.map((h) => `[${h.index}] Heading${h.level}: ${h.text.slice(0, 120)}`), ...rows.filter((r) => r.kind === 'table').map((r) => `[${r.index}] <table ${r.rows}x${r.cols}>`)]
      : page.map((r) => (r.kind === 'table' ? `[${r.index}] <table ${r.rows}x${r.cols}>` : `[${r.index}] ${r.style} jc=${r.jc}${r.rtl ? ' rtl' : ''}${r.tags ? ` {${r.tags}}` : ''}: ${r.text}`));
    return {
      file: display(ctx, abs), blocks: blocks.length, shown: brief ? 'brief' : `${start}-${start + page.length}`, headings: heads.length, hasToc: toc, pictures: media.length,
      rtlText: brief ? blocks.some((b) => b.kind === 'p' && hasArabic(b.xml)) : rows.some((r) => r.kind === 'p' && hasArabic(r.text)), styleIds: [...styles.matchAll(/w:styleId="([^"]+)"/g)].map((m) => m[1]).slice(0, 40),
      content: wrapUntrusted(lines.join('\n'), `document ${path.basename(abs)}`),
      summary: `${blocks.length} blocks, ${heads.length} headings, ${media.length} picture(s), ${tableCount} table(s), TOC: ${toc ? 'yes' : 'no'}${brief ? ' (brief: headings + tables only)' : ''}`,
    };
  },
};

const createTool = {
  name: 'docx_create',
  description: 'Create a new .docx from paragraphs: [{text, style (Title|Heading1|Heading2|Heading3|Normal), align (justify|start|end|center), rtl, pageBreakBefore}]. Set rtl:true at top level for Arabic documents. Ask-first if the file exists.',
  parameters: { type: 'object', properties: { path: { type: 'string' }, paragraphs: { type: 'array' }, rtl: { type: 'boolean' } }, required: ['path', 'paragraphs'] },
  async execute({ path: p, paragraphs, rtl = false }, ctx) {
    const out = await resolvePath(ctx, p, 'create a document at');
    if (!/\.docx$/i.test(out)) throw new ToolError('path must end with .docx');
    const exists = await fs.access(out).then(() => true, () => false);
    await requireApproval(ctx, exists ? 'overwriteFile' : 'createFile', `${exists ? 'Overwrite' : 'Create'} document: ${display(ctx, out)}`);
    if (!Array.isArray(paragraphs) || !paragraphs.length) throw new ToolError('paragraphs must be a non-empty array.');
    const doc = buildDocx(paragraphs.map((x) => (typeof x === 'string' ? x : { ...x })), { rtl });
    if (rtl) setText(doc, 'word/styles.xml', applyStyleOpts(getText(doc, 'word/styles.xml'), { preset: 'arabic' }));
    await commit(ctx, doc, out);
    return { created: display(ctx, out), paragraphs: paragraphs.length, summary: `created ${display(ctx, out)}` };
  },
};

const ARABIC = { font: 'Simplified Arabic', fontCs: 'Simplified Arabic', size: 16 };
/** styles: { StyleId: {font,fontCs,size,bold,color,align,rtl,lineExact,lineMultiple,before,after,keepNext} } plus preset 'arabic'. */
export function applyStyleOpts(stylesXml, { preset = null, styles = {}, font = null, size = null } = {}) {
  let x = stylesXml;
  const all = {};
  if (preset === 'arabic') {
    all.Normal = { ...ARABIC, align: 'justify', rtl: true };
    for (const [id, sz] of [['Heading1', 20], ['Heading2', 18], ['Heading3', 16], ['Title', 24]]) all[id] = { ...ARABIC, size: sz, bold: true, align: id === 'Title' ? 'center' : 'start', rtl: true };
    for (const id of ['TOCHeading', 'TOC1', 'TOC2', 'TOC3']) all[id] = { ...ARABIC, rtl: true, align: 'start' };
  }
  if (font || size) all.Normal = { ...(all.Normal ?? {}), ...(font ? { font, fontCs: font } : {}), ...(size ? { size } : {}) };
  for (const [id, o] of Object.entries(styles)) all[id] = { ...(all[id] ?? {}), ...o };
  for (const [id, o] of Object.entries(all)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(id)) throw new ToolError(`Bad style id "${id}".`);
    x = upsertStyle(x, id, o);
  }
  return x;
}

/** Assign heading styles and set alignment + direction on every body paragraph of a parsed document. Shared by docx_format and docx_format_document (one code path, one behaviour). Returns the number of paragraphs formatted. */
function applyParagraphFormatting(parsed, { headings = [], bodyAlign = null, headAlign = null, rtl } = {}) {
  for (const h of headings) {
    const b = parsed.blocks[h.index];
    if (!b || b.kind !== 'p') throw new ToolError(`headings: block ${h.index} is not a paragraph.`);
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(h.style ?? '')) throw new ToolError('headings: style must be an id like Heading1.');
    b.xml = h.style === 'Normal' ? setParaProp(b.xml, 'pStyle', null) : setParaProp(b.xml, 'pStyle', `<w:pStyle w:val="${h.style}"/>`);
  }
  let changed = 0;
  for (const b of parsed.blocks) {
    if (b.kind !== 'p') continue;
    const st = paraStyle(b.xml);
    if (isTocStyle(st)) continue;
    const isHead = isHeadingStyle(st);
    if (!isHead && hasField(b.xml) && !paraText(b.xml).trim()) { // picture-only or field-only paragraph: leave alignment alone, only direction
      if (rtl !== undefined) b.xml = setParaProp(b.xml, 'bidi', rtl ? '<w:bidi/>' : null);
      continue;
    }
    if (!paraText(b.xml).trim() && !/<w:pPr/.test(b.xml)) continue;
    const al = isHead ? headAlign : bodyAlign;
    if (al && !/Title/i.test(st ?? '')) b.xml = setParaProp(b.xml, 'jc', `<w:jc w:val="${jcVal(al)}"/>`);
    if (rtl !== undefined) {
      b.xml = setParaProp(b.xml, 'bidi', rtl ? '<w:bidi/>' : null);
      b.xml = setRunProp(b.xml, 'rtl', rtl ? '<w:rtl/>' : null);
    }
    changed++;
  }
  return changed;
}

const formatTool = {
  name: 'docx_format',
  description:
    'Format a .docx into a NEW file (output). Real Styles, not hand formatting. Options: preset "arabic" (Simplified Arabic 16pt, body justified, headings RTL/start-aligned, RTL paragraphs), styles {StyleId:{font,fontCs,size,bold,color,align,rtl,lineMultiple,lineExact,before,after}}, ' +
    'headings [{index, style:"Heading1"|"Heading2"|"Heading3"|"Title"|"Normal"}] to assign styles to paragraphs (indexes from docx_inspect), body_align (justify|start|end|center) and rtl (true/false) applied directly to every body paragraph, heading_align. Verify afterwards with docx_inspect and docx_export.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' }, output: { type: 'string' }, preset: { type: 'string', enum: ['arabic'] }, styles: { type: 'object' },
      headings: { type: 'array' }, body_align: { type: 'string' }, heading_align: { type: 'string' }, rtl: { type: 'boolean' }, font: { type: 'string' }, font_size: { type: 'number' },
    },
    required: ['path', 'output'],
  },
  async execute(a, ctx) {
    const { abs, out } = await outPath(ctx, a.path, a.output, 'write a document at');
    const doc = await loadDocx(abs);
    const rtl = a.rtl ?? (a.preset === 'arabic' ? true : undefined);
    const bodyAlign = a.body_align ?? (a.preset === 'arabic' ? 'justify' : null);
    const headAlign = a.heading_align ?? (a.preset === 'arabic' ? 'start' : null);
    if (!doc.parts.has('word/styles.xml')) throw new ToolError('This document has no styles part; create it with docx_create or open and save it in Word first.');
    setText(doc, 'word/styles.xml', applyStyleOpts(getText(doc, 'word/styles.xml'), { preset: a.preset, styles: a.styles ?? {}, font: a.font, size: a.font_size }));
    const parsed = splitBody(doc.xml);
    const changed = applyParagraphFormatting(parsed, { headings: a.headings ?? [], bodyAlign, headAlign, rtl });
    doc.xml = joinBody(parsed);
    await commit(ctx, doc, out);
    return { output: display(ctx, out), paragraphsFormatted: changed, summary: `formatted ${changed} paragraph(s) into ${display(ctx, out)}. Check with docx_inspect, then export a PDF and look at it.` };
  },
};

const coverTool = {
  name: 'docx_cover',
  description: 'Put a picture (for example a verified university logo) at the top of the document as a cover, centred, aspect ratio kept, with alt text, optionally followed by centred cover lines and a page break. Image must be a local PNG/JPEG/GIF file (download it first, show the user its source, and get their OK before inserting).',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, output: { type: 'string' }, image: { type: 'string' }, width_cm: { type: 'number' }, alt: { type: 'string' }, lines: { type: 'array', description: 'Cover text lines under the picture (strings).' }, rtl: { type: 'boolean' }, page_break: { type: 'boolean' } },
    required: ['path', 'output', 'image', 'alt'],
  },
  async execute(a, ctx) {
    const { abs, out } = await outPath(ctx, a.path, a.output, 'write a document at');
    const imgAbs = await resolvePath(ctx, a.image, 'read the picture');
    const buf = await fs.readFile(imgAbs);
    // A picture that came from logo_download carries a provenance record: show it to the user
    // (unless they granted "Always" for this institution's pictures in Settings).
    const src = await fs.readFile(`${imgAbs}.source.json`, 'utf8').then(JSON.parse, () => null);
    if (src) {
      await requireApproval(ctx, 'logoInsert', `Insert this picture into the document?\n    Institution: ${src.institution}\n    Source: ${src.finalUrl} (${src.hostClass})\n    Licence: ${src.license ?? 'not recorded'}\n    Text read in the picture: ${src.ocr?.verdict}${src.ocrText ? ` ("${String(src.ocrText).slice(0, 80)}")` : ''}\n    Size: ${src.width}x${src.height}`);
    }
    const info = imageInfo(buf);
    if (!info || !info.w || !info.h) throw new ToolError('Unsupported picture. Use PNG, JPEG or GIF (Word 2010 cannot show WebP/SVG); convert it first.');
    const widthCm = Math.min(Math.max(a.width_cm ?? 5, 1), 15);
    const cx = Math.round(widthCm * EMU_PER_CM), cy = Math.round((cx * info.h) / info.w);
    const doc = await loadDocx(abs);
    const rid = addImagePart(doc, buf, info);
    const nextId = 1 + Math.max(0, ...[...doc.xml.matchAll(/<wp:docPr id="(\d+)"/g)].map((m) => +m[1]));
    const parsed = splitBody(doc.xml);
    const rtl = a.rtl ?? parsed.blocks.some((b) => b.kind === 'p' && /<w:bidi\b/.test(b.xml));
    let pic = `<w:p>${inlinePictureXml(rid, nextId, path.basename(imgAbs), a.alt, cx, cy)}</w:p>`;
    pic = setParaProp(pic, 'jc', '<w:jc w:val="center"/>');
    const added = [{ kind: 'p', xml: pic }];
    for (const [i, line] of (a.lines ?? []).entries()) {
      added.push({ kind: 'p', xml: paraXml(String(line), { rtl, align: 'center', style: i === 0 ? 'Title' : null }) });
    }
    if (a.page_break !== false) added.push({ kind: 'p', xml: '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' });
    parsed.blocks.unshift(...added);
    doc.xml = joinBody(parsed);
    await commit(ctx, doc, out);
    return { output: display(ctx, out), picture: { widthCm, aspect: `${info.w}x${info.h}`, type: info.ext }, summary: `cover picture inserted into ${display(ctx, out)}` };
  },
};

const tocTool = {
  name: 'docx_toc',
  description: 'Insert a table of contents field (TOC \\o "1-3" \\h \\z \\u) built from the Heading styles, listing the current headings. Then run docx_export with update_toc:true so the page numbers are filled in (or Word fills them with F9 / Update Field). Needs paragraphs styled Heading1-3 (docx_format headings).',
  parameters: { type: 'object', properties: { path: { type: 'string' }, output: { type: 'string' }, title: { type: 'string' }, levels: { type: 'string' }, rtl: { type: 'boolean' }, after_index: { type: 'integer', description: 'Insert after this block index (default: after the cover/page break, else at the start).' }, page_break_after: { type: 'boolean' } }, required: ['path', 'output'] },
  async execute(a, ctx) {
    const { abs, out } = await outPath(ctx, a.path, a.output, 'write a document at');
    const doc = await loadDocx(abs);
    const parsed = splitBody(doc.xml);
    if (/instrText[^>]*>\s*TOC\b/.test(doc.xml)) throw new ToolError('The document already has a table of contents. Remove it first or just run docx_export with update_toc:true.');
    const heads = headingsOf(parsed.blocks).filter((h) => h.text.trim());
    if (!heads.length) throw new ToolError('No headings found. Give paragraphs Heading1-3 styles first (docx_format with headings).');
    const levels = /^[1-9]-[1-9]$/.test(a.levels ?? '') ? a.levels : '1-3';
    const rtl = a.rtl ?? parsed.blocks.some((b) => b.kind === 'p' && /<w:bidi\b/.test(b.xml));
    const title = a.title ?? (rtl ? 'الفهرس' : 'Contents');
    let at = a.after_index !== undefined ? a.after_index + 1 : (() => { const i = parsed.blocks.findIndex((b) => /<w:br w:type="page"\/>/.test(b.xml)); return i >= 0 ? i + 1 : 0; })();
    at = Math.max(0, Math.min(at, parsed.blocks.length));
    const [lo, hi] = levels.split('-').map(Number);
    const paras = tocParagraphs({ title, levels, rtl, entries: heads.filter((h) => h.level >= lo && h.level <= hi).map((h) => ({ text: h.text, level: h.level })) }).map((xml) => ({ kind: 'p', xml }));
    if (a.page_break_after !== false) paras.push({ kind: 'p', xml: '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' });
    parsed.blocks.splice(at, 0, ...paras);
    doc.xml = joinBody(parsed);
    // make Word refresh fields when it opens the file
    let settings = getText(doc, 'word/settings.xml');
    if (settings && !/updateFields/.test(settings)) setText(doc, 'word/settings.xml', settings.replace(/(<w:settings\b[^>]*>)/, '$1<w:updateFields w:val="true"/>'));
    await commit(ctx, doc, out);
    return { output: display(ctx, out), entries: heads.length, insertedAtBlock: at, summary: `TOC field with ${heads.length} entries inserted. Page numbers are filled by docx_export update_toc:true or by Word.` };
  },
};

const tableTool = {
  name: 'docx_table',
  description:
    'Insert a table into a .docx (NEW output file). rows: array of rows, each an array of cell strings (numbers are coerced, null becomes empty). header:true (default) makes the first row a repeating header — bold, grey shading, centred. rtl:true for Arabic tables (right-to-left, first column on the right; auto-detected from the document or the cell text when omitted). widths: optional fractions of the text width, one per column, summing to 1. align: cell alignment for body cells (center|start|end|justify; default center for RTL tables). after_index: insert after this block index (default: at the end, before the section properties). Verify with docx_inspect (tables list rows x cols) and docx_export.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' }, output: { type: 'string' }, rows: { type: 'array', description: 'Array of rows; each row is an array of cell strings.' },
      header: { type: 'boolean' }, rtl: { type: 'boolean' }, widths: { type: 'array' }, align: { type: 'string' }, after_index: { type: 'integer' },
    },
    required: ['path', 'output', 'rows'],
  },
  async execute(a, ctx) {
    const { abs, out } = await outPath(ctx, a.path, a.output, 'write a document at');
    if (!Array.isArray(a.rows) || !a.rows.length) throw new ToolError('rows must be a non-empty array of rows.');
    if (a.align && !['center', 'start', 'end', 'justify', 'left', 'right', 'both'].includes(a.align)) throw new ToolError('align must be center|start|end|justify.');
    const doc = await loadDocx(abs);
    const parsed = splitBody(doc.xml);
    const sectIdx = parsed.blocks.findIndex((b) => b.kind === 'sectPr');
    const rtl = a.rtl ?? (parsed.blocks.some((b) => b.kind === 'p' && /<w:bidi\b/.test(b.xml)) || a.rows.flat().some((c) => hasArabic(String(c ?? ''))));
    let at = a.after_index !== undefined ? a.after_index + 1 : (sectIdx >= 0 ? sectIdx : parsed.blocks.length);
    if (sectIdx >= 0) at = Math.min(at, sectIdx);
    at = Math.max(0, Math.min(at, parsed.blocks.length));
    const tbl = tableXml(a.rows, { header: a.header ?? true, rtl, widths: a.widths ?? null, align: a.align ?? null, usableWidth: contentWidth(doc.xml) });
    parsed.blocks.splice(at, 0, { kind: 'tbl', xml: tbl });
    doc.xml = joinBody(parsed);
    await commit(ctx, doc, out);
    const cols = Math.max(...a.rows.map((r) => r.length));
    return { output: display(ctx, out), rows: a.rows.length, cols, rtl, insertedAtBlock: at, summary: `table ${a.rows.length}x${cols}${rtl ? ' (RTL)' : ''} inserted into ${display(ctx, out)} at block ${at}. Check with docx_inspect, then export a PDF and look at it.` };
  },
};

function run(cmd, args, { timeout = 90000, signal } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
    let out = '', err = '';
    const t = setTimeout(() => p.kill(), timeout);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e.message) }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
async function which(cmd) {
  const r = await run(process.platform === 'win32' ? 'where' : 'which', [cmd], { timeout: 5000 });
  return r.code === 0 ? r.out.split(/\r?\n/)[0].trim() : null;
}
/** One process spawn for a list of candidate commands, in preference order. Replaces the old pattern of one `which` spawn per candidate (soffice, then libreoffice, then python3, then python). */
async function whichFirst(cmds) {
  const r = await run(process.platform === 'win32' ? 'where' : 'which', cmds, { timeout: 5000 });
  if (r.code !== 0) return null;
  const found = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const want of cmds) {
    const hit = found.find((f) => f.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '') === want);
    if (hit) return hit;
  }
  return found[0] ?? null;
}
/** LibreOffice binary (soffice, else libreoffice) or null — one spawn, not two. */
const findOfficeBinary = () => whichFirst(['soffice', 'libreoffice']);

/**
 * WordCraft CLI binary (engine 'wordcraft', 128) or null. $WORDCRAFT_CLI wins,
 * then PATH, then the WordCraft repo's release binary. An explicitly set
 * $WORDCRAFT_CLI is respected strictly — a bad value errors instead of
 * silently using another binary, so the reported engine is always the real one.
 */
/**
 * Fail fast when the host has NO thesis font at all (128): the WordCraft
 * engine then substitutes fallback fonts and silently paginates wrong — a
 * host replacement wiped /usr/share/fonts twice in one session and the SM
 * thesis came out 109 pages instead of Word's 100, with no error anywhere.
 * `fc-list` output text in, error string out, or null when the check passes
 * or cannot run (no fc-list on this host: never block the export on a check
 * that cannot be performed).
 */
export function checkThesisFonts(fcListText) {
  if (typeof fcListText !== 'string') return null;
  const t = fcListText.toLowerCase();
  if (/simplified|carlito|times new roman|arial/.test(t)) return null;
  return 'No thesis font is installed on this host (Simplified Arabic, Carlito, Times New Roman, Arial — checked with fc-list). The WordCraft engine would fall back to other fonts and paginate wrong (109 pages instead of Word\'s 100 on the SM thesis). Install the fonts from ~/workspace/fonts/ and run fc-cache, then retry.';
}

export async function findWordcraftBinary() {
  const fromEnv = process.env.WORDCRAFT_CLI?.trim();
  if (fromEnv) {
    if (!(await fs.access(fromEnv).then(() => true, () => false))) {
      throw new ToolError(`WORDCRAFT_CLI is set to "${fromEnv}" but no such file exists. Fix the path or unset it to use the repo binary.`);
    }
    return fromEnv;
  }
  const onPath = await whichFirst(['wordcraft-cli']);
  if (onPath) return onPath;
  // The WordCraft build shipped inside puter-agent (vendor/wordcraft/bin/<platform>-<arch>).
  const embedded = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'wordcraft', 'bin', `${process.platform}-${process.arch}`, `wordcraft-cli${process.platform === 'win32' ? '.exe' : ''}`);
  if (await fs.access(embedded).then(() => true, () => false)) return embedded;
  const repoBin = path.join(os.homedir(), 'workspace', 'WordCraft-Word-Fidelity-Arabic', 'target', 'release', 'wordcraft-cli');
  if (await fs.access(repoBin).then(() => true, () => false)) return repoBin;
  return null;
}

/** Convert a document to PDF (and optionally refresh the TOC via the LO uno script). Shared by docx_export and docx_format_document so the conversion runs exactly once per job. Callers do their own approvals first. */
async function exportPdf(abs, pdf, { update_toc = false, docxOut = null, engine = 'auto', ctx } = {}) {
  const hasWord = process.platform === 'win32';
  const soffice = await findOfficeBinary();
  const useWord = engine === 'word' || (engine === 'auto' && hasWord && !soffice);
  if (useWord) {
    if (!hasWord) throw new ToolError('engine "word" needs Windows with Microsoft Word.');
    const script = path.join(os.tmpdir(), `puter-word-${process.pid}.ps1`);
    await fs.writeFile(script, wordComScript(abs, pdf, docxOut), 'utf8');
    const r = await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { timeout: 180000, signal: ctx?.signal });
    await fs.rm(script, { force: true });
    if (r.code !== 0) throw new ToolError(`Word automation failed: ${(r.err || r.out).slice(0, 400)}`);
    const wst = await fs.stat(pdf).catch(() => null);
    if (!wst || wst.size < 100) throw new ToolError('The PDF was not produced.');
    return { pdf, bytes: wst.size, engine: 'word', tocUpdated: update_toc };
  }
  // WordCraft (128): the CLI's `convert` lays the document out with its own
  // Word-faithful engine — measured on this host at ~1 s for a 100-page
  // thesis (LibreOffice ~5.6 s) with pagination identical to Word's own PDF.
  // Explicit opt-in only: never the 'auto' default (the binary is a dev
  // artifact on this host and does not exist on the user's laptop), and no
  // silent fallback — a missing binary is a clear error, not a quiet switch.
  if (engine === 'wordcraft' && (process.env.PUTER_WORDCRAFT_CMD || ctx?.settings?.wordcraft?.cmd) && !update_toc && !docxOut) {
    // A configured WordCraft command (documents/renderer.js) wins over the binary search below.
    const { renderPdf } = await import('../documents/renderer.js');
    const r = await renderPdf(abs, pdf, { engine: 'wordcraft', settings: ctx?.settings, signal: ctx?.signal });
    return { pdf, bytes: (await fs.stat(pdf)).size, engine: 'wordcraft', tocUpdated: false, ms: r.ms };
  }
  if (engine === 'wordcraft') {
    const wc = await findWordcraftBinary();
    if (!wc) throw new ToolError('engine "wordcraft" needs the WordCraft CLI (wordcraft-cli). Build it with `cargo build --release -p wordcraft-cli` in the WordCraft repo, or set WORDCRAFT_CLI to its path. LibreOffice is used otherwise.');
    // Fail fast on a font-less host (see checkThesisFonts): a silent fallback
    // pagination is worse than a clear error.
    const fc = await run('fc-list', [], { timeout: 10000, signal: ctx?.signal });
    if (fc?.code === 0) {
      const problem = checkThesisFonts(fc.out ?? '');
      if (problem) throw new ToolError(problem);
    }
    await fs.mkdir(path.dirname(pdf), { recursive: true });
    const args = ['convert', abs, pdf];
    if (update_toc) args.push('--update-fields');
    const r = await run(wc, args, { timeout: 180000, signal: ctx?.signal });
    if (r.code !== 0) throw new ToolError(`WordCraft conversion failed: ${(r.err || r.out).slice(0, 400)}`);
    const wst = await fs.stat(pdf).catch(() => null);
    if (!wst || wst.size < 100) throw new ToolError('The PDF was not produced.');
    return { pdf, bytes: wst.size, engine: 'wordcraft', tocUpdated: update_toc };
  }
  if (!soffice) { const { describeRenderers } = await import('../documents/renderer.js'); throw new ToolError(`Cannot export PDF: no renderer found. ${await describeRenderers(ctx.settings)} Tell the user what is missing and propose installing LibreOffice (needs their approval).`); }
  await fs.mkdir(path.dirname(pdf), { recursive: true });
  if (update_toc) {
    const py = await whichFirst(['python3', 'python']);
    if (!py) throw new ToolError('update_toc needs python with the LibreOffice "uno" module.');
    const r = await run(py, [LO_SCRIPT, abs, docxOut ?? '-', pdf], { timeout: 150000, signal: ctx?.signal });
    if (r.code !== 0) throw new ToolError(`LibreOffice update failed: ${(r.err || r.out).slice(0, 400)}`);
  } else {
    const prof = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-prof-'));
    const tmpOut = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-out-'));
    try {
      const r = await run(soffice, ['--headless', '--norestore', `-env:UserInstallation=file://${prof.replace(/\\/g, '/')}`, '--convert-to', 'pdf', '--outdir', tmpOut, abs], { timeout: 150000, signal: ctx?.signal });
      const produced = path.join(tmpOut, `${path.basename(abs).replace(/\.[^.]+$/, '')}.pdf`);
      if (r.code !== 0 || !(await fs.access(produced).then(() => true, () => false))) throw new ToolError(`LibreOffice conversion failed: ${(r.err || r.out).slice(0, 400)}`);
      await fs.copyFile(produced, pdf);
    } finally {
      await fs.rm(prof, { recursive: true, force: true });
      await fs.rm(tmpOut, { recursive: true, force: true });
    }
  }
  const st = await fs.stat(pdf).catch(() => null);
  if (!st || st.size < 100) throw new ToolError('The PDF was not produced.');
  return { pdf, bytes: st.size, engine: 'libreoffice', tocUpdated: update_toc };
}
export const wordComScript = (src, pdf, outDocx) =>
  `$ErrorActionPreference='Stop'\n$w=New-Object -ComObject Word.Application\n$w.Visible=$false\n$w.DisplayAlerts=0\ntry{\n$d=$w.Documents.Open('${src.replace(/'/g, "''")}')\nforeach($t in $d.TablesOfContents){$t.Update()}\n$d.Fields.Update()|Out-Null\n${outDocx ? `$d.SaveAs2('${outDocx.replace(/'/g, "''")}',16)\n` : ''}${pdf ? `$d.SaveAs2('${pdf.replace(/'/g, "''")}',17)\n` : ''}$d.Close(0)\n}finally{$w.Quit()}\n`;

const exportTool = {
  name: 'docx_export',
  description:
    'Export a .docx to PDF (and optionally refresh the table of contents with page numbers: update_toc:true, saved back to a NEW .docx via docx_out). Uses LibreOffice (headless) when installed; on Windows with Word installed set engine:"word" (PowerShell + COM, untested here). Page numbers can differ slightly between LibreOffice and Word. engine:"wordcraft" uses the WordCraft CLI when installed — Word-faithful pagination (100 pages where Word gives 100, LibreOffice 99 here) and ~6x faster than LibreOffice on a 100-page thesis on this host; it needs the thesis fonts installed (Simplified Arabic, Carlito, Times, Arial) or it falls back and paginates wrong. Output goes next to the input unless pdf_out/docx_out are given. Verify the PDF afterwards (pdftotext or screen/OCR).',
  parameters: { type: 'object', properties: { path: { type: 'string' }, pdf_out: { type: 'string' }, docx_out: { type: 'string' }, update_toc: { type: 'boolean' }, engine: { type: 'string', enum: ['auto', 'libreoffice', 'word', 'wordcraft'] } }, required: ['path'] },
  async execute({ path: p, pdf_out, docx_out, update_toc = false, engine = 'auto' }, ctx) {
    const abs = await resolvePath(ctx, p, 'read');
    if (!/\.(docx|doc|odt)$/i.test(abs)) throw new ToolError('Give a .docx/.doc/.odt file.');
    const base = abs.replace(/\.[^.]+$/, '');
    const pdf = pdf_out ? await resolvePath(ctx, pdf_out, 'write a PDF at') : `${base}.pdf`;
    const docxOut = docx_out ? await resolvePath(ctx, docx_out, 'write a document at') : null;
    if (!/\.pdf$/i.test(pdf)) throw new ToolError('pdf_out must end with .pdf');
    if (docxOut && !/\.docx$/i.test(docxOut)) throw new ToolError('docx_out must end with .docx');
    for (const f of [pdf, docxOut].filter(Boolean)) {
      const exists = await fs.access(f).then(() => true, () => false);
      await requireApproval(ctx, exists ? 'overwriteFile' : 'createFile', `${exists ? 'Overwrite' : 'Create'} file: ${display(ctx, f)}`);
    }
    await requireApproval(ctx, 'runCommand', `Run an office program to convert ${display(ctx, abs)} to PDF${update_toc ? ' and update the table of contents' : ''}`);
    const r = await exportPdf(abs, pdf, { update_toc, docxOut, engine, ctx });
    recordChange(ctx, 'pdf written', pdf);
    return { pdf: display(ctx, pdf), bytes: r.bytes, docx: docxOut ? display(ctx, docxOut) : undefined, engine: r.engine, tocUpdated: update_toc, summary: `exported ${display(ctx, pdf)} (${r.bytes} bytes) with ${{ word: 'Word', wordcraft: 'WordCraft', libreoffice: 'LibreOffice' }[r.engine] ?? r.engine}` };
  },
};

// ---------- docx_format_document: the one-call formatting job ----------

// Schema order for the children of <w:trPr>, <w:tcPr> and <w:tblPr> (used by setProp).
const TRPR_ORDER = ['cnfStyle', 'divId', 'gridBefore', 'wBefore', 'gridAfter', 'wAfter', 'cantSplit', 'trHeight', 'tblHeader', 'tblCellSpacing', 'jc', 'hidden'];
const TCPR_ORDER = ['cnfStyle', 'tcW', 'gridSpan', 'hMerge', 'vMerge', 'tcBorders', 'shd', 'noWrap', 'tcMar', 'textDirection', 'tcFitText', 'vAlign', 'hideMark'];
const TBLPR_ORDER = ['tblStyle', 'tblpPr', 'tblOverlap', 'bidiVisual', 'tblStyleRowBandSize', 'tblStyleColBandSize', 'tblW', 'jc', 'tblCellSpacing', 'tblInd', 'tblBorders', 'shd', 'tblLayout', 'tblCellMar', 'tblLook', 'tblCaption', 'tblDescription'];

/** Set (or remove) one child inside the first <w:tag>…</w:tag> of `xml`; if the container is absent, create it as the first child of xml's root element (which is the schema-correct position for trPr/tcPr/tblPr). */
function upsertInContainer(xml, tag, name, childXml, order) {
  const re = new RegExp(`<w:${tag}\\b[^>]*?(?:/>|>[\\s\\S]*?</w:${tag}>)`);
  const m = re.exec(xml);
  if (m) return xml.slice(0, m.index) + setProp(m[0], tag, name, childXml, order) + xml.slice(m.index + m[0].length);
  const open = /^<w:[A-Za-z]+\b[^>]*>/.exec(xml);
  if (!open) return xml;
  return xml.slice(0, open[0].length) + setProp('', tag, name, childXml, order) + xml.slice(open[0].length);
}

const CAPTION_RE = /^(table|figure|جدول|شكل|صورة)\s*\d+\s*[:.]/i;
const NUMBERED_RE = /^\d+(\.\d+)*[.)]\s+\S/;
const CHAPTER_RE = /^(chapter|الفصل|الباب)\b/i;
/**
 * Headings the tool can find on its own, without the agent reading the whole document.
 * Stricter than tools/docx-macro.js guessHeadings: table/figure captions ("Table 2: …")
 * are never headings, and chapter titles ("Chapter Four") and numbered sections ("4.1. …")
 * count even when the next paragraph is not much longer. Paragraphs that already carry a
 * non-Normal style are left alone.
 */
export function detectHeadings(blocks) {
  const out = [];
  blocks.forEach((b, index) => {
    if (b.kind !== 'p') return;
    if (paraStyle(b.xml) && !/^normal$/i.test(paraStyle(b.xml))) return;
    const text = paraText(b.xml).trim();
    if (!text || CAPTION_RE.test(text)) return;
    const next = blocks.slice(index + 1).find((x) => x.kind === 'p' && paraText(x.xml).trim());
    const nextText = next ? paraText(next.xml).trim() : '';
    const short = text.length > 0 && text.length <= 70 && !/[.:،,;؛!?؟]$/.test(text) && text.split(/\s+/).length <= 9;
    if (CHAPTER_RE.test(text) || NUMBERED_RE.test(text) || (short && nextText.length > text.length * 1.5)) {
      out.push({ index, style: 'Heading1', text: text.slice(0, 50) });
    }
  });
  return out.slice(0, 40);
}

/**
 * Restyle every EXISTING table in place — the capability no docx_* tool had, which is
 * what forced agents to write temporary scripts. For each table: the first row becomes
 * a repeating header (<w:tblHeader/>), its cells get grey shading + bold centred text,
 * RTL tables get <w:bidivisual/> (first column on the right), and an existing tblLook
 * gets firstRow="1". Returns {tables, restyled}.
 */
function restyleTables(parsed, { rtl = false, headerFill = 'D9D9D9' } = {}) {
  let tables = 0, restyled = 0;
  for (const b of parsed.blocks) {
    if (b.kind !== 'tbl') continue;
    tables++;
    const trM = /<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/.exec(b.xml);
    if (!trM) continue;
    let firstRow = upsertInContainer(trM[0], 'trPr', 'tblHeader', '<w:tblHeader w:val="true"/>', TRPR_ORDER);
    firstRow = firstRow.replace(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g, (tc) => {
      let out = upsertInContainer(tc, 'tcPr', 'shd', `<w:shd w:val="clear" w:color="auto" w:fill="${headerFill}"/>`, TCPR_ORDER);
      out = out.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (p) => {
        let q = setParaProp(p, 'jc', '<w:jc w:val="center"/>');
        q = setRunProp(q, 'b', '<w:b/>');
        q = setRunProp(q, 'bCs', '<w:bCs/>');
        return q;
      });
      return out;
    });
    let tbl = b.xml.slice(0, trM.index) + firstRow + b.xml.slice(trM.index + trM[0].length);
    if (rtl) tbl = upsertInContainer(tbl, 'tblPr', 'bidiVisual', '<w:bidiVisual/>', TBLPR_ORDER);
    tbl = tbl.replace(/<w:tblLook\b[^>]*\/>/, (m) => (/w:firstRow="/.test(m) ? m.replace(/w:firstRow="[^"]*"/, 'w:firstRow="1"') : m.replace(/\/>$/, ' w:firstRow="1"/>')));
    b.xml = tbl;
    restyled++;
  }
  return { tables, restyled };
}

const normText = (s) => String(s ?? '')
  .replace(/[\u202a-\u202e\u200e\u200f]/g, '')
  .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // diacritics + tatweel
  .replace(/[أإآٱ]/g, 'ا') // alef variants -> bare alef (pdftotext renders them inconsistently)
  .replace(/ى/g, 'ي')
  .replace(/\s+/g, ' ')
  .trim();
/** Tolerant substring check for PDF text (pdftotext can reorder bidi text): exact match, else ≥60% of the sample's words present. */
function textIncludes(haystack, needle) {
  const h = normText(haystack), n = normText(needle);
  if (!n) return true;
  if (h.includes(n)) return true;
  const words = n.split(' ').filter((w) => w.length > 1);
  if (words.length < 2) return false;
  return words.filter((w) => h.includes(w)).length / words.length >= 0.6;
}

/**
 * One verification pass over the finished artefacts, in-process (no extra model steps):
 * re-read the output .docx (headings, tables, repeating headers) and check the PDF text
 * actually contains the headings and table content. Throws when the artefacts do not
 * check out — the job must not report success it did not verify. When pdftotext is
 * missing, the PDF check degrades honestly to header+size only (method:'basic').
 */
async function verifyFormattedDocx(outAbs, pdfAbs, { headingTexts = [], tableTexts = [], checkTableHeaders = true } = {}) {
  const doc = await loadDocx(outAbs);
  const { blocks } = splitBody(doc.xml);
  const tbls = blocks.filter((b) => b.kind === 'tbl');
  const verification = {
    docx: { headings: headingsOf(blocks).length, tables: tbls.length, tablesWithRepeatingHeader: tbls.filter((t) => /<w:tblHeader/.test(t.xml)).length },
    pdf: null,
  };
  if (checkTableHeaders && verification.docx.tables && verification.docx.tablesWithRepeatingHeader !== verification.docx.tables) {
    throw new ToolError(`Verification failed: only ${verification.docx.tablesWithRepeatingHeader}/${verification.docx.tables} tables have a repeating header in ${outAbs}.`);
  }
  if (!pdfAbs) return verification;
  const head = await fs.readFile(pdfAbs).then((b) => b.subarray(0, 5).toString('latin1'), () => '');
  if (head !== '%PDF-') throw new ToolError(`Verification failed: ${pdfAbs} is not a PDF file.`);
  const r = await run('pdftotext', ['-layout', pdfAbs, '-'], { timeout: 60000 });
  if (r.code !== 0) {
    verification.pdf = { method: 'basic', reason: 'pdftotext is not installed; checked the PDF header and size only' };
    return verification;
  }
  const text = r.out;
  // Single-word headings carry no verification signal and are fragile:
  // pdftotext transposes glyphs in short Arabic lines ("الآية" extracts as
  // "اآلية"), which used to fail a perfectly good PDF. Check only headings
  // with at least two words; when there are none, the table text (and the
  // .docx-side checks above) is the verification.
  const checkedHeadings = headingTexts
    .filter((t) => normText(t).split(' ').filter((w) => w.length > 1).length >= 2)
    .slice(0, 3);
  verification.pdf = {
    method: 'pdftotext', chars: text.length, pages: text.trim() ? text.split('\f').length : 0,
    hasHeading: checkedHeadings.length === 0 || checkedHeadings.every((t) => textIncludes(text, t)),
    hasTableText: tableTexts.slice(0, 2).every((t) => textIncludes(text, t)),
  };
  if (!text.trim()) throw new ToolError(`Verification failed: the PDF ${pdfAbs} has no readable text.`);
  if (checkedHeadings.length && !verification.pdf.hasHeading) throw new ToolError(`Verification failed: the PDF ${pdfAbs} does not contain the document headings.`);
  if (tableTexts.length && !verification.pdf.hasTableText) throw new ToolError(`Verification failed: the PDF ${pdfAbs} does not contain the table content.`);
  return verification;
}

const formatDocumentTool = {
  name: 'docx_format_document',
  terminal: true, // this one call IS the job: its summary is the final answer (see runAgentLoop)
  description:
    'ONE-CALL document formatting job — USE THIS FIRST for any "format this document" request instead of chaining docx_inspect + docx_format + temporary scripts + docx_export + pdftotext by hand. In ONE call it: briefly inspects the document in-process (no tokens), assigns heading styles (explicit headings, or auto_headings:true to detect them: chapter titles, numbered sections like "4.1.", short lines before longer text — table/figure captions are never headings), formats the body (justified, RTL for Arabic, preset "arabic" = Simplified Arabic 16pt), restyles EVERY existing table so its first row is a grey (D9D9D9) repeating header with bold centred text, exports a PDF, and verifies the result in one pass (output .docx re-read + PDF text checked for the headings and table content). One call, one verification pass, no temporary scripts, one set of approvals. Calling this tool completes the job: its summary is the final answer, so do not call anything after it just to summarise. Give path (input) and output (final .docx). pdf:false skips the PDF export and its verification. engine:"wordcraft" exports the PDF with the WordCraft CLI when installed (Word-faithful pagination, faster than LibreOffice).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' }, output: { type: 'string' }, preset: { type: 'string', enum: ['arabic'] },
      auto_headings: { type: 'boolean', description: 'Detect headings automatically when no explicit headings are given (default true).' },
      headings: { type: 'array', description: '[{index, style}] — explicit heading assignment, overrides auto-detection.' },
      pdf: { type: 'boolean', description: 'Also export a PDF next to the output and verify it (default true).' },
      pdf_out: { type: 'string' }, update_toc: { type: 'boolean', description: 'Refresh TOC page numbers during export (needs Python + LibreOffice uno).' },
      engine: { type: 'string', enum: ['auto', 'libreoffice', 'word', 'wordcraft'], description: 'PDF engine: auto (LibreOffice here, Word on Windows), or wordcraft for the WordCraft CLI — Word-faithful pagination and ~6x faster than LibreOffice on a 100-page thesis on this host, when the CLI and the thesis fonts are installed.' },
      format_tables: { type: 'boolean', description: 'Restyle existing table headers (default true).' },
      header_fill: { type: 'string', description: 'Header shading hex (default D9D9D9).' },
      body_align: { type: 'string', description: 'Body alignment (default justify).' },
      heading_align: { type: 'string', description: 'Heading alignment (default start).' },
      rtl: { type: 'boolean' }, font: { type: 'string' }, font_size: { type: 'number' },
    },
    required: ['path', 'output'],
  },
  async execute(a, ctx) {
    const abs = await resolvePath(ctx, a.path, 'read');
    if (!/\.docx$/i.test(abs)) throw new ToolError('Only .docx files are supported (convert .doc first, for example with docx_export or LibreOffice).');
    try { await fs.access(abs); } catch { throw new ToolError(`File not found: ${a.path}`); }
    const out = await resolvePath(ctx, a.output, 'write a document at');
    if (!/\.docx$/i.test(out)) throw new ToolError('output must end with .docx');
    // All approvals up front, once — the old multi-step flow asked at every step.
    const outExists = await fs.access(out).then(() => true, () => false);
    await requireApproval(ctx, outExists ? 'overwriteFile' : 'createFile', `${outExists ? 'Overwrite' : 'Write'} document: ${display(ctx, out)}`);
    const wantPdf = a.pdf !== false;
    let pdfAbs = null;
    if (wantPdf) {
      pdfAbs = a.pdf_out ? await resolvePath(ctx, a.pdf_out, 'write a PDF at') : out.replace(/\.docx$/i, '.pdf');
      if (!/\.pdf$/i.test(pdfAbs)) throw new ToolError('pdf_out must end with .pdf');
      const pdfExists = await fs.access(pdfAbs).then(() => true, () => false);
      await requireApproval(ctx, pdfExists ? 'overwriteFile' : 'createFile', `${pdfExists ? 'Overwrite' : 'Create'} file: ${display(ctx, pdfAbs)}`);
      await requireApproval(ctx, 'runCommand', `Run an office program to convert ${display(ctx, out)} to PDF`);
    }
    // 1. Brief inspect, in-process: no tokens, no model round-trip.
    const doc = await loadDocx(abs);
    if (!doc.parts.has('word/styles.xml')) throw new ToolError('This document has no styles part; create it with docx_create or open and save it in Word first.');
    const parsed = splitBody(doc.xml);
    const arabic = hasArabic(parsed.blocks.filter((b) => b.kind === 'p').map((b) => paraText(b.xml)).join(' '));
    const preset = a.preset ?? (arabic ? 'arabic' : undefined);
    const rtl = a.rtl ?? (preset === 'arabic' ? true : undefined);
    const bodyAlign = a.body_align ?? 'justify';
    const headAlign = a.heading_align ?? 'start';
    let headings = Array.isArray(a.headings) ? a.headings : [];
    let guessed = null;
    if (!headings.length && a.auto_headings !== false) {
      guessed = detectHeadings(parsed.blocks);
      headings = guessed.map(({ index, style }) => ({ index, style }));
    }
    // 2. Format: styles + paragraphs + existing tables, single load/save.
    setText(doc, 'word/styles.xml', applyStyleOpts(getText(doc, 'word/styles.xml'), { preset, styles: {}, font: a.font, size: a.font_size }));
    const changed = applyParagraphFormatting(parsed, { headings, bodyAlign, headAlign, rtl });
    const tableInfo = a.format_tables === false ? { tables: parsed.blocks.filter((b) => b.kind === 'tbl').length, restyled: 0 } : restyleTables(parsed, { rtl: rtl ?? false, headerFill: a.header_fill ?? 'D9D9D9' });
    doc.xml = joinBody(parsed);
    await commit(ctx, doc, out);
    // 3. Export the PDF (same converter as docx_export, once).
    let pdfInfo = null;
    if (wantPdf) {
      pdfInfo = await exportPdf(out, pdfAbs, { update_toc: !!a.update_toc, engine: a.engine ?? 'auto', ctx });
      recordChange(ctx, 'pdf written', pdfAbs);
    }
    // 4. One verification pass over the finished artefacts.
    const headingTexts = headings.map((h) => paraText(parsed.blocks[h.index]?.xml ?? '')).filter(Boolean);
    // Table sample: first-row cell texts (paraText concatenates cells without separators,
    // so a raw slice of the whole table never appears verbatim in the PDF).
    const firstTable = parsed.blocks.find((b) => b.kind === 'tbl');
    let tableTexts = [];
    if (firstTable) {
      const firstRow = /<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/.exec(firstTable.xml)?.[0] ?? '';
      tableTexts = [...firstRow.matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g)].map((m) => paraText(m[0]).trim()).filter((t) => t.length >= 3).slice(0, 2);
    }
    const verification = await verifyFormattedDocx(out, wantPdf ? pdfAbs : null, { headingTexts, tableTexts, checkTableHeaders: a.format_tables !== false });
    return {
      output: display(ctx, out), pdf: wantPdf ? display(ctx, pdfAbs) : undefined, preset: preset ?? null,
      headingsAssigned: headings.length, ...(guessed ? { headingsGuessed: guessed.map((g) => `[${g.index}] ${g.text}`) } : {}),
      paragraphsFormatted: changed, tables: tableInfo.tables, tablesRestyled: tableInfo.restyled,
      pdfBytes: pdfInfo?.bytes, pdfEngine: pdfInfo?.engine, verification,
      summary: `formatted ${display(ctx, out)}: ${headings.length} heading(s), ${changed} paragraph(s), ${tableInfo.restyled}/${tableInfo.tables} table header(s) repeating${wantPdf ? `, PDF verified (${verification.pdf?.pages ?? '?'} pages, ${verification.pdf?.chars ?? 0} chars)` : ''}`,
    };
  },
};

// ---------- docx_build_analysis_chapter: one-call analysis-chapter job ----------
//
// The job a weak model used to do in 33 steps and 15+ minutes (observed live,
// 2026-12-08): read a source .docx, extract 20 tables with a new throwaway
// Python script per step, verify percentages by hand, build the chapter in
// intermediate files, merge them. The scripts themselves ran in ~3 s total;
// the 15:26 was 33 model turns waiting ~25 s each on Savant. This tool does
// the whole deterministic part in-process — extract, classify, verify the
// numbers, drop exact duplicates, build the chapter, self-verify — so the
// agent's job is two calls: (1) summarize, write the introduction + one short
// comment per table from the verified numbers; (2) build with those texts.
// Numbers and numbering are code, never model guesses; the introduction and
// comments are model text (or accurate template text when not supplied).

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
/** Parse a number out of a cell ("30", "50.00%", "68.33", "٣٠") — null when not a plain number. */
export function parseNum(s) {
  if (s === null || s === undefined) return null;
  let t = String(s).replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d))).replace(/[%٪\s,]/g, '').replace(/٫/g, '.');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : null;
}
/** Parse a crosstab cell ("7 (38.89%)", "23", "50.00%") into {count?, pct?}. */
export function parseCountPct(s) {
  const t = String(s ?? '').trim();
  if (!t) return {};
  const m = /(-?[\d.,]+)\s*\(\s*(-?[\d.,]+)\s*%/.exec(t);
  if (m) return { count: parseNum(m[1]), pct: parseNum(m[2]) };
  const n = parseNum(t);
  if (n === null) return {};
  return /%/.test(t) ? { pct: n } : { count: n };
}
/** A table's grid: rows of plain cell text. Expands horizontal merges (gridSpan)
 * and vertical merges (vMerge continue carries the cell above) — SPSS pastes use
 * both, e.g. the repeated variable label on a crosstab's top row. Nested tables
 * are not supported (none in the analysis sources this tool is built for). */
export function tableGrid(tblXml) {
  const rows = [];
  for (const tr of tblXml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
    const cells = [];
    for (const tc of tr[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
      const inner = tc[1];
      const text = paraText(tc[0]).trim();
      const span = +(/<w:gridSpan\b[^>]*w:val="(\d+)"/.exec(inner)?.[1] ?? 1);
      const vMerge = /<w:vMerge\b/.test(inner) && !/<w:vMerge\b[^>]*w:val="restart"/.test(inner);
      for (let k = 0; k < span; k++) cells.push({ text, vMerge });
    }
    const prev = rows[rows.length - 1];
    const resolved = cells.map((c, j) => (c.vMerge && prev && prev[j] !== undefined ? prev[j] : c.text));
    if (resolved.length) rows.push(resolved);
  }
  return rows;
}

const TOTAL_RE = /^(المجموع|المجموع الكلي|total)\s*:?$/i;
const ALL_ITEMS_RE = /جميع العبارات|overall|all items/i;
const LINKED_RE = /إذا كانت (إجابتك|اجابتك)|if your answer/i;
const CHI_HDR_RE = /value/i;
const normGrid = (grid) => JSON.stringify(grid.map((r) => r.map((c) => normText(c))));

function headerIdx(row, re) { return row.findIndex((c) => re.test(c)); }

/** Classify one source table grid. Returns {kind, ...parsed} — kind is one of frequency|likert|crosstab|chisquare|unknown. */
export function classifyTable(grid, titleHint = '') {
  if (!grid.length) return { kind: 'unknown', grid };
  const head = grid[0].join(' ');
  if (CHI_HDR_RE.test(head) && /\bdf\b/i.test(head) && /pvalue|p-value|p value|الدلالة/i.test(head)) {
    const data = grid[1] ?? [];
    const first = data[0] ?? '';
    if (/chi-square|كاي/i.test(first) || grid.length === 2) {
      return { kind: 'chisquare', grid, value: parseNum(data[1]), df: parseNum(data[2]), p: parseNum(data[3]) };
    }
  }
  if (/المتوسط الحسابي/.test(head) && /الانحراف المعياري/.test(head)) {
    const meanCol = headerIdx(grid[0], /المتوسط الحسابي/);
    const sdCol = headerIdx(grid[0], /الانحراف المعياري/);
    const weightCol = headerIdx(grid[0], /الوزن النسبي/);
    const textCol = headerIdx(grid[0], /العبارات/);
    const items = [];
    let all = null;
    for (const r of grid.slice(1)) {
      const text = r[textCol >= 0 ? textCol : 3] ?? '';
      const rec = { text: text.trim(), mean: parseNum(r[meanCol]), sd: parseNum(r[sdCol]), weight: parseNum(r[weightCol]) };
      if (ALL_ITEMS_RE.test(text)) all = rec;
      else if (text) items.push(rec);
    }
    return { kind: 'likert', grid, items, all, titleHint };
  }
  if (/التكرار/.test(head) && /النسبة/.test(head)) {
    const freqCol = headerIdx(grid[0], /التكرار/);
    const pctCol = headerIdx(grid[0], /النسبة/);
    const rows = [];
    let total = null;
    for (const r of grid.slice(1)) {
      const label = (r[0] ?? '').trim();
      if (TOTAL_RE.test(label)) { total = parseNum(r[freqCol >= 0 ? freqCol : 1]); continue; }
      if (!label) continue;
      rows.push({ label, freq: parseNum(r[freqCol >= 0 ? freqCol : 1]), pct: parseNum(r[pctCol >= 0 ? pctCol : 2]) });
    }
    const linked = LINKED_RE.test(titleHint) || rows.some((r) => LINKED_RE.test(r.label));
    return { kind: 'frequency', grid, rows, total, titleHint, linked };
  }
  // Crosstab: data cells look like "7 (38.89%)", with a Total row/column.
  const hasCountPct = grid.slice(1).some((r) => r.filter((c) => /\(\s*[\d.,]+\s*%/.test(c)).length >= 2);
  const hasTotal = grid.some((r) => r.some((c) => TOTAL_RE.test(c.trim())));
  if (hasCountPct && hasTotal) {
    // Header rows: a repeated variable-label row on top (SPSS paste), then the category row.
    let hdr = 0;
    const firstRowVals = grid[0].map((c) => c.trim()).filter(Boolean);
    if (firstRowVals.length >= 2 && new Set(firstRowVals).size === 1) hdr = 1;
    const catRow = grid[hdr] ?? [];
    // The Total row's first cell is empty, so exclude it before testing whether
    // the first column repeats the row-variable name on every data row.
    const dataRows = grid.slice(hdr + 1);
    const totalRowIdx = dataRows.findIndex((r) => r.some((c) => TOTAL_RE.test(c.trim())));
    const bodyRows = totalRowIdx >= 0 ? dataRows.filter((_, i) => i !== totalRowIdx) : dataRows;
    const totalRow = totalRowIdx >= 0 ? dataRows[totalRowIdx] : null;
    // The row-variable name sits in the first data row's first cell; the rows
    // below leave that column empty (vertical merge or blank) — that is the
    // SPSS-paste shape, not a missing label.
    const labelCol = bodyRows.length > 1 && (bodyRows[0][0] ?? '').trim() && bodyRows.slice(1).every((r) => !(r[0] ?? '').trim() || (r[0] ?? '').trim() === (bodyRows[0][0] ?? '').trim()) ? 0 : -1;
    const catCol = labelCol === 0 ? 1 : 0;
    const colVar = hdr === 1 ? cleanLabel(grid[0][catCol + 1] ?? '') : '';
    const colCats = catRow.slice(catCol + 1, -1).map((c) => c.trim()).filter(Boolean);
    const rowVar = labelCol === 0 ? cleanLabel(bodyRows[0][0] ?? '') : '';
    const rows = [];
    for (const r of bodyRows) {
      const cat = (r[catCol] ?? '').trim();
      if (!cat) continue;
      rows.push({ cat, cells: r.slice(catCol + 1, -1).map(parseCountPct), total: parseNum(r[r.length - 1]) });
    }
    const totals = totalRow ? { cells: totalRow.slice(catCol + 1, -1).map(parseCountPct), grand: parseNum(totalRow[totalRow.length - 1]) } : null;
    return { kind: 'crosstab', grid, rowVar, colVar, colCats, rows, totals, titleHint };
  }
  return { kind: 'unknown', grid, titleHint };
}

/**
 * Analyse a source .docx in-process: classify every table, drop exact
 * duplicates, detect the sample size, verify every number by code.
 * Returns { sampleSize, tables, duplicates, anomalies, paragraphs }.
 * tables carry kind, title, rows/items and verification {ok, issues}.
 */
export function analyzeSourceDocx(doc) {
  const { blocks } = splitBody(doc.xml);
  const raw = [];
  let lastPara = '';
  blocks.forEach((b, index) => {
    if (b.kind === 'p') {
      const t = paraText(b.xml).trim();
      if (t) lastPara = t;
    } else if (b.kind === 'tbl') {
      const grid = tableGrid(b.xml);
      if (grid.length) raw.push({ index, titleHint: lastPara, grid });
    }
  });
  // Exact duplicates: keep the first, drop the rest, say so.
  const seen = new Map();
  const duplicates = [];
  const kept = [];
  for (const t of raw) {
    const sig = normGrid(t.grid);
    if (seen.has(sig)) { duplicates.push({ sourceIndex: t.index, keptAs: seen.get(sig) }); continue; }
    seen.set(sig, t.index);
    kept.push(t);
  }
  const tables = kept.map((t) => ({ ...classifyTable(t.grid, t.titleHint), sourceIndex: t.index }));
  // Sample size: the mode of the frequency totals and crosstab grand totals.
  const totals = tables.flatMap((t) => (t.kind === 'frequency' && t.total ? [t.total] : t.kind === 'crosstab' && t.totals?.grand ? [t.totals.grand] : []));
  const counts = new Map();
  for (const n of totals) counts.set(n, (counts.get(n) ?? 0) + 1);
  const sampleSize = totals.length ? [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0] : null;
  const anomalies = [];
  if (duplicates.length) anomalies.push(`${duplicates.length} duplicate table(s) dropped (exact copies in the source): source blocks ${duplicates.map((d) => d.sourceIndex).join(', ')}.`);
  if (!sampleSize) anomalies.push('Sample size could not be detected (no totals row found); frequency sums cannot be verified.');
  // Pair each chi-square table with the nearest preceding crosstab.
  let lastCross = null;
  for (const t of tables) {
    if (t.kind === 'crosstab') lastCross = t;
    else if (t.kind === 'chisquare' && lastCross && !lastCross.chi2) lastCross.chi2 = t;
  }
  // Verify every number by code (never by model guess).
  for (const t of tables) {
    const issues = [];
    if (t.kind === 'frequency') {
      const sumFreq = t.rows.reduce((s, r) => s + (r.freq ?? 0), 0);
      const sumPct = t.rows.reduce((s, r) => s + (r.pct ?? 0), 0);
      const multi = sumPct > 100.5;
      t.multiResponse = multi;
      if (multi) {
        issues.push('multi-response question: percentages sum to ' + sumPct.toFixed(2) + '% (they do not sum to 100% by design) — left as-is, never adjusted.');
      } else {
        if (sampleSize && sumFreq !== sampleSize) issues.push(`frequencies sum to ${sumFreq}, not the sample size ${sampleSize}.`);
        if (Math.abs(sumPct - 100) > 0.1 + 0.01 * t.rows.length) issues.push(`percentages sum to ${sumPct.toFixed(2)}%, not 100%.`);
        for (const r of t.rows) {
          if (r.freq !== null && r.pct !== null && sampleSize && Math.abs(r.pct - (r.freq / sampleSize) * 100) > 0.06) {
            issues.push(`"${r.label}": ${r.pct}% does not match ${r.freq}/${sampleSize} (${((r.freq / sampleSize) * 100).toFixed(2)}%).`);
          }
        }
      }
      if (t.linked && !multi && (Math.abs(sumPct - 100) > 0.15 || t.rows.some((r) => r.freq !== null && r.pct !== null && t.total && Math.abs(r.pct - (r.freq / t.total) * 100) > 0.06))) {
        t.adjustedPercentages = t.rows.map((r) => ({ label: r.label, freq: r.freq, pct: r.freq !== null && t.total ? +((r.freq / t.total) * 100).toFixed(2) : r.pct }));
        issues.push('linked question ("إذا كانت إجابتك…"): percentages were illogical, so percentages only were recomputed from the frequencies (frequencies untouched).');
      }
    } else if (t.kind === 'likert') {
      const means = t.items.map((i) => i.mean).filter((m) => m !== null);
      if (means.length && t.all?.mean !== null && t.all?.mean !== undefined) {
        const avg = means.reduce((s, m) => s + m, 0) / means.length;
        if (Math.abs(avg - t.all.mean) > 0.02) issues.push(`axis mean ${t.all.mean} does not match the mean of the item means (${avg.toFixed(2)}).`);
        if (t.all.weight !== null && Math.abs(t.all.weight - (t.all.mean / 5) * 100) > 0.6) {
          issues.push(`relative weight for "all items" is ${t.all.weight}%, but the mean ${t.all.mean} implies ${((t.all.mean / 5) * 100).toFixed(2)}% — source error, kept as-is and flagged.`);
        }
      }
      for (const it of t.items) {
        if (it.mean !== null && it.weight !== null && Math.abs(it.weight - (it.mean / 5) * 100) > 0.6) {
          issues.push(`"${it.text.slice(0, 40)}": weight ${it.weight}% does not match its mean ${it.mean} (${((it.mean / 5) * 100).toFixed(2)}%).`);
        }
      }
    } else if (t.kind === 'crosstab') {
      for (const r of t.rows) {
        const sum = r.cells.reduce((s, c) => s + (c.count ?? 0), 0);
        if (r.total !== null && sum !== r.total) issues.push(`row "${r.cat}": cell counts sum to ${sum}, not the row total ${r.total}.`);
        for (const c of r.cells) {
          if (c.count !== null && c.pct !== null && r.total && Math.abs(c.pct - (c.count / r.total) * 100) > 0.06) {
            issues.push(`row "${r.cat}": ${c.pct}% does not match ${c.count}/${r.total}.`);
          }
        }
      }
      if (t.totals?.grand !== null && sampleSize && t.totals.grand !== sampleSize) issues.push(`grand total ${t.totals.grand} does not match the sample size ${sampleSize}.`);
      if (t.totals) {
        t.colCats.forEach((cat, j) => {
          const colSum = t.rows.reduce((s, r) => s + (r.cells[j]?.count ?? 0), 0);
          const colTotal = t.totals.cells[j]?.count;
          if (colTotal !== null && colTotal !== undefined && colSum !== colTotal) issues.push(`column "${cat}": cell counts sum to ${colSum}, not the column total ${colTotal}.`);
        });
      }
      if (t.chi2) {
        const df = (t.rows.length - 1) * (t.colCats.length - 1);
        if (t.chi2.df !== null && t.chi2.df !== df) issues.push(`chi-square df is ${t.chi2.df}, but (${t.rows.length}-1)x(${t.colCats.length}-1) gives ${df}.`);
        if (t.chi2.p !== null && (t.chi2.p < 0 || t.chi2.p > 1)) issues.push(`chi-square p-value ${t.chi2.p} is outside [0,1].`);
      }
    }
    t.verification = { ok: issues.length === 0, issues };
    if (issues.length) anomalies.push(`Table at source block ${t.sourceIndex} (${t.kind}): ${issues.join(' ')}`);
  }
  // Output numbering: source order, duplicates and chi-square tables excluded
  // (a chi-square result rides under its crosstab, it is not a table of its own).
  let n = 0;
  for (const t of tables) {
    if (t.kind === 'chisquare' || t.kind === 'unknown') { t.outputNumber = null; continue; }
    t.outputNumber = ++n;
  }
  return { sampleSize, tables, duplicates, anomalies, tableCount: raw.length, keptCount: tables.filter((t) => t.outputNumber !== null).length };
}

const AR_ORDINALS = ['الأول', 'الثاني', 'الثالث', 'الرابع', 'الخامس', 'السادس', 'السابع', 'الثامن'];
const cleanLabel = (s) => String(s ?? '').replace(/^\d+\s*[.)]?\s*/, '').replace(/:\s*$/, '').trim();
function likertBand(mean) {
  if (mean === null || mean === undefined) return 'غير محدد';
  if (mean < 2.6) return 'منخفض (غير موافق)';
  if (mean <= 3.4) return 'محايد';
  return 'مرتفع (موافق)';
}
/** Accurate template comment for one output table, computed from the numbers only — used when the model supplies no comment for it. */
export function templateComment(t, n) {
  if (t.kind === 'frequency') {
    const rows = (t.adjustedPercentages ?? t.rows).filter((r) => r.pct !== null).sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0));
    const varName = cleanLabel(t.titleHint) || 'المتغير';
    const top = rows[0], second = rows[1];
    let s = `يوضح الجدول رقم (${n}) توزيع المبحوثين حسب ${varName}، حيث `;
    if (second && top.pct === second.pct) {
      s += `تساوت فئتا «${top.label}» و«${second.label}» بنسبة ${top.pct}% (${top.freq} مبحوثاً لكل منهما).`;
    } else {
      s += `جاءت فئة «${top.label}» في المرتبة الأولى بنسبة ${top.pct}% (${top.freq} مبحوثاً)`;
      if (second) s += `، تلتها فئة «${second.label}» بنسبة ${second.pct}% (${second.freq} مبحوثاً)`;
      s += '.';
      if (top.pct > 50) s += ' وهو ما يشير إلى غلبة هذه الفئة على أفراد العينة.';
    }
    return s;
  }
  if (t.kind === 'likert') {
    const means = t.items.map((i) => i.mean).filter((m) => m !== null);
    const top = [...t.items].sort((a, b) => (b.mean ?? 0) - (a.mean ?? 0))[0];
    const bottom = [...t.items].sort((a, b) => (a.mean ?? 0) - (b.mean ?? 0))[0];
    const mean = t.all?.mean ?? (means.length ? +(means.reduce((s, m) => s + m, 0) / means.length).toFixed(2) : null);
    let s = `بلغ المتوسط الحسابي العام للمحور (${mean})، وهو ما يقع ضمن مستوى (${likertBand(mean)}) وفق مقياس ليكرت الخماسي.`;
    if (top && bottom) s += ` وجاءت العبارة «${top.text.replace(/^\d+\s*/, '')}» بأعلى متوسط (${top.mean})، بينما جاءت العبارة «${bottom.text.replace(/^\d+\s*/, '')}» بأدنى متوسط (${bottom.mean}).`;
    return s;
  }
  if (t.kind === 'crosstab') {
    const c = t.chi2;
    if (!c || c.p === null || c.p === undefined) return `يعرض الجدول رقم (${n}) توزيع المبحوثين حسب ${t.rowVar} و${t.colVar}.`;
    const sig = c.p < 0.05;
    return `أظهر اختبار كاي تربيع للعلاقة بين ${t.rowVar} و${t.colVar} قيمة (كاي تربيع = ${c.value}، درجات الحرية = ${c.df}، مستوى الدلالة = ${c.p})، وهي قيمة ${sig ? 'دالة إحصائياً عند مستوى (0.05)، مما يعني وجود علاقة ذات دلالة إحصائية بين المتغيرين' : 'غير دالة إحصائياً عند مستوى (0.05)، مما يعني عدم وجود علاقة ذات دلالة إحصائية بين المتغيرين'}.`;
  }
  return '';
}
function templateIntro(analysis) {
  const n = analysis.sampleSize ?? '—';
  const demo = analysis.tables.filter((t) => t.kind === 'frequency').length;
  const axes = analysis.tables.filter((t) => t.kind === 'likert').length;
  const tests = analysis.tables.filter((t) => t.kind === 'crosstab').length;
  return `يعرض هذا الفصل نتائج التحليل الإحصائي لبيانات الدراسة الميدانية، حيث بلغ حجم العينة (${n}) مبحوثاً. ويتناول الفصل أولاً الخصائص الشخصية والديموغرافية للمبحوثين في (${demo}) جداول، ثم نتائج محاور الدراسة وفق مقياس ليكرت الخماسي في (${axes}) محاور، ثم اختبار فروض الدراسة باستخدام اختبار كاي تربيع في (${tests}) اختبارات. وقد عُرضت النتائج في جداول مرقمة، يلي كل جدول تعليق يوضح أهم ما تضمنه من نتائج.`;
}

/** Normalise the model's `comments` argument: {"1": "..."} | ["...", ...] | [{table, text}] -> Map(number -> text). */
export function normaliseComments(comments) {
  const out = new Map();
  if (!comments) return out;
  if (Array.isArray(comments)) {
    comments.forEach((c, i) => {
      if (typeof c === 'string' && c.trim()) out.set(i + 1, c);
      else if (c && typeof c === 'object' && c.text) out.set(+(c.table ?? i + 1), String(c.text));
    });
    return out;
  }
  if (typeof comments === 'object') {
    for (const [k, v] of Object.entries(comments)) if (typeof v === 'string' && v.trim()) out.set(+k, v);
  }
  return out;
}

/**
 * Build the chapter document (in memory) from an analysis: Title + introduction,
 * one numbered table per variable/axis/test with a short comment after each.
 * Real Heading styles, justified RTL body, grey repeating table headers.
 */
export function buildChapterDocx(analysis, { intro, comments } = {}) {
  const commentMap = normaliseComments(comments);
  const doc = buildDocx([], { rtl: true });
  const parsed = splitBody(doc.xml);
  const blocks = [];
  const P = (text, style = 'Normal', align = 'justify') => blocks.push({ kind: 'p', xml: paraXml(text, { style, rtl: true, align }) });
  const T = (rows, widths) => blocks.push({ kind: 'tbl', xml: tableXml(rows, { header: true, rtl: true, widths, align: 'center' }) });
  P('مقدمة فصل التحليل الإحصائي', 'Heading1', 'start');
  for (const para of String(intro ?? templateIntro(analysis)).split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean)) P(para);
  const numbered = analysis.tables.filter((t) => t.outputNumber !== null);
  const commentFor = (t) => commentMap.get(t.outputNumber) ?? templateComment(t, t.outputNumber);
  const demo = numbered.filter((t) => t.kind === 'frequency');
  if (demo.length) {
    P('أولاً: الخصائص الشخصية والديموغرافية للعينة', 'Heading2', 'start');
    for (const t of demo) {
      const n = t.outputNumber;
      const varName = cleanLabel(t.titleHint) || 'المتغير';
      P(`جدول (${n}): توزيع المبحوثين حسب ${varName}`, 'Heading3', 'start');
      const rows = (t.adjustedPercentages ?? t.rows).map((r) => [r.label, String(r.freq ?? ''), r.pct === null || r.pct === undefined ? '' : `${r.pct}%`]);
      T([['', 'التكرارات', 'النسبة'], ...rows, ['المجموع', String(analysis.sampleSize ?? t.total ?? ''), '100%']], [0.5, 0.25, 0.25]);
      P(commentFor(t));
    }
  }
  const axes = numbered.filter((t) => t.kind === 'likert');
  if (axes.length) {
    P('ثانياً: محاور الدراسة', 'Heading2', 'start');
    axes.forEach((t, i) => {
      const n = t.outputNumber;
      const title = `المحور ${AR_ORDINALS[i] ?? (i + 1)}`;
      P(`جدول (${n}): ${title}`, 'Heading3', 'start');
      const rows = t.items.map((it, j) => [String(j + 1), it.text.replace(/^\d+\s*/, ''), it.mean ?? '', it.sd ?? '', it.weight === null || it.weight === undefined ? '' : `${it.weight}%`]);
      if (t.all) rows.push(['', 'جميع العبارات', t.all.mean ?? '', t.all.sd ?? '', t.all.weight === null || t.all.weight === undefined ? '' : `${t.all.weight}%`]);
      T([['م.', 'العبارات', 'المتوسط الحسابي', 'الانحراف المعياري', 'الوزن النسبي %'], ...rows], [0.07, 0.47, 0.15, 0.16, 0.15]);
      P(commentFor(t));
    });
  }
  const tests = numbered.filter((t) => t.kind === 'crosstab');
  if (tests.length) {
    P('ثالثاً: اختبار الفروض', 'Heading2', 'start');
    for (const t of tests) {
      const n = t.outputNumber;
      P(`جدول (${n}): العلاقة بين ${t.rowVar} و${t.colVar || 'المتغير الآخر'}`, 'Heading3', 'start');
      const head = [t.rowVar, ...t.colCats, 'المجموع'];
      const body = t.rows.map((r) => [r.cat, ...r.cells.map((c) => (c.count === null ? '' : `${c.count}${c.pct !== null && c.pct !== undefined ? ` (${c.pct}%)` : ''}`)), String(r.total ?? '')]);
      const foot = ['المجموع', ...(t.totals?.cells ?? []).map((c) => (c.count === null ? '' : `${c.count}${c.pct !== null && c.pct !== undefined ? ` (${c.pct}%)` : ''}`)), String(t.totals?.grand ?? '')];
      const widths = [0.3, ...Array(t.colCats.length).fill(0.7 / (t.colCats.length + 1)), 0.7 / (t.colCats.length + 1)];
      T([head, ...body, foot], widths);
      if (t.chi2 && t.chi2.value !== null) {
        P(`نتيجة اختبار كاي تربيع: قيمة كاي تربيع = ${t.chi2.value}، درجات الحرية = ${t.chi2.df}، مستوى الدلالة = ${t.chi2.p}، وهي قيمة ${t.chi2.p < 0.05 ? 'دالة إحصائياً عند مستوى (0.05)' : 'غير دالة إحصائياً عند مستوى (0.05)'}.`);
      }
      P(commentFor(t));
    }
  }
  parsed.blocks = blocks;
  // Arabic preset on the fresh styles part (buildDocx ships minimal styles).
  setText(doc, 'word/styles.xml', applyStyleOpts(getText(doc, 'word/styles.xml'), { preset: 'arabic' }));
  doc.xml = joinBody(parsed);
  return { doc, builtTables: numbered.map((t) => ({ n: t.outputNumber, kind: t.kind, title: t.kind === 'frequency' ? `توزيع المبحوثين حسب ${cleanLabel(t.titleHint)}` : t.kind === 'likert' ? `المحور ${t.outputNumber}` : `العلاقة بين ${t.rowVar} و${t.colVar}` })) };
}

/**
 * Self-verification of a built chapter (re-read from disk in the tool):
 * table titles numbered 1..N in order, every frequency table sums to the
 * sample size, no duplicate table content. Throws on failure — a chapter
 * that does not check out must never be reported as done.
 */
export function verifyChapterDocx(doc, analysis) {
  const { blocks } = splitBody(doc.xml);
  const titles = [];
  for (const b of blocks) {
    if (b.kind !== 'p') continue;
    const m = /^جدول \((\d+)\)/.exec(paraText(b.xml).trim());
    if (m) titles.push(+m[1]);
  }
  const tbls = blocks.filter((b) => b.kind === 'tbl');
  const issues = [];
  const expected = Array.from({ length: titles.length }, (_, i) => i + 1);
  if (titles.join(',') !== expected.join(',')) issues.push(`table numbers are [${titles.join(', ')}], expected sequential 1..${titles.length}.`);
  if (tbls.length !== titles.length) issues.push(`${tbls.length} tables for ${titles.length} numbered titles.`);
  const seen = new Set();
  for (const b of tbls) {
    const sig = normGrid(tableGrid(b.xml));
    if (seen.has(sig)) issues.push('a table appears twice in the output.');
    seen.add(sig);
  }
  if (analysis.sampleSize) {
    for (const b of tbls) {
      const grid = tableGrid(b.xml);
      if (grid.length > 1 && /التكرار/.test(grid[0].join(' ')) && /النسبة/.test(grid[0].join(' '))) {
        const sum = grid.slice(1, -1).reduce((s, r) => s + (parseNum(r[1]) ?? 0), 0);
        if (sum !== analysis.sampleSize) issues.push(`a frequency table sums to ${sum}, not the sample size ${analysis.sampleSize}.`);
      }
    }
  }
  if (issues.length) throw new ToolError(`Chapter self-verification failed: ${issues.join(' ')}`);
  return { passed: true, tables: tbls.length, numbers: titles, sampleSize: analysis.sampleSize };
}

/** Compact summary for the model: the verified numbers it needs to write the introduction and one comment per table. No full document dump. */
function summarizeAnalysis(analysis, file) {
  const tables = analysis.tables.filter((t) => t.outputNumber !== null).map((t) => {
    const base = { n: t.outputNumber, kind: t.kind, verified: t.verification.ok, issues: t.verification.issues };
    if (t.kind === 'frequency') return { ...base, variable: cleanLabel(t.titleHint), rows: (t.adjustedPercentages ?? t.rows).map((r) => [r.label, r.freq, r.pct]), total: t.total, linked: !!t.linked, multiResponse: !!t.multiResponse, adjustedPercentages: !!t.adjustedPercentages };
    if (t.kind === 'likert') return { ...base, items: t.items.map((i) => ({ item: i.text.replace(/^\d+\s*/, ''), mean: i.mean, sd: i.sd, weight: i.weight })), all: t.all };
    if (t.kind === 'crosstab') return { ...base, rowVar: t.rowVar, colVar: t.colVar, colCats: t.colCats, rows: t.rows.map((r) => ({ cat: r.cat, cells: r.cells, total: r.total })), colTotals: t.totals, chi2: t.chi2 ? { value: t.chi2.value, df: t.chi2.df, p: t.chi2.p, significant: t.chi2.p !== null && t.chi2.p < 0.05 } : null };
    return base;
  });
  return {
    file, sampleSize: analysis.sampleSize, sourceTables: analysis.tableCount, tablesKept: analysis.keptCount,
    duplicatesDropped: analysis.duplicates.length, anomalies: analysis.anomalies, tables,
  };
}

const buildChapterTool = {
  name: 'docx_build_analysis_chapter',
  description:
    'ONE-CALL analysis-chapter job — USE THIS for any "build/write the statistical analysis chapter (introduction + tables + comments)" request from a source .docx, instead of writing throwaway scripts to extract tables, verify percentages and build the document step by step. TWO PHASES, TWO CALLS TOTAL: (1) call with mode:"summarize" (or no intro/comments) — it reads the source in-process, classifies every table (demographic frequencies, Likert axes, crosstabs, chi-square), verifies every number by code (frequency sums = sample size, percentages sum to 100%, chi-square df, Likert axis mean and relative weight), drops exact duplicate tables and reports them, and returns a compact verified summary. (2) Write the introduction and one short scientific comment per table FROM THOSE NUMBERS (no referring to previous studies, no "supports/does not support"), then call again with mode:"build", intro and comments {"1": "...", ...} — it builds the full chapter as a new RTL Arabic .docx (numbered tables from (1), grey repeating headers, justified text, real Heading styles, no LaTeX) and self-verifies it (sequential numbering 1..N, every frequency table sums to the sample size, no duplicate table) before reporting success. Tables without a supplied comment get an accurate template comment computed from the numbers. Linked questions ("إذا كانت إجابتك…") stay in separate tables; their percentages are recomputed only when illogical (frequencies never touched). Multi-response questions are never adjusted (their percentages do not sum to 100% by design). Sample size, variable names and topic are read from the source file — the tool works on any analysis with the same chapter spec, not one fixed file.',
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string' }, output: { type: 'string', description: 'Output .docx (build mode only; required there).' },
      mode: { type: 'string', enum: ['auto', 'summarize', 'build'], description: 'auto (default): build when intro or comments are given, else summarize.' },
      intro: { type: 'string', description: 'Model-written introduction paragraphs (blank line between paragraphs). Optional: a template introduction is built from the source when omitted.' },
      comments: { type: 'object', description: 'Model-written comments per output table number: {"1": "...", "2": "..."}. Optional: tables without one get an accurate template comment from the numbers.' },
      sample_size: { type: 'number', description: 'Override the detected sample size (only when the source totals disagree).' },
    },
    required: ['source'],
  },
  async execute(a, ctx) {
    const abs = await resolvePath(ctx, a.source, 'read');
    if (!/\.docx$/i.test(abs)) throw new ToolError('Only .docx files are supported.');
    try { await fs.access(abs); } catch { throw new ToolError(`File not found: ${a.source}`); }
    const doc = await loadDocx(abs);
    const analysis = analyzeSourceDocx(doc);
    if (a.sample_size) analysis.sampleSize = a.sample_size;
    const mode = a.mode ?? ((a.intro || a.comments) ? 'build' : 'summarize');
    if (mode === 'summarize') {
      const summary = summarizeAnalysis(analysis, display(ctx, abs));
      return { ...summary, summary: `source has ${analysis.tableCount} tables (${analysis.keptCount} kept after dropping ${analysis.duplicates.length} exact duplicate(s)); sample size ${analysis.sampleSize ?? 'unknown'}; ${analysis.anomalies.length} anomal(ies) to note. Write the introduction and one short comment per table from these verified numbers, then call again with mode:"build", intro and comments.` };
    }
    if (mode !== 'build') throw new ToolError(`mode must be auto, summarize or build (got "${a.mode}").`);
    if (!a.output) throw new ToolError('Give an "output" path for the built chapter.');
    const out = await resolvePath(ctx, a.output, 'write a document at');
    if (!/\.docx$/i.test(out)) throw new ToolError('output must end with .docx');
    const exists = await fs.access(out).then(() => true, () => false);
    await requireApproval(ctx, exists ? 'overwriteFile' : 'createFile', `${exists ? 'Overwrite' : 'Write'} document: ${display(ctx, out)}`);
    const { doc: built, builtTables } = buildChapterDocx(analysis, { intro: a.intro, comments: a.comments });
    await commit(ctx, built, out);
    const check = await loadDocx(out);
    const verification = verifyChapterDocx(check, analysis);
    return {
      output: display(ctx, out), mode: 'build', sampleSize: analysis.sampleSize, tables: builtTables.length, builtTables,
      duplicatesDropped: analysis.duplicates.length, anomalies: analysis.anomalies, verification,
      summary: `built the analysis chapter into ${display(ctx, out)}: ${builtTables.length} numbered table(s), sample size ${analysis.sampleSize}, ${analysis.duplicates.length} duplicate(s) dropped, self-verification passed (numbering 1..${builtTables.length}, frequency sums = ${analysis.sampleSize}, no duplicate table).`,
    };
  },
};

export const docxTools = [inspectTool, createTool, formatTool, coverTool, tocTool, tableTool, exportTool, formatDocumentTool, buildChapterTool];
