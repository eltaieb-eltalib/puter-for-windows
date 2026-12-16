import fs from 'node:fs/promises';
import { listZip, readZipEntry, createZip } from '../utils/zip.js';
import { ToolError } from '../utils/errors.js';

/**
 * Small, dependency-free .docx toolkit: read/write the package, split the body into top-level blocks,
 * edit paragraph/run/style properties in schema order, insert pictures and a TOC field.
 * Operates on the XML text directly and keeps every other part of the package byte-for-byte.
 * Verified here by rendering with LibreOffice; NOT verified with Microsoft Word.
 */

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
export const hasArabic = (s) => /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(s);

// ---------------- package ----------------
export async function loadDocx(file, { maxTotal = 200 * 1024 * 1024 } = {}) {
  let entries;
  try { entries = await listZip(file); } catch { throw new ToolError(`${file} is not a .docx (not a zip file).`); }
  const parts = new Map();
  let total = 0;
  for (const e of entries) {
    if (e.dir) continue;
    total += e.size;
    if (total > maxTotal) throw new ToolError('The document package is too large to edit safely.');
    parts.set(e.name, (await readZipEntry(file, e.name, { maxBytes: 100 * 1024 * 1024 })).data);
  }
  if (!parts.has('word/document.xml')) throw new ToolError(`${file} has no word/document.xml: not a Word document (.doc files must be converted to .docx first).`);
  const doc = { parts, get xml() { return parts.get('word/document.xml').toString('utf8'); }, set xml(v) { parts.set('word/document.xml', Buffer.from(v, 'utf8')); } };
  return doc;
}
export async function saveDocx(doc, file) {
  const order = ['[Content_Types].xml', '_rels/.rels'];
  const files = {};
  for (const n of order) if (doc.parts.has(n)) files[n] = doc.parts.get(n);
  for (const [n, d] of doc.parts) if (!(n in files)) files[n] = d;
  await fs.writeFile(file, createZip(files));
}
export const getText = (doc, name) => (doc.parts.has(name) ? doc.parts.get(name).toString('utf8') : null);
export const setText = (doc, name, v) => doc.parts.set(name, Buffer.from(v, 'utf8'));

// ---------------- body blocks ----------------
/** Split <w:body> into top-level blocks: {kind:'p'|'tbl'|'sectPr'|'other', xml}. Returns {head, blocks, tail}. */
export function splitBody(xml) {
  const open = /<w:body\b[^>]*>/.exec(xml);
  const close = xml.lastIndexOf('</w:body>');
  if (!open || close < 0) throw new ToolError('Unreadable document body.');
  const head = xml.slice(0, open.index + open[0].length), inner = xml.slice(open.index + open[0].length, close), tail = xml.slice(close);
  const blocks = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== '<') { i++; continue; }
    const m = /^<(w:[A-Za-z]+)\b[^>]*?(\/?)>/.exec(inner.slice(i, i + 4000));
    if (!m) { const nx = inner.indexOf('>', i); i = nx < 0 ? inner.length : nx + 1; continue; }
    const name = m[1];
    let end;
    if (m[2] === '/') end = i + m[0].length;
    else {
      let depth = 1, pos = i + m[0].length;
      const re = new RegExp(`<(/?)${name}(?=[\\s>/])[^>]*?(/?)>`, 'g');
      re.lastIndex = pos;
      let t;
      while ((t = re.exec(inner))) {
        if (t[1] === '/') depth--; else if (t[2] !== '/') depth++;
        if (depth === 0) { pos = re.lastIndex; break; }
      }
      if (depth !== 0) throw new ToolError(`Unbalanced <${name}> in the document.`);
      end = pos;
    }
    blocks.push({ kind: name === 'w:p' ? 'p' : name === 'w:tbl' ? 'tbl' : name === 'w:sectPr' ? 'sectPr' : 'other', xml: inner.slice(i, end) });
    i = end;
  }
  return { head, blocks, tail };
}
export const joinBody = ({ head, blocks, tail }) => head + blocks.map((b) => b.xml).join('') + tail;

export const paraText = (xml) => unesc([...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('') + (/<w:instrText/.test(xml) ? '' : ''));
export const paraStyle = (xml) => /<w:pStyle\s+w:val="([^"]*)"/.exec(xml)?.[1] ?? null;

// ---------------- property editing in schema order ----------------
export const PPR_ORDER = ['pStyle', 'keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'widowControl', 'numPr', 'suppressLineNumbers', 'pBdr', 'shd', 'tabs', 'suppressAutoHyphens', 'kinsoku', 'wordWrap', 'overflowPunct', 'topLinePunct', 'autoSpaceDE', 'autoSpaceDN', 'bidi', 'adjustRightInd', 'snapToGrid', 'spacing', 'ind', 'contextualSpacing', 'mirrorIndents', 'suppressOverlap', 'jc', 'textDirection', 'textAlignment', 'textboxTightWrap', 'outlineLvl', 'divId', 'cnfStyle', 'rPr', 'sectPr', 'pPrChange'];
export const RPR_ORDER = ['rStyle', 'rFonts', 'b', 'bCs', 'i', 'iCs', 'caps', 'smallCaps', 'strike', 'dstrike', 'outline', 'shadow', 'emboss', 'imprint', 'noProof', 'snapToGrid', 'vanish', 'webHidden', 'color', 'spacing', 'w', 'kern', 'position', 'sz', 'szCs', 'highlight', 'u', 'effect', 'bdr', 'shd', 'fitText', 'vertAlign', 'rtl', 'cs', 'em', 'lang', 'eastAsianLayout', 'specVanish', 'oMath'];

/** Child elements of a property container as [{name, xml}]. */
function children(inner) {
  const out = [];
  let i = 0;
  while (i < inner.length) {
    const m = /<w:([A-Za-z]+)\b[^>]*?(\/?)>/y;
    m.lastIndex = i;
    const t = m.exec(inner);
    if (!t) { i++; continue; }
    let end = m.lastIndex;
    if (t[2] !== '/') {
      const close = inner.indexOf(`</w:${t[1]}>`, end);
      if (close < 0) { i = end; continue; }
      end = close + `</w:${t[1]}>`.length;
    }
    out.push({ name: t[1], xml: inner.slice(i, end) });
    i = end;
  }
  return out;
}
/** Set (xml string) or remove (null) one child in a container ("<w:pPr>...</w:pPr>" or '' ), keeping schema order. Returns the new container xml. */
export function setProp(container, tag, name, childXml, order) {
  const m = new RegExp(`^<w:${tag}\\b[^>]*?(/?)>`).exec(container || '');
  let inner = '';
  let attrs = '';
  if (m) {
    attrs = m[0].replace(/\/?>$/, '').replace(`<w:${tag}`, '');
    inner = m[1] === '/' ? '' : container.slice(m[0].length, container.lastIndexOf(`</w:${tag}>`));
  }
  const kids = children(inner).filter((k) => k.name !== name);
  if (childXml) kids.push({ name, xml: childXml });
  const rank = (n) => { const r = order.indexOf(n); return r < 0 ? order.length : r; };
  kids.sort((a, b) => rank(a.name) - rank(b.name)); // stable in modern Node
  return kids.length ? `<w:${tag}${attrs}>${kids.map((k) => k.xml).join('')}</w:${tag}>` : '';
}
const splitPPr = (pxml) => {
  const m = /<w:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:pPr>)/.exec(pxml);
  return m ? { ppr: m[0], before: pxml.slice(0, m.index), after: pxml.slice(m.index + m[0].length) } : null;
};
export function setParaProp(pxml, name, childXml) {
  const head = /^<w:p\b[^>]*>/.exec(pxml)[0];
  const sp = splitPPr(pxml);
  const ppr = setProp(sp ? sp.ppr : '', 'pPr', name, childXml, PPR_ORDER);
  if (sp) return sp.before + ppr + sp.after;
  return head + ppr + pxml.slice(head.length);
}
const JC = { justify: 'both', both: 'both', start: 'left', left: 'left', end: 'right', right: 'right', center: 'center' };
export const jcVal = (a) => JC[a] ?? (() => { throw new ToolError(`Unknown alignment "${a}" (use justify, start, end, center).`); })();

/** Apply a run property to every run of a paragraph. */
export function setRunProp(pxml, name, childXml) {
  return pxml.replace(/<w:r\b([^>]*)>([\s\S]*?)<\/w:r>/g, (all, attrs, inner) => {
    const m = /^<w:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:rPr>)/.exec(inner);
    const rpr = setProp(m ? m[0] : '', 'rPr', name, childXml, RPR_ORDER);
    return `<w:r${attrs}>${rpr}${m ? inner.slice(m[0].length) : inner}</w:r>`;
  });
}

// ---------------- styles ----------------
export const STYLE_NAMES = { Normal: 'Normal', Caption: 'caption', Heading1: 'heading 1', Heading2: 'heading 2', Heading3: 'heading 3', Title: 'Title', TOCHeading: 'TOC Heading', TOC1: 'toc 1', TOC2: 'toc 2', TOC3: 'toc 3' };

/** Edit or create a paragraph style. opts: font, fontCs, size (pt), bold, color(hex), align, rtl, lineExact(pt)|lineMultiple, before, after (pt), keepNext, outline (0-8) */
export function upsertStyle(stylesXml, id, opts = {}) {
  const re = new RegExp(`<w:style\\b[^>]*w:styleId="${id}"[^>]*>[\\s\\S]*?</w:style>`);
  let style = re.exec(stylesXml)?.[0];
  const created = !style;
  if (!style) style = `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${STYLE_NAMES[id] ?? id}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'}<w:qFormat/></w:style>`;
  const grab = (tag) => new RegExp(`<w:${tag}\\b[^>]*?(?:/>|>[\\s\\S]*?</w:${tag}>)`).exec(style)?.[0] ?? '';
  let ppr = grab('pPr'), rpr = grab('rPr');
  const wrap = (s, tag) => (s ? s : '');
  if (opts.align) ppr = setProp(ppr, 'pPr', 'jc', `<w:jc w:val="${jcVal(opts.align)}"/>`, PPR_ORDER);
  if (opts.rtl !== undefined) ppr = setProp(ppr, 'pPr', 'bidi', opts.rtl ? '<w:bidi/>' : null, PPR_ORDER);
  if (opts.lineExact || opts.lineMultiple || opts.before !== undefined || opts.after !== undefined) {
    const cur = /<w:spacing\b([^>]*)\/>/.exec(ppr)?.[1] ?? '';
    const attr = (n) => new RegExp(`w:${n}="([^"]*)"`).exec(cur)?.[1];
    const a = { before: attr('before'), after: attr('after'), line: attr('line'), lineRule: attr('lineRule') };
    if (opts.before !== undefined) a.before = String(Math.round(opts.before * 20));
    if (opts.after !== undefined) a.after = String(Math.round(opts.after * 20));
    if (opts.lineExact) { a.line = String(Math.round(opts.lineExact * 20)); a.lineRule = 'exact'; }
    else if (opts.lineMultiple) { a.line = String(Math.round(opts.lineMultiple * 240)); a.lineRule = 'auto'; }
    ppr = setProp(ppr, 'pPr', 'spacing', `<w:spacing${Object.entries(a).filter(([, v]) => v !== undefined).map(([k, v]) => ` w:${k}="${v}"`).join('')}/>`, PPR_ORDER);
  }
  if (opts.keepNext !== undefined) ppr = setProp(ppr, 'pPr', 'keepNext', opts.keepNext ? '<w:keepNext/>' : null, PPR_ORDER);
  if (opts.outline !== undefined) ppr = setProp(ppr, 'pPr', 'outlineLvl', `<w:outlineLvl w:val="${opts.outline}"/>`, PPR_ORDER);
  if (opts.font || opts.fontCs) {
    const f = opts.font ?? '', c = opts.fontCs ?? opts.font ?? '';
    rpr = setProp(rpr, 'rPr', 'rFonts', `<w:rFonts${f ? ` w:ascii="${esc(f)}" w:hAnsi="${esc(f)}"` : ''}${c ? ` w:cs="${esc(c)}"` : ''}${f ? ` w:eastAsia="${esc(f)}"` : ''}/>`, RPR_ORDER);
  }
  if (opts.bold !== undefined) { rpr = setProp(rpr, 'rPr', 'b', opts.bold ? '<w:b/>' : null, RPR_ORDER); rpr = setProp(rpr, 'rPr', 'bCs', opts.bold ? '<w:bCs/>' : null, RPR_ORDER); }
  if (opts.color) rpr = setProp(rpr, 'rPr', 'color', `<w:color w:val="${String(opts.color).replace(/[^0-9A-Fa-f]/g, '').slice(0, 6)}"/>`, RPR_ORDER);
  if (opts.size) { rpr = setProp(rpr, 'rPr', 'sz', `<w:sz w:val="${Math.round(opts.size * 2)}"/>`, RPR_ORDER); rpr = setProp(rpr, 'rPr', 'szCs', `<w:szCs w:val="${Math.round(opts.size * 2)}"/>`, RPR_ORDER); }
  // Rebuild the style: keep everything except old pPr/rPr, then add the new ones in schema order (… qFormat, … pPr, rPr).
  const head = /^<w:style\b[^>]*>/.exec(style)[0];
  let body = style.slice(head.length, style.lastIndexOf('</w:style>'));
  for (const t of ['pPr', 'rPr']) body = body.replace(new RegExp(`<w:${t}\\b[^>]*?(?:/>|>[\\s\\S]*?</w:${t}>)`), '');
  const out = `${head}${body}${ppr}${rpr}</w:style>`;
  void wrap;
  if (created) return stylesXml.replace('</w:styles>', `${out}</w:styles>`);
  return stylesXml.replace(re, out);
}

// ---------------- minimal document builder ----------------
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
export function runXml(text, { rtl = false } = {}) {
  return `<w:r>${rtl ? '<w:rPr><w:rtl/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}
export function paraXml(text, { style = null, rtl = false, align = null, pageBreakBefore = false } = {}) {
  let p = `<w:p>${text === '' ? '' : runXml(text, { rtl })}</w:p>`;
  if (pageBreakBefore) p = setParaProp(p, 'pageBreakBefore', '<w:pageBreakBefore/>');
  if (align) p = setParaProp(p, 'jc', `<w:jc w:val="${jcVal(align)}"/>`);
  if (rtl) p = setParaProp(p, 'bidi', '<w:bidi/>');
  if (style) p = setParaProp(p, 'pStyle', `<w:pStyle w:val="${style}"/>`);
  return p;
}
const STYLES0 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="60"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="TOCHeading"><w:name w:val="TOC Heading"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="240" w:after="240"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="TOC1"><w:name w:val="toc 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9016"/></w:tabs><w:spacing w:after="100"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="TOC2"><w:name w:val="toc 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9016"/></w:tabs><w:spacing w:after="100"/><w:ind w:left="220"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="TOC3"><w:name w:val="toc 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9016"/></w:tabs><w:spacing w:after="100"/><w:ind w:left="440"/></w:pPr></w:style></w:styles>`;
const SECT = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>';

/** Build a new .docx package from paragraphs: [{text, style?, rtl?, align?, pageBreakBefore?}] */
export function buildDocx(paragraphs, { rtl = false } = {}) {
  const body = paragraphs.map((p) => (typeof p === 'string' ? paraXml(p, { rtl }) : paraXml(p.text ?? '', { rtl, ...p }))).join('');
  const parts = new Map();
  const t = (n, s) => parts.set(n, Buffer.from(s, 'utf8'));
  t('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>');
  t('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  t('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>');
  t('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${body}${SECT}</w:body></w:document>`);
  t('word/styles.xml', STYLES0);
  t('word/settings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings ${NS}><w:defaultTabStop w:val="720"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`);
  const doc = { parts, get xml() { return parts.get('word/document.xml').toString('utf8'); }, set xml(v) { parts.set('word/document.xml', Buffer.from(v, 'utf8')); } };
  return doc;
}

// ---------------- images ----------------
export function imageInfo(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { ext: 'png', mime: 'image/png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { ext: 'jpeg', mime: 'image/jpeg', h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return { ext: 'jpeg', mime: 'image/jpeg', w: 0, h: 0 };
  }
  if (buf.subarray(0, 4).toString() === 'GIF8') return { ext: 'gif', mime: 'image/gif', w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  return null; // SVG/WebP etc. are not inserted (Word 2010 cannot show them)
}

export function inlinePictureXml(rid, id, name, alt, cx, cy) {
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${esc(name)}" descr="${esc(alt)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${esc(name)}" descr="${esc(alt)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

/** Add an image part + relationship + content type. Returns the relationship id. */
export function addImagePart(doc, buf, info) {
  const n = [...doc.parts.keys()].filter((k) => k.startsWith('word/media/')).length + 1;
  const name = `word/media/image${n}.${info.ext}`;
  doc.parts.set(name, buf);
  let ct = getText(doc, '[Content_Types].xml');
  if (!new RegExp(`Extension="${info.ext}"`, 'i').test(ct)) ct = ct.replace('<Default ', `<Default Extension="${info.ext}" ContentType="${info.mime}"/><Default `);
  setText(doc, '[Content_Types].xml', ct);
  let rels = getText(doc, 'word/_rels/document.xml.rels');
  if (!rels) rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  const ids = [...rels.matchAll(/Id="rId(\d+)"/g)].map((m) => +m[1]);
  const rid = `rId${Math.max(0, ...ids) + 1}`;
  rels = rels.replace('</Relationships>', `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${n}.${info.ext}"/></Relationships>`);
  setText(doc, 'word/_rels/document.xml.rels', rels);
  return rid;
}

// ---------------- TOC ----------------
export function tocParagraphs({ title = 'Contents', levels = '1-3', entries = null, rtl = false, titleStyle = 'TOCHeading', resultText = 'Right-click and choose Update Field to build the table of contents.' } = {}) {
  const out = [];
  if (title) out.push(paraXml(title, { style: titleStyle, rtl, align: rtl ? 'start' : null }));
  const fld = (kind, extra = '') => `<w:r><w:fldChar w:fldCharType="${kind}"${extra}/></w:r>`;
  const instr = `<w:r><w:instrText xml:space="preserve"> TOC \\o "${levels}" \\h \\z \\u </w:instrText></w:r>`;
  const lines = entries?.length ? entries : [{ text: resultText, level: 1, page: '' }];
  lines.forEach((e, i) => {
    let p = '<w:p>';
    if (i === 0) p += fld('begin', ' w:dirty="true"') + instr + fld('separate');
    p += `<w:r>${rtl ? '<w:rPr><w:rtl/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(e.text)}</w:t></w:r>`;
    if (e.page !== undefined && e.page !== '') p += `<w:r>${rtl ? '<w:rPr><w:rtl/></w:rPr>' : ''}<w:tab/></w:r><w:r><w:t>${esc(e.page)}</w:t></w:r>`;
    if (i === lines.length - 1) p += fld('end');
    p += '</w:p>';
    p = setParaProp(p, 'pStyle', `<w:pStyle w:val="TOC${Math.min(3, e.level ?? 1)}"/>`);
    if (rtl) p = setParaProp(p, 'bidi', '<w:bidi/>');
    out.push(p);
  });
  return out;
}

/** Headings: [{index, level, text}] */
export function headingsOf(blocks) {
  const out = [];
  blocks.forEach((b, index) => {
    if (b.kind !== 'p') return;
    const st = paraStyle(b.xml);
    const m = st && /^(?:Heading|heading ?)(\d)$/.exec(st);
    if (m) out.push({ index, level: +m[1], text: paraText(b.xml) });
  });
  return out;
}

// ---------------- tables ----------------
/** Usable text width in twips from the body's section properties (page width minus margins). Fallback: A4 with 1440 margins. */
export function contentWidth(docXml) {
  const sz = [...docXml.matchAll(/<w:pgSz\b[^>]*w:w="(\d+)"/g)].map((m) => +m[1]);
  const mar = [...docXml.matchAll(/<w:pgMar\b[^>]*>/g)].map((m) => {
    const l = /w:left="(\d+)"/.exec(m[0])?.[1];
    const r = /w:right="(\d+)"/.exec(m[0])?.[1];
    return { left: l === undefined ? 1440 : +l, right: r === undefined ? 1440 : +r };
  });
  const w = sz.length ? sz[sz.length - 1] : 11906;
  const mg = mar.length ? mar[mar.length - 1] : { left: 1440, right: 1440 };
  return Math.max(720, w - mg.left - mg.right);
}

const BORDER1 = '<w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>';

/** Build a <w:tbl> from rows of cell text (strings; numbers are coerced).
 * opts: header (first row = repeating header, bold + grey shading + centred), rtl (bidiVisual, first column on the right),
 * style (table style id; explicit borders are always set so the grid shows even when the style is missing),
 * widths (fractions of the usable width, one per column, summing to ~1; default: equal), align (cell alignment for body cells),
 * headerFill (hex shading of the header row, default D9D9D9), usableWidth (twips; default 9026). */
export function tableXml(rows, { header = true, rtl = false, style = 'TableGrid', widths = null, align = null, headerFill = 'D9D9D9', usableWidth = 9026 } = {}) {
  if (!Array.isArray(rows) || !rows.length) throw new ToolError('rows must be a non-empty array of rows.');
  if (rows.length > 500) throw new ToolError('rows: at most 500 rows per table.');
  const norm = rows.map((r) => {
    if (!Array.isArray(r) || !r.length) throw new ToolError('each row must be a non-empty array of cell strings.');
    if (r.length > 20) throw new ToolError('rows: at most 20 columns per table.');
    return r.map((c) => (c === null || c === undefined ? '' : String(c)));
  });
  const cols = Math.max(...norm.map((r) => r.length));
  for (const r of norm) while (r.length < cols) r.push('');
  let fracs = null;
  if (widths) {
    if (!Array.isArray(widths) || widths.length !== cols) throw new ToolError(`widths must have one fraction per column (${cols}).`);
    const sum = widths.reduce((a, b) => a + (+b || 0), 0);
    if (!(sum > 0.99 && sum < 1.01) || widths.some((w) => !(+w > 0))) throw new ToolError('widths must be positive fractions summing to 1.');
    fracs = widths.map(Number);
  } else fracs = Array(cols).fill(1 / cols);
  const colW = fracs.map((f) => Math.round(usableWidth * f));
  colW[cols - 1] += usableWidth - colW.reduce((a, b) => a + b, 0);
  const bodyAlign = align ?? (rtl ? 'center' : null);
  const cellPara = (text, isHead) => {
    let p = paraXml(text, { rtl });
    if (isHead) {
      p = setParaProp(p, 'jc', '<w:jc w:val="center"/>');
      p = setRunProp(p, 'b', '<w:b/>');
      p = setRunProp(p, 'bCs', '<w:bCs/>');
    } else if (bodyAlign) p = setParaProp(p, 'jc', `<w:jc w:val="${jcVal(bodyAlign)}"/>`);
    return p;
  };
  const cell = (text, w, isHead) => {
    const shd = isHead ? `<w:shd w:val="clear" w:color="auto" w:fill="${headerFill}"/>` : '';
    const paras = String(text).split('\n').map((t) => cellPara(t, isHead)).join('');
    return `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${shd}<w:vAlign w:val="center"/></w:tcPr>${paras}</w:tc>`;
  };
  const trs = norm.map((r, i) => {
    const isHead = header && i === 0;
    const trPr = isHead ? '<w:trPr><w:tblHeader w:val="true"/></w:trPr>' : '';
    return `<w:tr>${trPr}${r.map((c, j) => cell(c, colW[j], isHead)).join('')}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblStyle w:val="${esc(style)}"/>${rtl ? '<w:bidiVisual/>' : ''}<w:tblW w:w="${usableWidth}" w:type="dxa"/><w:tblBorders>${BORDER1}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="${header ? '1' : '0'}" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${colW.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${trs}</w:tbl>`;
}
