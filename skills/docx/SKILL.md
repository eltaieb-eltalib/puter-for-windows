---
name: docx
description: Create, read, edit and export Word (.docx) documents — reports, tables, covers, tables of contents — with the built-in docx_* tools and LibreOffice verification.
triggers: docx, word document, word doc, .docx, report, memo, letter, table of contents, toc, cover page, thesis, بحث, مستند, وورد, فهرس, غلاف, جدول, تنسيق
---

# DOCX — Word documents

A `.docx` is a ZIP of XML files. You NEVER edit that XML by hand in this agent:
use the built-in `docx_*` tools, which do the XML work for you (see `tools/docx.js`,
`tools/docx-macro.js`, `documents/ooxml.js`). If a tool does not exist, say so —
do not invent one, and do not claim a capability the tools do not have.

## القاعدة الذهبية — Node.js فقط، لا بايثون أبداً

كل أعمال DOCX (إنشاء، تنسيق، فحص، تحقق، تحويل) تتم بأدوات `docx_*` المدمجة
(Node.js) فقط. **لا تكتب سكربتات بايثون (`python-docx`) ولا أي سكربتات مؤقتة**
لفحص ملف أو تنسيقه أو التحقق منه — الفحص يتم بـ `docx_inspect`، والتحقق
مدمج في `docx_format_document` (يقرأ المخرجات ويتحقق منها بنفسه). سكربت
فحص مثل `check_*.py` ليس مخرَجاً ولا يُرسل للمستخدم أبداً. و**PDF يُصدَّر
فقط عند طلب صريح من المستخدم** (انظر الجدول أدناه) — ملف Word وحده هو
المُسلَّم في المهمة العادية.

## What actually exists here (verified in this repo)

| Tool | What it does |
| --- | --- |
| `docx_format_document` | **USE THIS FIRST for any "format this document" request.** ONE CALL: brief in-process inspection → heading styles (explicit `headings`, or `auto_headings:true` to detect them — chapter titles, numbered sections like "4.1.", short lines before longer text; table/figure captions are never headings) → body justified + RTL for Arabic (preset `arabic` = Simplified Arabic 16pt) → EVERY existing table's first row becomes a grey (D9D9D9) repeating header with bold centred text → PDF export → one in-process verification pass (output .docx re-read + PDF text checked for the headings and table content). One call, one verification pass, no temporary scripts, one set of approvals. **PDF only when asked:** a bare "format this document" request (no PDF mentioned) uses `pdf:false` — no export, no PDF verification, verification is .docx-only; export a PDF only when the user explicitly asks for one (or for Word + PDF together). The tool default stays `pdf:true`, so pass `pdf:false` explicitly. |
| `docx_build_analysis_chapter` | **USE THIS FIRST for any "build/write the statistical analysis chapter (introduction + tables + comments)" request from a source .docx.** TWO CALLS TOTAL, never scripts: (1) `mode:"summarize"` — reads the source in-process, classifies every table (demographic frequencies, Likert axes, crosstabs, chi-square), verifies every number by code (frequency sums = sample size, percentages sum to 100%, chi-square df, Likert axis mean and relative weight), drops exact duplicate tables and reports them, returns a compact verified summary. (2) Write the introduction and one short scientific comment per table FROM THOSE NUMBERS (no referring to previous studies, no "supports/does not support"), then call with `mode:"build"`, `intro` and `comments {"1": "..."}` — it builds the full chapter as a new RTL Arabic .docx (numbered tables from (1), grey repeating headers, justified text, real Heading styles, no LaTeX) and self-verifies it (sequential numbering 1..N, every frequency table sums to the sample size, no duplicate table) before reporting success. Tables without a supplied comment get an accurate template comment computed from the numbers. Linked questions ("إذا كانت إجابتك…") stay in separate tables; their percentages are recomputed only when illogical (frequencies never touched). Multi-response questions are never adjusted. Sample size, variable names and topic are read from the source — it works on any analysis with the same chapter spec. |
| `docx_inspect` | Read structure first: paragraphs (index, style, alignment, RTL), headings, tables, TOC field, pictures. Call this before editing with the individual tools. You do NOT need it before `docx_format_document` — the composite inspects in-process. |
| `docx_create` | Create a new .docx from paragraphs (`{text, style, align, rtl, pageBreakBefore}`); `rtl:true` for Arabic documents. |
| `docx_format` | Format into a NEW file: real Styles, preset `arabic` (Simplified Arabic 16pt, body justified, headings RTL/start-aligned, RTL paragraphs), `headings: [{index, style}]` to assign Heading1–3. Use only when you need a formatting step WITHOUT the PDF/verification (for example as one step of a larger job). It does NOT touch existing tables — `docx_format_document` does. |
| `docx_cover` | Cover picture (local PNG/JPEG/GIF, centred, aspect kept, alt text) + optional centred cover lines + page break. A picture that came from the internet always asks the user first. |
| `docx_toc` | Insert a TOC field (`TOC \o "1-3" \h \z \u`) from Heading1–3 styles. Page numbers are NOT filled by this tool. |
| `docx_table` | Insert a NEW table: `rows` (array of rows), `header:true` (default) = repeating header, bold, grey shading (D9D9D9), centred; `rtl:true` for Arabic tables; `widths` = fractions summing to 1; `after_index` to place it. For tables that ALREADY exist in the document, do NOT rebuild them — `docx_format_document` restyles their headers in place. |
| `docx_export` | Export to PDF with LibreOffice (headless). `update_toc:true` refreshes TOC page numbers — needs Python with the LibreOffice `uno` module; if it is missing, say so and leave the TOC field for Word (F9 / Update Field). On Windows with Word, `engine:"word"` uses COM (untested here). `engine:"wordcraft"` uses the WordCraft CLI when installed — Word-faithful pagination (100 pages where Word gives 100, LibreOffice 99 here) and ~6x faster than LibreOffice on a 100-page thesis on this host; it needs the thesis fonts installed (Simplified Arabic, Carlito, Times, Arial) or pagination goes wrong (with the fonts missing entirely it gave 109 pages instead of 100). |
| `docx_make_report` | ONE-CALL job for weak models: format → (cover) → (TOC) → (PDF) in one call, same approvals underneath. Use it when the job ALSO needs a cover picture and/or a TOC. For plain formatting (no cover, no TOC), prefer `docx_format_document` — it also restyles existing tables and verifies the PDF, which `docx_make_report` does not. |
| `logo_search` / `logo_download` | Find a university logo from the official site or Wikimedia Commons first; download saves a provenance record and OCR-checks any text in the picture. |

## Workflow

1. **A formatting request = ONE call to `docx_format_document` first.** "Format this document" (headings, tables, justified, RTL, PDF) is a single tool call — do NOT chain `docx_inspect` → `docx_format` → scripts → `docx_export` → `pdftotext` by hand. The composite inspects briefly in-process, detects the headings, restyles the existing tables, exports the PDF and verifies it, and reports each step. **Never write a temporary script to format a document** — there is no formatting step left that needs one: existing table headers are restyled by the composite itself. If the composite fails, read its error (it says which step and what it checked) and fix that cause — do not fall back to hand-written scripts. **PDF only when asked:** a bare "format this document" (no PDF mentioned) calls it with `pdf:false` — the job is then .docx-only, with no LibreOffice export at all (tens of milliseconds of tool time on a 17-page document); add the PDF only when the user explicitly asks for one.
2. **Inspect first — structure only, then only the parts you will edit — when you use the individual tools.** `docx_inspect` with `brief:true` first: headings + tables, a few hundred tokens even for a 100-page document. Then page `docx_inspect` with `start`/`limit` over ONLY the ranges you will change. **Never dump a whole document**: do not write a script that prints every paragraph/table, and do not print a file's full text to read it — the whole dump stays in the conversation and is re-sent (and re-billed) on every later step. A 10,000-char Arabic dump costs ~6,700 tokens per step. Read in parts; the full text of any large tool result is also saved on disk (`.puter-agent/tool-outputs/`) and can be re-read in parts with `read_file`.
2b. **An analysis chapter = TWO calls to `docx_build_analysis_chapter`, never scripts.** A request to build the statistical analysis chapter (introduction + tables + comments) from a source file is `mode:"summarize"` first, then — after writing the introduction and one short comment per table from the verified numbers in the summary — `mode:"build"` with `intro` and `comments`. **Never write a temporary script to extract tables, check percentages, or build the chapter** — the tool does the extraction, the numeric verification, the duplicate detection, the numbering and the self-verification in-process, in milliseconds. The old script-per-step flow took 33 steps and 15:26 minutes on a live Savant run for the same job (the scripts themselves ran in ~3 s; the rest was model latency). If the summary reports anomalies (a duplicate table, a percentage that does not add up, a relative weight that does not match its mean), say so in the final summary — do not silently "fix" source numbers, except the tool's own linked-question rule (percentages only, reported in the result).
2. **One combined environment check.** If you must verify tools (`soffice`, `pdftotext`), do it in ONE `run_command` call that checks all of them at once — not one call per tool. Never check for, install, or use `python-docx`: there is no DOCX job here that needs Python.
3. **Never edit in place.** Every editing tool writes a NEW file (`output`). The original stays untouched until the user asks to overwrite it (which asks them first). For big formatting jobs work on a copy such as `Name - formatted.docx` unless the user explicitly said to edit in place. Work only inside the workspace unless the user explicitly asked for a file outside the workspace.
4. **Styles, not hand formatting.** Use Heading1/2/3, Normal, Title. A TOC only works from real heading styles.
5. **Arabic / RTL documents** (the user's standing rules — apply unless told otherwise):
   - Body text justified, headings RTL and start-aligned (right in Arabic).
   - Use preset `arabic` in `docx_format` (Simplified Arabic 16, body justified).
   - An Arabic paragraph needs `bidi` on the paragraph and `rtl` on the runs plus a `cs` (complex script) font and size — the tools set this; check it with `docx_inspect` (`rtl` flag, `jc=both` for justified body, `jc=left` = start = right side for a bidi paragraph).
   - Tables: `rtl:true` — first column on the right, header repeats, grey shading.
   - Deliver what was asked: a bare format request gets the .docx only (`pdf:false`); add the PDF only when the user asks for a PDF (or for Word + PDF together). Use the exact filename the user gave.
6. **Tables.** Header row repeats on every page and is shaded grey — `docx_table` does this for new tables, and `docx_format_document` restyles the headers of tables that already exist. Do not build a table as spaced text, and do not rebuild an existing table by hand to fix its header.
7. **Cover + TOC order:** create → format (assign headings) → cover → TOC → export. TOC page numbers come from `docx_export` with `update_toc:true`, or from Word itself. Page numbers from LibreOffice can differ slightly from Word — say so.

## Talk while you work — and never call a document a ZIP

- The user watches the chat: first say in one short line what you will do, then one short line per major step (inspecting, formatting, exporting, verifying), and always finish with a summary (what changed, the files, how you verified). Never end silently.
- A `.docx` (like `.xlsx`/`.pptx`) is a Word document, never "a ZIP" to the user — a ZIP container is only its internal format. If an inspection shows a valid ZIP container with Office parts, it IS a Word document: open it with `docx_inspect` and continue.
- If reading a file by its name fails (for example the name arrived garbled/non-ASCII), do not stop and do not report "ZIP": copy the file to a clean name with `run_command` (`cp` on Unix, `copy` on Windows) and continue with the copy.

## Verification (mandatory — never say "done" without it)

`docx_format_document` verifies itself in one pass (output .docx re-read + PDF text checked for the headings and table content) and fails loudly when the check does not pass — report its `verification` block, do not re-verify by hand. **Never re-verify with a Python script (`python-docx`) or any temporary check script** — the tools already verified it. With `pdf:false` the verification is .docx-only (headings, repeating headers) — there is no PDF to check, so do not export one just to verify. When you used the individual tools instead, verify after writing a `.docx`:

1. `docx_inspect` the output — headings count, TOC present, tables listed as `NxM`.
2. `docx_export` to PDF, then read the PDF back (`pdftotext -layout` or render a page to an image and look): direction, alignment, logo, TOC entries with dotted leaders and page numbers, no stretched-out justified lines, no split tables.
3. If anything is wrong, fix the cause and re-export. Do not claim success from a tool returning `ok` alone.

## What this skill does NOT do (left out from Anthropic's official docx skill, deliberately)

Anthropic's official docx skill (anthropics/skills, `document-skills/docx`) assumes a
different stack, so only its *ideas* were taken, not its commands:

- **Taken:** treat .docx as a ZIP of XML; create new files with a library, edit existing ones by changing the XML, verify by rendering to PDF and looking at the pages; tracked-change and comment handling as concepts.
- **Left out — `docx` npm library for creation:** this repo has no `docx` npm dependency and its `documents/ooxml.js` + `docx_*` tools already create/edit documents. Do not `npm install docx`.
- **Left out — `pandoc` for reading:** pandoc is NOT installed in this environment. Read with `docx_inspect` instead.
- **Left out — Python helper scripts (`merge_runs.py`, `accept_changes.py`, `comment.py`, `validate.py`, `scripts/office/soffice.py`):** none of these exist here. Editing is done by the `docx_*` tools, which preserve formatting; there is no tracked-changes or comment tool — if the user asks for tracked changes or comments, say that plainly instead of faking it.
- **Left out — `zip -d` folder-entry cleanup:** the repo's `saveDocx` writes a clean ZIP already.
- **Left out — US Letter default:** this repo's documents default to A4 (the user's theses are A4). Set page size explicitly only if the user asks for Letter.
- **Left out — `update_toc` as always-available:** it needs Python + LibreOffice `uno`, which is NOT installed here (verified: `python3 -c "import uno"` fails). Plain LibreOffice PDF export works; TOC refresh does not. Say so when it matters.
