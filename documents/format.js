import { ToolError } from '../utils/errors.js';
import {
  getText, setText, splitBody, joinBody, paraText, paraStyle, setParaProp, setRunProp, setProp, PPR_ORDER, hasArabic, esc,
} from './ooxml.js';

// Building blocks for format_docx. Pure functions over the parsed package: no I/O, no model calls.
// Every function is deterministic, so the same input and template give the same file.

const NS_R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

// ---------------- text helpers ----------------
const AR_DIAC = /[\u064B-\u065F\u0670\u0640]/g;
export const normAr = (s) => s.replace(AR_DIAC, '').replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').trim();
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
export const toLatinDigits = (s) => s.replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
const toArabicDigits = (s) => s.replace(/[0-9]/g, (d) => AR_DIGITS[+d]);

// ---------------- heading detection ----------------
const ORD = 'اولا|ثانيا|ثالثا|رابعا|خامسا|سادسا|سابعا|ثامنا|تاسعا|عاشرا';
const B = '(?![\\u0600-\\u06FFA-Za-z0-9])'; // JS \\b does not see Arabic letters
const RE_CHAPTER = new RegExp(`^(الفصل|الباب|chapter|part)${B}`, 'i');
const RE_LEVEL1_WORD = /^(المقدمه|الخاتمه|المراجع|المصادر والمراجع|الملخص|المستخلص|الخلاصه|الملاحق|abstract|introduction|conclusion|references|appendix)\s*$/i;
const RE_SECTION = new RegExp(`^(المبحث|المحور|section)${B}`, 'i');
const RE_SUB = new RegExp(`^(المطلب|الفرع)${B}`);
const RE_ORD = new RegExp(`^(${ORD})\\s*[:\\-–.،]?`);
const RE_DOTTED = /^(\d+(?:\.\d+){0,3})[.\-)]?\s+\S/;

const endsLikeSentence = (t) => /[.:؛;!?؟،,]$/.test(t.trim()) && !/^\d+(\.\d+)*[.)]?$/.test(t.trim());

/** Does a text start with a number or an ordinal word (so heading numbering would double it)? */
export const startsNumbered = (text) => {
  const t = normAr(toLatinDigits(text));
  return RE_DOTTED.test(t) || RE_ORD.test(t) || RE_CHAPTER.test(t) || RE_SECTION.test(t) || RE_SUB.test(t);
};

/** Level 1-3 for a paragraph that reads like a heading, else 0. Looks at text only. */
export function headingLevelOf(text) {
  const raw = text.trim();
  if (!raw || raw.length > 90) return 0;
  let t = normAr(toLatinDigits(raw));
  t = t.replace(new RegExp(`^\\d+[.)]?\\s+(?=(الفصل|الباب|المبحث|المحور|المطلب|الفرع)${B})`), ''); // list number typed in front of a keyword heading
  if (RE_CHAPTER.test(t) || RE_LEVEL1_WORD.test(t)) return raw.length <= 90 ? 1 : 0;
  if (RE_SECTION.test(t)) return 2;
  if (RE_SUB.test(t)) return 3;
  if (RE_ORD.test(t) && t.split(/\s+/).length <= 14 && !/[.؟?]$/.test(t)) return 2;
  const d = RE_DOTTED.exec(t);
  if (d && t.split(/\s+/).length <= 14 && !endsLikeSentence(t)) return Math.min(3, d[1].split('.').length);
  return 0;
}

const wholeBold = (xml) => {
  const runs = [...xml.matchAll(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g)].filter((m) => /<w:t[\s>]/.test(m[0]));
  return runs.length > 0 && runs.every((m) => /<w:b\/>|<w:b w:val="(1|true)"\/>/.test(m[0]));
};

/** Candidate headings among unstyled paragraphs: [{index, level, text, reason}]. */
export function detectHeadings(blocks) {
  const out = [];
  blocks.forEach((b, index) => {
    if (b.kind !== 'p') return;
    const st = paraStyle(b.xml);
    if (st && /^(heading|title|toc|caption|header|footer|subtitle)/i.test(st.replace(/\s/g, ''))) return;
    if (/<w:drawing|<w:fldChar|<w:fldSimple/.test(b.xml)) return;
    const text = paraText(b.xml).trim();
    if (!text) return;
    const lvl = headingLevelOf(text);
    if (lvl) out.push({ index, level: lvl, text, reason: 'pattern' });
  });
  if (out.length) return out;
  // Fallback: short, bold, no end punctuation, followed by longer text.
  blocks.forEach((b, index) => {
    if (b.kind !== 'p' || /^(heading|title|toc|caption)/i.test((paraStyle(b.xml) ?? '').replace(/\s/g, ''))) return;
    const text = paraText(b.xml).trim();
    if (!text || text.length > 70 || endsLikeSentence(text) || text.split(/\s+/).length > 9 || !wholeBold(b.xml)) return;
    const next = blocks.slice(index + 1).find((x) => x.kind === 'p' && paraText(x.xml).trim());
    if (next && paraText(next.xml).trim().length > text.length * 1.5) out.push({ index, level: 2, text, reason: 'bold-line' });
  });
  return out;
}

// ---------------- captions ----------------
const RE_CAP = /^((?:جدول|الجدول|table|شكل|الشكل|figure|fig\.?)\s*\(?)([0-9٠-٩]+)(\)?)/i;
const isTableCaption = (text) => new RegExp(`^(جدول|الجدول|table)${B}`, 'i').test(text.trim());

/** Renumber the leading number of a caption paragraph to n, only if the digits sit in a single run. Returns new xml or null. */
function renumberCaption(xml, n) {
  let done = false;
  const out = xml.replace(/(<w:t(?:\s[^>]*)?>)([^<]*)(<\/w:t>)/g, (all, o, txt, c) => {
    if (done) return all;
    const m = RE_CAP.exec(txt.trimStart());
    if (!m) return all;
    done = true;
    const arabicDigits = /[٠-٩]/.test(m[2]);
    const num = arabicDigits ? toArabicDigits(String(n)) : String(n);
    const lead = txt.length - txt.trimStart().length;
    return `${o}${txt.slice(0, lead)}${m[1]}${num}${m[3]}${txt.slice(lead + m[0].length)}${c}`;
  });
  return done ? out : null;
}

// ---------------- tables ----------------
const BORDER = '<w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>';
const TBLPR_ORDER = ['tblStyle', 'tblpPr', 'tblOverlap', 'bidiVisual', 'tblStyleRowBandSize', 'tblStyleColBandSize', 'tblW', 'jc', 'tblCellSpacing', 'tblInd', 'tblBorders', 'shd', 'tblLayout', 'tblCellMar', 'tblLook'];
const TRPR_ORDER = ['cnfStyle', 'divId', 'gridBefore', 'gridAfter', 'wBefore', 'wAfter', 'cantSplit', 'trHeight', 'tblHeader', 'tblCellSpacing', 'jc', 'hidden'];
const TCPR_ORDER = ['cnfStyle', 'tcW', 'gridSpan', 'hMerge', 'vMerge', 'tcBorders', 'shd', 'noWrap', 'tcMar', 'textDirection', 'tcFitText', 'vAlign', 'hideMark'];

function editContainer(xml, tag, name, child, order, insertAfterOpen) {
  const re = new RegExp(`<w:${tag}\\b[^>]*?(?:/>|>[\\s\\S]*?</w:${tag}>)`);
  const m = re.exec(xml);
  if (!m) return xml.replace(insertAfterOpen, (open) => `${open}${setProp('', tag, name, child, order).replace(/^$/, '') || `<w:${tag}>${child ?? ''}</w:${tag}>`}`);
  return xml.slice(0, m.index) + setProp(m[0], tag, name, child, order) + xml.slice(m.index + m[0].length);
}

/** Format one <w:tbl>: direction, borders, repeating header row, rows that do not split, header shading, cell paragraphs. */
/** Column widths (twips) that fit the text area: proportional to the longest cell text per column, with sane limits. */
export function fitColumns(xml, total) {
  const rows = xml.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) ?? [];
  const merged = /<w:gridSpan|<w:vMerge|<w:hMerge/.test(xml);
  const grid = [...xml.matchAll(/<w:gridCol\b[^>]*w:w="(\d+)"/g)].map((m) => +m[1]);
  if (!grid.length) return null;
  let weights;
  if (merged) weights = grid;
  else {
    const len = grid.map(() => 0);
    for (const r of rows) [...r.matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)].forEach((c, j) => {
      if (j >= len.length) return;
      const words = paraText(c[0]).trim().split(/\s+/);
      const longestWord = Math.max(0, ...words.map((w) => w.length));
      len[j] = Math.max(len[j], Math.min(60, paraText(c[0]).trim().length), longestWord * 1.1);
    });
    weights = len.map((l) => Math.max(7, l));
  }
  const sum = weights.reduce((a, b) => a + b, 0);
  const min = Math.min(900, Math.floor(total / grid.length));
  const w = weights.map((x) => Math.max(min, Math.round((x / sum) * total)));
  const diff = total - w.reduce((a, b) => a + b, 0);
  w[w.indexOf(Math.max(...w))] += diff;
  return w;
}

export function formatTable(xml, { rtl, table: t, font, hasHeader = true, usableWidth = 9026 }) {
  let x = xml;
  const cols = t.fitWidth === false ? null : fitColumns(x, usableWidth);
  if (cols) {
    x = x.replace(/<w:tblGrid>[\s\S]*?<\/w:tblGrid>/, `<w:tblGrid>${cols.map((c) => `<w:gridCol w:w="${c}"/>`).join('')}</w:tblGrid>`);
    x = x.replace(/<w:tblW\b[^>]*\/>/, `<w:tblW w:w="${usableWidth}" w:type="dxa"/>`);
    if (!/<w:tblW\b/.test(x)) x = x.replace(/<w:tblPr>/, `<w:tblPr><w:tblW w:w="${usableWidth}" w:type="dxa"/>`);
    x = x.replace(/<w:tblLayout\b[^>]*\/>/, '<w:tblLayout w:type="fixed"/>');
    let ri = 0;
    x = x.replace(/<w:tr\b[\s\S]*?<\/w:tr>/g, (row) => { let j = 0; return row.replace(/<w:tc\b[\s\S]*?<\/w:tc>/g, (tc) => { const span = +(/<w:gridSpan w:val="(\d+)"/.exec(tc)?.[1] ?? 1); const w = cols.slice(j, j + span).reduce((a, b) => a + b, 0); j += span; return tc.replace(/<w:tcW\b[^>]*\/>/, `<w:tcW w:w="${w}" w:type="dxa"/>`); }); });
    void ri;
  }
  // table properties
  if (!/<w:tblPr\b/.test(x)) x = x.replace(/<w:tbl\b[^>]*>/, (o) => `${o}<w:tblPr/>`);
  x = x.replace(/<w:tblPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:tblPr>)/, (m) => {
    let p = m;
    if (!/^<w:tblPr\b[^>]*>/.test(p) || /\/>$/.test(p)) p = '<w:tblPr></w:tblPr>';
    p = setProp(p, 'tblPr', 'bidiVisual', rtl ? '<w:bidiVisual/>' : null, TBLPR_ORDER) || '<w:tblPr></w:tblPr>';
    if (t.borders && !/<w:tblBorders/.test(p)) p = setProp(p, 'tblPr', 'tblBorders', `<w:tblBorders>${BORDER}</w:tblBorders>`, TBLPR_ORDER);
    if (!/<w:jc\b/.test(p)) p = setProp(p, 'tblPr', 'jc', '<w:jc w:val="center"/>', TBLPR_ORDER);
    return p;
  });
  // rows
  let rowNo = 0;
  x = x.replace(/<w:tr\b[^>]*?>[\s\S]*?<\/w:tr>/g, (row) => {
    const first = rowNo === 0;
    rowNo++;
    const head = first && hasHeader;
    if (!/<w:trPr\b/.test(row)) row = row.replace(/^<w:tr\b[^>]*?>/, (o) => `${o}<w:trPr></w:trPr>`);
    row = row.replace(/<w:trPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:trPr>)/, (m) => {
      let p = /\/>$/.test(m) ? '<w:trPr></w:trPr>' : m;
      if (t.cantSplit) p = setProp(p, 'trPr', 'cantSplit', '<w:cantSplit/>', TRPR_ORDER);
      if (t.repeatHeader && head) p = setProp(p, 'trPr', 'tblHeader', '<w:tblHeader/>', TRPR_ORDER);
      return p || '<w:trPr></w:trPr>';
    });
    // cells
    row = row.replace(/<w:tc\b[^>]*?>[\s\S]*?<\/w:tc>/g, (tc) => {
      if (head && t.headerFill) {
        if (!/<w:tcPr\b/.test(tc)) tc = tc.replace(/^<w:tc\b[^>]*?>/, (o) => `${o}<w:tcPr></w:tcPr>`);
        tc = tc.replace(/<w:tcPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:tcPr>)/, (m) => {
          const p = /\/>$/.test(m) ? '<w:tcPr></w:tcPr>' : m;
          return setProp(p, 'tcPr', 'shd', `<w:shd w:val="clear" w:color="auto" w:fill="${t.headerFill}"/>`, TCPR_ORDER);
        });
      }
      return tc.replace(/<w:p\b[^>]*?>[\s\S]*?<\/w:p>|<w:p\b[^>]*?\/>/g, (p) => {
        if (/\/>$/.test(p) && !/<\/w:p>/.test(p)) return p;
        let q = p;
        if (rtl !== undefined) { q = setParaProp(q, 'bidi', rtl ? '<w:bidi/>' : null); q = setRunProp(q, 'rtl', rtl ? '<w:rtl/>' : null); }
        if (t.cellAlign) q = setParaProp(q, 'jc', `<w:jc w:val="${t.cellAlign === 'center' ? 'center' : 'left'}"/>`);
        q = setParaProp(q, 'spacing', '<w:spacing w:before="20" w:after="20"/>');
        if (head && t.headerBold) { q = setRunProp(q, 'b', '<w:b/>'); q = setRunProp(q, 'bCs', '<w:bCs/>'); }
        if (t.size) { const hs = Math.round(t.size * 2); q = setRunProp(q, 'sz', `<w:sz w:val="${hs}"/>`); q = setRunProp(q, 'szCs', `<w:szCs w:val="${hs}"/>`); }
        if (font) q = setRunProp(q, 'rFonts', `<w:rFonts w:ascii="${esc(font)}" w:hAnsi="${esc(font)}" w:cs="${esc(font)}"/>`);
        return q;
      });
    });
    return row;
  });
  return x;
}

// ---------------- parts: content types, rels, numbering, footer ----------------
function addOverride(doc, partName, contentType) {
  let ct = getText(doc, '[Content_Types].xml');
  if (!ct.includes(`PartName="${partName}"`)) ct = ct.replace('</Types>', `<Override PartName="${partName}" ContentType="${contentType}"/></Types>`);
  setText(doc, '[Content_Types].xml', ct);
}
function addRel(doc, type, target) {
  let rels = getText(doc, 'word/_rels/document.xml.rels')
    ?? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  const ids = [...rels.matchAll(/Id="rId(\d+)"/g)].map((m) => +m[1]);
  const rid = `rId${Math.max(0, ...ids) + 1}`;
  rels = rels.replace('</Relationships>', `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/></Relationships>`);
  setText(doc, 'word/_rels/document.xml.rels', rels);
  return rid;
}
function ensureRNamespace(doc) {
  if (!/<w:document\b[^>]*xmlns:r=/.test(doc.xml)) doc.xml = doc.xml.replace(/<w:document\b/, `<w:document ${NS_R}`);
}

/** Multilevel list linked to Heading1-3. Returns the numId to put in heading paragraphs. */
export function addHeadingNumbering(doc, { rtl }) {
  const name = 'word/numbering.xml';
  let xml = getText(doc, name);
  const created = !xml;
  if (created) xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W}></w:numbering>`;
  const absIds = [...xml.matchAll(/w:abstractNumId="(\d+)"/g)].map((m) => +m[1]);
  const numIds = [...xml.matchAll(/<w:num\b[^>]*w:numId="(\d+)"/g)].map((m) => +m[1]);
  const absId = Math.max(-1, ...absIds) + 1;
  const numId = Math.max(0, ...numIds) + 1;
  const lvl = (i) => {
    const text = Array.from({ length: i + 1 }, (_, k) => `%${k + 1}`).join('.');
    return `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:pStyle w:val="Heading${i + 1}"/><w:lvlText w:val="${text}${i === 0 ? '.' : ''}"/><w:lvlJc w:val="${rtl ? 'right' : 'left'}"/><w:pPr><w:ind w:left="${360 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
  };
  const abs = `<w:abstractNum w:abstractNumId="${absId}"><w:multiLevelType w:val="multilevel"/>${[0, 1, 2].map(lvl).join('')}</w:abstractNum>`;
  const num = `<w:num w:numId="${numId}"><w:abstractNumId w:val="${absId}"/></w:num>`;
  const firstNum = xml.search(/<w:num\b/);
  xml = firstNum >= 0 ? xml.slice(0, firstNum) + abs + xml.slice(firstNum) : xml.replace('</w:numbering>', `${abs}</w:numbering>`);
  xml = xml.replace('</w:numbering>', `${num}</w:numbering>`);
  setText(doc, name, xml);
  if (created) {
    addOverride(doc, '/word/numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml');
    addRel(doc, 'numbering', 'numbering.xml');
  }
  return numId;
}
export const numPrXml = (ilvl, numId) => `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`;

/** Footer with a centred PAGE field in every section that has none. Returns the number of sections touched. */
export function addPageNumbers(doc, { rtl, font, size = 12 }) {
  const existing = [...doc.parts.keys()].filter((k) => /^word\/footer\d+\.xml$/.test(k)).length;
  const part = `word/footer${existing + 1}.xml`;
  const rpr = `<w:rPr>${font ? `<w:rFonts w:ascii="${esc(font)}" w:hAnsi="${esc(font)}" w:cs="${esc(font)}"/>` : ''}${rtl ? '<w:rtl/>' : ''}<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr>`;
  const fld = (k) => `<w:r>${rpr}<w:fldChar w:fldCharType="${k}"/></w:r>`;
  const ftr = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${W} ${NS_R}><w:p><w:pPr>${rtl ? '<w:bidi/>' : ''}<w:jc w:val="center"/></w:pPr>${fld('begin')}<w:r>${rpr}<w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>${fld('separate')}<w:r>${rpr}<w:t>1</w:t></w:r>${fld('end')}</w:p></w:ftr>`;
  let touched = 0, seen = 0;
  let rid = null;
  ensureRNamespace(doc);
  doc.xml = doc.xml.replace(/<w:sectPr\b[^>]*?>[\s\S]*?<\/w:sectPr>/g, (s) => {
    seen++;
    if (/<w:footerReference\b[^>]*w:type="default"/.test(s)) return s;
    if (!rid) {
      doc.parts.set(part, Buffer.from(ftr, 'utf8'));
      addOverride(doc, `/${part}`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml');
      rid = addRel(doc, 'footer', part.replace('word/', ''));
    }
    touched++;
    return s.replace(/^(<w:sectPr\b[^>]*?>)/, `$1<w:footerReference w:type="default" r:id="${rid}"/>`);
  });
  if (!touched && !seen) {
    // no sectPr at all: add a minimal one that carries the footer
    const b = splitBody(doc.xml);
    doc.parts.set(part, Buffer.from(ftr, 'utf8'));
    addOverride(doc, `/${part}`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml');
    rid = addRel(doc, 'footer', part.replace('word/', ''));
    b.blocks.push({ kind: 'sectPr', xml: `<w:sectPr><w:footerReference w:type="default" r:id="${rid}"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>` });
    doc.xml = joinBody(b);
    touched = 1;
  }
  return touched;
}

/** A4 page size and margins on the last (body-level) section. */
export function setPage(doc, page) {
  const cm = (v) => Math.round(v * 567);
  const m = page.marginCm;
  const sizes = { A4: [11906, 16838], Letter: [12240, 15840] };
  const [w, h] = sizes[page.size] ?? sizes.A4;
  const re = /(<w:sectPr\b[^>]*?>)([\s\S]*?)(<\/w:sectPr>)(?![\s\S]*<w:sectPr\b)/;
  if (!re.test(doc.xml)) return false;
  doc.xml = doc.xml.replace(re, (all, o, inner, c) => {
    inner = inner.replace(/<w:pgSz\b[^>]*\/>/, '').replace(/<w:pgMar\b[^>]*\/>/, '');
    const add = `<w:pgSz w:w="${w}" w:h="${h}"/><w:pgMar w:top="${cm(m.top)}" w:right="${cm(m.right)}" w:bottom="${cm(m.bottom)}" w:left="${cm(m.left)}" w:header="708" w:footer="708" w:gutter="0"/>`;
    // pgSz/pgMar come after headerReference/footerReference/footnotePr/endnotePr/type
    const refs = /^((?:<w:(?:headerReference|footerReference|footnotePr|endnotePr|type)\b[^>]*?(?:\/>|>[\s\S]*?<\/w:(?:footnotePr|endnotePr)>))*)/.exec(inner)[1];
    return `${o}${refs}${add}${inner.slice(refs.length)}${c}`;
  });
  return true;
}

export { isTableCaption, renumberCaption, hasArabic, paraText };
