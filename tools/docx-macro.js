import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { resolvePath } from './helpers.js';
import { loadDocx, splitBody, paraText, paraStyle, hasArabic } from '../documents/ooxml.js';

// One high-level tool for the most common document job, built ONLY from the existing docx_* tools
// (same approvals, same path rules). Meant for weak models that cannot plan 4-5 dependent calls:
// format -> (cover) -> (table of contents) -> (PDF/Word export) in one call, with sensible defaults.

const looksLikeHeading = (text) => {
  const t = text.trim();
  return t.length > 0 && t.length <= 70 && !/[.:،,;؛!?؟]$/.test(t) && t.split(/\s+/).length <= 9;
};

/** Paragraph indexes that look like headings (short, no end punctuation, followed by longer text). */
export async function guessHeadings(abs) {
  const doc = await loadDocx(abs);
  const { blocks } = splitBody(doc.xml);
  const out = [];
  blocks.forEach((b, index) => {
    if (b.kind !== 'p') return;
    if (paraStyle(b.xml) && !/^normal$/i.test(paraStyle(b.xml))) return;
    const text = paraText(b.xml);
    const next = blocks.slice(index + 1).find((x) => x.kind === 'p' && paraText(x.xml).trim());
    if (looksLikeHeading(text) && next && paraText(next.xml).trim().length > text.trim().length * 1.5) out.push({ index, style: 'Heading1', text: text.slice(0, 50) });
  });
  return out.slice(0, 40);
}

export const makeReportTool = {
  name: 'docx_make_report',
  description:
    'ONE-CALL document job: format a .docx (Arabic/RTL when the text is Arabic), optionally add a cover picture, a table of contents, and export to PDF/Word. ' +
    'Give path (input) and output (final .docx). Optional: cover {image, alt, lines[]}, toc (true), pdf (true = also write a PDF next to output), auto_headings (true = detect headings), headings [{index,style}]. ' +
    'Uses docx_format, docx_cover, docx_toc, docx_export underneath, so the same approvals apply. Reports each step.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      output: { type: 'string' },
      preset: { type: 'string', enum: ['arabic'], description: 'Default: arabic when the document has Arabic text.' },
      auto_headings: { type: 'boolean' },
      headings: { type: 'array' },
      cover: { type: 'object', description: '{image, alt, lines?}. image must be a local file the user approved.' },
      toc: { type: 'boolean' },
      pdf: { type: 'boolean' },
    },
    required: ['path', 'output'],
  },
  async execute(a, ctx) {
    if (!ctx.registry) throw new ToolError('docx_make_report needs the tool registry.');
    const abs = await resolvePath(ctx, a.path, 'read');
    const outAbs = await resolvePath(ctx, a.output, 'write a document at');
    if (!/\.docx$/i.test(outAbs)) throw new ToolError('output must end with .docx');
    const cover = a.cover && typeof a.cover === 'object' ? a.cover : null;
    if (cover && (!cover.image || !cover.alt)) throw new ToolError('cover needs image (local file) and alt (description of the picture).');

    const doc = await loadDocx(abs);
    const arabic = hasArabic(splitBody(doc.xml).blocks.filter((b) => b.kind === 'p').map((b) => paraText(b.xml)).join(' '));
    const preset = a.preset ?? (arabic ? 'arabic' : undefined);
    let headings = Array.isArray(a.headings) ? a.headings : [];
    let guessed = null;
    if (!headings.length && a.auto_headings) {
      guessed = await guessHeadings(abs);
      headings = guessed.map(({ index, style }) => ({ index, style }));
    }

    const steps = [{ tool: 'docx_format', args: { preset, headings: headings.length ? headings : undefined } }];
    if (cover) steps.push({ tool: 'docx_cover', args: { image: cover.image, alt: cover.alt, lines: cover.lines, rtl: arabic || undefined } });
    if (a.toc) steps.push({ tool: 'docx_toc', args: { rtl: arabic || undefined } });

    const dir = path.dirname(outAbs);
    const tmp = [];
    const log = [];
    let current = abs;
    try {
      for (let i = 0; i < steps.length; i++) {
        const last = i === steps.length - 1;
        const target = last ? outAbs : path.join(dir, `.puter-step-${process.pid}-${i}.docx`);
        if (!last) tmp.push(target);
        const args = Object.fromEntries(Object.entries({ ...steps[i].args, path: current, output: target }).filter(([, v]) => v !== undefined));
        const r = await ctx.registry.execute(steps[i].tool, args, ctx);
        if (!r.ok) throw new ToolError(`Step ${i + 1} (${steps[i].tool}) failed: ${r.error}. Completed before it: ${log.join('; ') || 'nothing'}. The input was not changed.`);
        log.push(`${steps[i].tool}: ${r.result.summary ?? 'ok'}`);
        current = target;
      }
      let pdf;
      if (a.pdf) {
        const pdfOut = outAbs.replace(/\.docx$/i, '.pdf');
        const r = await ctx.registry.execute('docx_export', { path: outAbs, pdf_out: pdfOut, update_toc: !!a.toc }, ctx);
        if (!r.ok) throw new ToolError(`The document was written (${a.output}) but the PDF export failed: ${r.error}`);
        pdf = path.basename(pdfOut);
        log.push(`docx_export: ${r.result.summary ?? 'ok'}`);
      }
      return {
        output: path.basename(outAbs),
        pdf,
        steps: log,
        ...(guessed ? { headings_guessed: guessed.map((g) => `[${g.index}] ${g.text}`) } : {}),
        summary: `report ready: ${path.basename(outAbs)}${pdf ? ` + ${pdf}` : ''} (${log.length} steps)`,
      };
    } finally {
      for (const t of tmp) await fs.rm(t, { force: true });
    }
  },
};
export const docxMacroTools = [makeReportTool];
