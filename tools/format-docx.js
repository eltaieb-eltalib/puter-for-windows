import fs from 'node:fs/promises';
import { ToolError } from '../utils/errors.js';
import { resolvePath, requireApproval, display, recordChange } from './helpers.js';
import {
  loadDocx, saveDocx, getText, setText, splitBody, joinBody, paraText, paraStyle, setParaProp, setRunProp, headingsOf,
  tocParagraphs, hasArabic, esc, contentWidth,
} from '../documents/ooxml.js';
import { getTemplate, templateNames } from '../documents/templates.js';
import {
  detectHeadings, startsNumbered, formatTable, addHeadingNumbering, numPrXml, addPageNumbers, setPage, isTableCaption, renumberCaption,
} from '../documents/format.js';
import { applyStyleOpts } from './docx.js';

// format_docx: ONE call that formats a whole document from a fixed, tested template.
// No scripts, no per-paragraph tool calls. Writes a NEW file once and returns a compact report.

const isTocStyle = (s) => !!s && /^toc/i.test(s);
const hasPicture = (xml) => /<w:drawing|<w:pict/.test(xml);
const hasFieldChar = (xml) => /<w:fldChar|<w:fldSimple/.test(xml);

/** The caption paragraph for a table: the nearest non-empty paragraph before it (or right after it) that starts with "جدول"/"Table". */
function findCaption(blocks, ti) {
  const near = (from, step) => {
    for (let i = from, n = 0; i >= 0 && i < blocks.length && n < 4; i += step) {
      const b = blocks[i];
      if (b.kind === 'tbl') return null;
      if (b.kind !== 'p') continue;
      const t = paraText(b.xml).trim();
      if (!t) { n++; continue; }
      return isTableCaption(t) ? i : null;
    }
    return null;
  };
  return near(ti - 1, -1) ?? near(ti + 1, 1);
}

export async function formatDocxPackage(doc, opts) {
  const tpl = getTemplate(opts.template);
  if (!tpl) throw new ToolError(`Unknown template "${opts.template}". Available: ${templateNames().join(', ')}.`);
  const rtl = opts.rtl ?? tpl.rtl;
  const report = { template: opts.template, rtl, changes: [], warnings: [] };
  if (!doc.parts.has('word/styles.xml')) throw new ToolError('This document has no styles part; create it with docx_create or open and save it in Word first.');

  // styles
  const styles = {};
  for (const [id, o] of Object.entries(tpl.styles)) {
    styles[id] = { ...o, ...(opts.font ? { font: opts.font, fontCs: opts.font } : {}), ...(opts.font_size && id === 'Normal' ? { size: opts.font_size } : {}), ...(opts.line_spacing && id === 'Normal' ? { lineMultiple: opts.line_spacing } : {}), rtl };
  }
  setText(doc, 'word/styles.xml', applyStyleOpts(getText(doc, 'word/styles.xml'), { styles }));
  report.changes.push(`styles: ${Object.keys(styles).length} (font ${styles.Normal.font} ${styles.Normal.size}pt)`);

  const parsed = splitBody(doc.xml);
  const { blocks } = parsed;

  // headings
  let heads = [];
  const existing = headingsOf(blocks);
  if (opts.headings === false) heads = [];
  else if (Array.isArray(opts.headings)) heads = opts.headings.map((h) => ({ index: h.index, level: +/(\d)/.exec(h.style ?? `Heading${h.level ?? 1}`)?.[1] || 1, text: '' }));
  else heads = existing.length ? [] : detectHeadings(blocks);
  let styled = 0;
  for (const h of heads) {
    const b = blocks[h.index];
    if (!b || b.kind !== 'p') throw new ToolError(`headings: block ${h.index} is not a paragraph.`);
    b.xml = setParaProp(b.xml, 'pStyle', `<w:pStyle w:val="Heading${h.level}"/>`);
    b.xml = setParaProp(b.xml, 'numPr', null); // a heading's number comes from the heading scheme, not from list numbering
    styled++;
  }
  const allHeads = headingsOf(blocks);
  report.headings = { styled, total: allHeads.length, byLevel: [1, 2, 3].map((l) => allHeads.filter((h) => h.level === l).length) };

  // heading numbering
  const wantNum = opts.number_headings ?? tpl.numberHeadings;
  const textNumbered = allHeads.filter((h) => startsNumbered(h.text)).length;
  const doNumber = wantNum === true || (wantNum === 'auto' && allHeads.length > 0 && textNumbered === 0);
  if (doNumber) {
    const numId = addHeadingNumbering(doc, { rtl });
    for (const h of headingsOf(blocks)) {
      const b = blocks[h.index];
      b.xml = setParaProp(b.xml, 'numPr', numPrXml(Math.min(h.level, 3) - 1, numId));
    }
    report.changes.push('heading numbering: 1. / 1.1 / 1.1.1 (multilevel list on Heading1-3)');
  } else if (wantNum === 'auto' && textNumbered) report.changes.push(`heading numbering skipped: ${textNumbered} heading(s) already carry their own number`);

  // paragraphs: direction + alignment for body text
  let bodyParas = 0;
  for (const b of blocks) {
    if (b.kind !== 'p') continue;
    const st = paraStyle(b.xml);
    if (isTocStyle(st) || (st && /^(heading|title|caption)/i.test(st.replace(/\s/g, '')))) {
      b.xml = setParaProp(b.xml, 'bidi', rtl ? '<w:bidi/>' : null);
      b.xml = setRunProp(b.xml, 'rtl', rtl ? '<w:rtl/>' : null);
      continue;
    }
    const text = paraText(b.xml);
    if (!text.trim() && (hasPicture(b.xml) || hasFieldChar(b.xml))) { b.xml = setParaProp(b.xml, 'bidi', rtl ? '<w:bidi/>' : null); continue; }
    // direct formatting that fights the template is removed, so the style decides
    b.xml = setParaProp(b.xml, 'jc', null);
    b.xml = setRunProp(b.xml, 'rFonts', null);
    b.xml = setRunProp(b.xml, 'sz', null);
    b.xml = setRunProp(b.xml, 'szCs', null);
    b.xml = setParaProp(b.xml, 'bidi', rtl ? '<w:bidi/>' : null);
    b.xml = setRunProp(b.xml, 'rtl', rtl ? '<w:rtl/>' : null);
    bodyParas++;
  }
  report.bodyParagraphs = bodyParas;

  // tables and captions
  const usableWidth = contentWidth(doc.xml);
  const tableIdx = blocks.map((b, i) => (b.kind === 'tbl' ? i : -1)).filter((i) => i >= 0);
  let capN = 0, renumbered = 0, autoCaps = 0;
  const uncaptioned = [];
  const font = tpl.styles.Normal.font;
  for (const ti of tableIdx) {
    blocks[ti].xml = formatTable(blocks[ti].xml, { rtl, table: tpl.table, font: opts.font ?? font, hasHeader: opts.table_header !== false, usableWidth });
    let ci = findCaption(blocks, ti);
    if (ci === null && opts.auto_captions) {
      // opt-in: turn the short title paragraph just above the table into its caption ("جدول N: title")
      for (let i = ti - 1, n = 0; i >= 0 && n < 3; i--, n++) {
        const b = blocks[i];
        if (b.kind === 'tbl') break;
        if (b.kind !== 'p') continue;
        const t = paraText(b.xml).trim();
        if (!t || t.length < 3 || /^[/\\*\-–_=.\s]+$/.test(t) || hasPicture(b.xml)) continue;
        if (paraStyle(b.xml) && /^heading/i.test(paraStyle(b.xml))) break; // a real heading is not a table title
        if (t.length <= 90 && !/[.؟?]$/.test(t)) {
          const label = rtl ? 'جدول' : 'Table';
          const clean = t.replace(/\s*[:：]\s*$/, '').replace(/^\s*\d+\s+(?=\S)/, '');
          b.xml = `<w:p>${setRunProp(`<w:r><w:t xml:space="preserve">${esc(`${label} 0: ${clean}`)}</w:t></w:r>`, 'rtl', rtl ? '<w:rtl/>' : null)}</w:p>`;
          ci = i; autoCaps++;
        }
        break;
      }
    }
    if (ci === null) { uncaptioned.push(tableIdx.indexOf(ti) + 1); continue; }
    capN++;
    const cb = blocks[ci];
    const re = renumberCaption(cb.xml, capN);
    if (re) { if (re !== cb.xml) renumbered++; cb.xml = re; }
    else report.warnings.push(`table ${capN}: caption number is split across runs, left as is`);
    cb.xml = setParaProp(cb.xml, 'pStyle', '<w:pStyle w:val="Caption"/>');
    cb.xml = setParaProp(cb.xml, 'numPr', null);
    cb.xml = setParaProp(cb.xml, 'bidi', rtl ? '<w:bidi/>' : null);
    cb.xml = setRunProp(cb.xml, 'rtl', rtl ? '<w:rtl/>' : null);
    if (ci < ti) cb.xml = setParaProp(cb.xml, 'keepNext', '<w:keepNext/>'); else cb.xml = setParaProp(cb.xml, 'keepNext', null);
  }
  report.tables = { total: tableIdx.length, formatted: tableIdx.length, captioned: capN, captionsRenumbered: renumbered, captionsCreatedFromTitle: autoCaps, withoutCaption: uncaptioned.length };
  if (uncaptioned.length) report.warnings.push(`${uncaptioned.length} table(s) have no "جدول N"/"Table N" caption (tables ${uncaptioned.slice(0, 12).join(', ')}${uncaptioned.length > 12 ? ', ...' : ''}). Nothing was invented; pass auto_captions:true to use the title line above each table.`);
  if (tableIdx.length) report.changes.push('tables: direction, borders, header row repeats on every page, rows never split, header shading, cell font');

  // empty paragraph runs
  if (opts.collapse_empty !== false) {
    let run = 0, removed = 0;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const empty = b.kind === 'p' && !paraText(b.xml).trim() && !hasPicture(b.xml) && !hasFieldChar(b.xml) && !/<w:br\b|<w:sectPr/.test(b.xml);
      if (empty) { run++; if (run > 1) { blocks.splice(i, 1); i--; removed++; } } else run = 0;
    }
    if (removed) report.changes.push(`${removed} extra empty paragraph(s) removed (one blank line kept)`);
  }

  // TOC
  if (opts.toc) {
    if (/instrText[^>]*>\s*TOC\b/.test(parsed.blocks.map((b) => b.xml).join(''))) report.warnings.push('document already has a TOC; not added again');
    else {
      const heads2 = headingsOf(blocks).filter((h) => h.text.trim());
      if (!heads2.length) report.warnings.push('toc requested but no headings were found');
      else {
        const title = opts.toc_title ?? (rtl ? 'الفهرس' : 'Contents');
        const paras = tocParagraphs({ title, levels: '1-3', rtl, entries: heads2.map((h) => ({ text: h.text, level: h.level })) }).map((xml) => ({ kind: 'p', xml }));
        paras.push({ kind: 'p', xml: '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' });
        blocks.splice(0, 0, ...paras);
        report.changes.push(`table of contents field with ${heads2.length} entries (page numbers are filled when rendered/opened in Word)`);
        let settings = getText(doc, 'word/settings.xml');
        if (settings && !/updateFields/.test(settings)) setText(doc, 'word/settings.xml', settings.replace(/(<w:settings\b[^>]*>)/, '$1<w:updateFields w:val="true"/>'));
      }
    }
  }
  doc.xml = joinBody(parsed);

  if (opts.page_setup !== false && tpl.page) { if (setPage(doc, tpl.page)) report.changes.push(`page: ${tpl.page.size}, margins ${tpl.page.marginCm.left} cm`); }
  if ((opts.page_numbers ?? tpl.pageNumbers) !== false) {
    const n = addPageNumbers(doc, { rtl, font: opts.font ?? font, size: Math.min(12, styles.Normal.size ?? 12) });
    report.changes.push(`page numbers: bottom centre in ${n} section(s)`);
  }
  return report;
}

const formatTool = {
  name: 'format_docx',
  description:
    'FORMAT A WHOLE DOCUMENT IN ONE CALL from a fixed tested template. Writes a NEW .docx (output) once. ' +
    `template: ${templateNames().join(' | ')} (arabic-research is the default for Arabic text). Does: real Styles (font, size, justify, RTL), headings detected and styled (الفصل/المبحث/أولاً/1.1 patterns; or pass headings [{index,level}]), optional multilevel heading numbering, table captions renumbered ("جدول N"), every table RTL with a repeating header row and rows that do not split, extra blank lines collapsed, page numbers in the footer, optional TOC (toc:true), A4 page. ` +
    'Options: font, font_size, line_spacing, number_headings (true|false|"auto"), auto_captions (use the title line above an uncaptioned table; changes text, off by default), toc, toc_title, page_numbers (false to skip), collapse_empty (false to keep), rtl. ' +
    'Never write python/node scripts for formatting: call this, then docx_structure to verify, then render_check. Returns a short report (counts, warnings), not the document.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Input .docx.' },
      output: { type: 'string', description: 'Output .docx (same path as input overwrites, which asks the user).' },
      template: { type: 'string', enum: templateNames() },
      font: { type: 'string' }, font_size: { type: 'number' }, line_spacing: { type: 'number' }, rtl: { type: 'boolean' },
      headings: { type: 'array', description: 'Optional explicit headings [{index, level}] (indexes from docx_structure). Default: detect.' },
      number_headings: { type: 'string', enum: ['true', 'false', 'auto'] },
      auto_captions: { type: 'boolean' }, toc: { type: 'boolean' }, toc_title: { type: 'string' },
      page_numbers: { type: 'boolean' }, collapse_empty: { type: 'boolean' }, table_header: { type: 'boolean' }, page_setup: { type: 'boolean' },
    },
    required: ['path', 'output'],
  },
  async execute(a, ctx) {
    const abs = await resolvePath(ctx, a.path, 'read');
    if (!/\.docx$/i.test(abs)) throw new ToolError('Only .docx files are supported.');
    try { await fs.access(abs); } catch { throw new ToolError(`File not found: ${a.path}`); }
    const out = await resolvePath(ctx, a.output, 'write a document at');
    if (!/\.docx$/i.test(out)) throw new ToolError('output must end with .docx');
    const exists = await fs.access(out).then(() => true, () => false);
    await requireApproval(ctx, exists ? 'overwriteFile' : 'createFile', `${exists ? 'Overwrite' : 'Create'} formatted document: ${display(ctx, out)}`);
    const doc = await loadDocx(abs);
    const sample = splitBody(doc.xml).blocks.filter((b) => b.kind === 'p').map((b) => paraText(b.xml)).join(' ');
    const arabic = hasArabic(sample);
    const nh = a.number_headings === undefined ? undefined : a.number_headings === 'auto' ? 'auto' : a.number_headings === true || a.number_headings === 'true';
    const opts = { ...a, number_headings: nh, template: a.template ?? (arabic ? 'arabic-research' : 'english-report') };
    const report = await formatDocxPackage(doc, opts);
    await ctx.checkpoint?.protect(out);
    await fs.mkdir((await import('node:path')).dirname(out), { recursive: true });
    await saveDocx(doc, out);
    recordChange(ctx, 'document written', out);
    return {
      output: display(ctx, out), ...report,
      summary: `formatted ${display(ctx, out)} with ${report.template}: ${report.headings.total} heading(s), ${report.tables.total} table(s)${report.warnings.length ? `, ${report.warnings.length} warning(s)` : ''}. Next: render_check.`,
    };
  },
};

// ---------------- docx_structure ----------------
const FONT_RE = /<w:rFonts\b([^>]*)\/>/g;

export function analyzeStructure(doc, { maxOutline = 60 } = {}) {
  const parsed = splitBody(doc.xml);
  const { blocks } = parsed;
  const styles = getText(doc, 'word/styles.xml') ?? '';
  const paras = blocks.filter((b) => b.kind === 'p');
  const text = paras.map((b) => paraText(b.xml)).join(' ');
  const rtlDoc = hasArabic(text);
  const heads = headingsOf(blocks);
  const outline = heads.slice(0, maxOutline).map((h) => `${'  '.repeat(h.level - 1)}[${h.index}] H${h.level} ${h.text.slice(0, 70)}`);
  const fonts = {};
  const countFont = (xml) => { for (const m of xml.matchAll(FONT_RE)) { const f = /w:(?:ascii|cs)="([^"]+)"/.exec(m[1])?.[1]; if (f) fonts[f] = (fonts[f] ?? 0) + 1; } };
  for (const b of blocks) countFont(b.xml);
  const styleFonts = [...styles.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[\s\S]*?<\/w:style>/g)].filter((m) => /^(Normal|Heading[123])$/.test(m[1])).map((m) => ({ style: m[1], font: /w:(?:ascii|cs)="([^"]+)"/.exec(m[0])?.[1] ?? '-', size: (+/<w:sz w:val="(\d+)"/.exec(m[0])?.[1] || 0) / 2 }));
  const tables = [];
  blocks.forEach((b, i) => {
    if (b.kind !== 'tbl') return;
    const rows = (b.xml.match(/<w:tr[\s>]/g) || []).length;
    const cols = Math.max(0, ...b.xml.split(/<w:tr[\s>]/).slice(1).map((r) => (r.match(/<w:tc[\s>]/g) || []).length));
    const cap = findCaption(blocks, i);
    tables.push({ index: i, rows, cols, rtl: /<w:bidiVisual/.test(b.xml), headerRepeats: /<w:tblHeader/.test(b.xml), rowsSplit: !/<w:cantSplit/.test(b.xml), caption: cap === null ? null : paraText(blocks[cap].xml).trim().slice(0, 60) });
  });
  const arabicNotRtl = paras.filter((b) => hasArabic(paraText(b.xml)) && !/<w:bidi\b/.test(b.xml) && !/<w:bidi\b/.test(/<w:style\b[^>]*w:styleId="Normal"[\s\S]*?<\/w:style>/.exec(styles)?.[0] ?? '')).length;
  let emptyRuns = 0, run = 0;
  for (const b of blocks) { if (b.kind === 'p' && !paraText(b.xml).trim() && !/<w:drawing|<w:br\b|<w:fldChar/.test(b.xml)) { run++; if (run === 2) emptyRuns++; } else run = 0; }
  const footers = [...doc.parts.keys()].filter((k) => /^word\/footer\d+\.xml$/.test(k));
  const pageNumbers = footers.some((k) => /instrText[^>]*>\s*PAGE\b|<w:fldSimple[^>]*PAGE/.test(doc.parts.get(k).toString('utf8')));
  const toc = /instrText[^>]*>\s*TOC\b/.test(doc.xml);
  const sections = (doc.xml.match(/<w:sectPr\b/g) || []).length;
  const issues = [];
  if (rtlDoc && arabicNotRtl) issues.push(`${arabicNotRtl} Arabic paragraph(s) are not right-to-left`);
  if (rtlDoc && tables.some((t) => !t.rtl)) issues.push(`${tables.filter((t) => !t.rtl).length} table(s) are left-to-right in an Arabic document (first column on the left)`);
  if (tables.some((t) => t.rows > 3 && !t.headerRepeats)) issues.push(`${tables.filter((t) => t.rows > 3 && !t.headerRepeats).length} table(s) do not repeat the header row`);
  if (tables.some((t) => t.rowsSplit)) issues.push(`${tables.filter((t) => t.rowsSplit).length} table(s) allow a row to split across pages`);
  if (tables.some((t) => !t.caption)) issues.push(`${tables.filter((t) => !t.caption).length} table(s) have no caption`);
  if (!heads.length) issues.push('no heading styles (Heading 1-3) found');
  else for (let i = 1; i < heads.length; i++) if (heads[i].level > heads[i - 1].level + 1) { issues.push(`heading level skips at block ${heads[i].index} (H${heads[i - 1].level} then H${heads[i].level})`); break; }
  if (Object.keys(fonts).length > 3) issues.push(`${Object.keys(fonts).length} different fonts used directly in the text`);
  if (emptyRuns) issues.push(`${emptyRuns} place(s) with several blank paragraphs in a row`);
  if (!pageNumbers) issues.push('no page number field in a footer');
  return {
    blocks: blocks.length, paragraphs: paras.length, headings: heads.length, headingsByLevel: [1, 2, 3].map((l) => heads.filter((h) => h.level === l).length),
    rtlDocument: rtlDoc, tables: { count: tables.length, list: tables.slice(0, 40) }, pictures: [...doc.parts.keys()].filter((k) => k.startsWith('word/media/')).length,
    sections, toc, pageNumbers, styleFonts, directFonts: fonts, outline, issues,
  };
}

const structureTool = {
  name: 'docx_structure',
  description: 'Compact whole-document structure of a .docx in ONE call: outline (headings with block indexes), tables (rows x cols, RTL, repeating header, caption), fonts, sections, TOC, page numbers, and a list of formatting issues to fix. Use it instead of dumping every paragraph (docx_inspect). Read-only.',
  readOnly: true,
  cache: 'workspace',
  parameters: { type: 'object', properties: { path: { type: 'string' }, max_outline: { type: 'integer' } }, required: ['path'] },
  async execute({ path: p, max_outline = 60 }, ctx) {
    const abs = await resolvePath(ctx, p, 'read');
    const doc = await loadDocx(abs);
    const r = analyzeStructure(doc, { maxOutline: max_outline });
    return { file: display(ctx, abs), ...r, summary: `${r.paragraphs} paragraphs, ${r.headings} headings, ${r.tables.count} tables, ${r.issues.length} issue(s)` };
  },
};

export const formatDocxTools = [formatTool, structureTool];
