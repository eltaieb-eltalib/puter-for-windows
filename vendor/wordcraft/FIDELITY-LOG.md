# WordCraft Word Fidelity Arabic: working log

Private fork-like copy of https://github.com/storytold/wordcraft (not a GitHub fork, not public). Start commit: 8d75a12b482092a9188022e9b956f9fad6f71404. License of upstream: MIT OR Apache-2.0.
Goal: make WordCraft's layout of Arabic research documents match Microsoft Word 2010 as closely as can be proven.
Rule: no Microsoft fonts in this repo. Test fonts (Simplified Arabic, Times New Roman, Arial, Calibri, Cambria, Tahoma) were copied from the user's Windows XP VM into a local font folder only.

## 2026-12-05 11:45 - Kept: border below a repeated header row counts in the table start room (Word 2010)

table_flow.rs: the "header rows don't stay alone at the foot of a page" test took the room after the
header rows' heights only; the 0.75 pt border below the last header row was left out, so a first body row
that missed by that border still passed (by 0.04 pt) and was then refused when placed, leaving titles and
header rows alone at the page foot. Word moves the whole table. Default on (env WC_HDR_EDGE=0 restores).
Per-page pixel diff vs Word (40 dpi): p70 11.84 -> 8.60, p71 15.37 -> 7.55, no other page moves; mean 8.2723
-> 8.1422. Lines 96.4% (1113/1155), footnote pages 24/25, 89 pp. Not fixed: p72/p73 (table 9) still differ;
its decision differs for another reason (next).

## 2026-12-05 10:55 - Kept: % and $ in right-to-left numbers take the paragraph level (muse r25, checked on Word 2010)

bidi.rs european_terminators_to_paragraph_level: an ET sign in a level-2 run with no Latin letter takes
the paragraph level (Word draws "0.0%" as "%0.0"). Per-page pixel diff vs Word (40 dpi): 10 pages closer
(p63 -0.031, p64 -0.044, p65 -0.033, p66 -0.068, p68 -0.042, p69 -0.048, p73 -0.011, p74 -0.081, p75 -0.089,
p76 -0.075), none further; mean -0.0059. Lines 96.4%, footnote pages 24/25, 89 pp unchanged (default
now on; env WC_ET_PARA=0 restores).
Rejected: muse r25 table bottom border half-width (WC_TBL_BOTTOM): p72 pixel diff +0.71 (worse), p73 -0.003.
Reverted. Muse r26 bidi base level not yet A/B'd.

## 2026-12-05 10:20 - Muse r25/r26 checked (read only), nothing kept

Muse is at 6ba8adef (r26). r26 (bidi base level follows the first strong character, p22) and r25
(percent sign bidi, p86-89; footnote Arabic in the theme face; table bottom border) read.
Tried the footnote-Arabic-in-Times-New-Roman rule (an env-gated arm in builder.rs for complex-script
characters the run's cs font lacks): output byte-identical in lines, footnote pages and pixel diff
(8.2723 both): it never fires on this docx (the footnote runs' cs font already draws Arabic). Reverted.
r26/r25 bidi and table-border changes are for Word 2013 theme/regions not seen on this reference;
each still needs its own A/B (not yet done: r26 base level, r25 percent/table border).

## 2026-12-06 09:20 - Kept: a lone '.' run without w:rtl before a note mark reads left to right (default on, WC_DOT_LTR=0 restores)

Checked the note marks of the research docx against Word 2010 (p41, p44 and others): Word draws
"word, mark, full stop" and WordCraft drew "word, full stop, mark". With the rule on, the order matches
Word on the pages checked. Numbers unchanged: 89 pp, footnote pages 24/25 (p44 still off by the
footnote score), lines 96.9% (1119/1155), mean ink diff 7.5151 -> 7.5148 (4 pages closer, none further).
So this is a visual order fix, not a number change. Open: Word leaves about 4 pt between the mark and
the full stop, WordCraft about 1 pt.

## 2026-12-05 10:08 - Experiment, off by default: a lone '.' run without w:rtl before a note mark reads left to right (WC_DOT_LTR=1)

On p44 (and others) the docx has the full stop as its own run without w:rtl, then the note-mark run.
Word draws "word, mark, full stop"; WordCraft draws "word, full stop, mark". With WC_DOT_LTR=1 the
order matches Word on p44. Numbers: footnote pages 24/25 and lines 96.4% unchanged, 89 pp. Pixel diff
vs Word over all 89 pages (40 dpi, mean abs): 8.2723 -> 8.2719; 16 pages closer, 7 pages further.
Mixed, so not made default: the 7 further pages need a look (probably other effects on the same page).

## 2026-12-05 09:30 - Kept: keep-with-next own-fit ignores the last line's space after (Word 2010)

Root cause of the p26-p29 shift: heading block 134 (keep with next, 1 line) had y 638.99 + height
39.79 (incl. 13.27 space after) = 678.78, 0.09 pt over the 678.68 limit, so the "fits by itself"
test failed and the heading stayed alone on p26. Word moves it with the next paragraph. Same Word 2010
rule as the footnote one: the last line's space after is not kept clear of the margin. keep_together
own-fit now subtracts the paragraph's space after (env WC_OWN_NOSA=0 restores the old rule).
Result: footnote pages 22 -> 24 of 25 matching (p26 and p29 fixed; only p44 left), lines 96.4%
(1113/1155, unchanged), 89 pp.

## 2026-12-05 08:55 - Correction on p28 and WC_NOTE_NOBREAK re-test

Correction: I had the sides of the p28 image reversed. In Word the last line is "... عنها¹." (mark kept with
the word, the line breaks one word earlier); WordCraft fits "عنها." and wraps the mark alone, so WordCraft
fits one extra line on p28. Not a break-rule issue (Word does wrap lone marks elsewhere, p26). The
earlier WC_NOTE_BREAK entry above is therefore moot. Re-test WC_NOTE_NOBREAK=1 on current build: lines
96.5% (1114/1155, +1), footnote pages 22/25 same, 89 pp. Still off by default: it hides a width
difference (WordCraft's line is slightly too short for the mark), not Word's rule. Root cause to find:
Word's content on that line is wider than WordCraft's by about one mark width.

## 2026-12-05 08:42 - Rejected: break allowed between text and note ref (WC_NOTE_BREAK=1)

Hypothesis: UAX 14 forbids a break between '.' and the ref's digit, so WordCraft backs up one word
on p28 while Word wraps the lone mark. Result: identical (22/25, 96.4%, 89 pp), p28 unchanged.
So the p28 early wrap is not caused by that break rule. Default unchanged (env-gated only).

## 2026-12-05 08:21 - Rejected: line-fit tolerance (WC_TOL)

Hypothesis: Word accepts a tiny overrun, so p28's last word fits. Env WC_TOL (default 0.01 pt):
TOL 0.01 = 96.4% lines (1113/1155); 0.1 = 95.5%; 0.25 = 94.5%; 0.5 = 92.4%; 1.0 = 88.4%.
Footnote pages stay 22/25 in all. Every larger tolerance loses lines; default kept. The p28
wrap difference is not a fit-tolerance issue. Debug hooks WC_DEBUG_WRAP and WC_TOL stay (env-gated).

## 2026-12-05 07:55 - p29 root cause traced to p28 (not fixed)

p29 differs because p28 differs. At the end of the paragraph on p28, Word fits "... عنها." on a full
line and the footnote ref alone wraps to a new line; WordCraft breaks one word earlier ("عنها¹." alone
on the last line). So Word fits one more word on that line than WordCraft: a line-break width
difference of a few points (Word accepts a tiny overrun, or the ref/period run widths differ).
This is a per-line width question; global overrun values were already tested (no gain). Next:
measure how much the line overflows in WordCraft's own metrics (WC_DEBUG hook in justify) and test
whether trailing-punctuation width is the cause.

## 2026-12-05 07:10 - Kept: footnotes split across pages without widow/orphan control (Word 2010)

Word splits a 2-line footnote 1+1 across pages (p29). notes.rs kept_cuts no longer applies
widow control to notes (old rule behind env WC_NOTE_WIDOW). Footnote pages 18 -> 22 matching
(mismatch left: 26, 29, 44). Line match 96.4% (1113/1155), unchanged. 89 pp.

## 2026-12-05 07:05 - p29 diagnosed (not fixed): Word splits a footnote across pages to keep one more body line

Image: top Word p29 bottom, below WordCraft. Word keeps 4 body lines before the separator
(ending "الموضوعة¹.") and puts only the FIRST line of footnote 1 on p29 (rest, "197.", continues on
p30). WordCraft keeps 3 body lines and the whole 2-line note: the line "وزيادة معدلات..." goes
elsewhere. Debug (WC_DEBUG_FIT): block 143, last line (18 of 19) with the note ref: bottom 708.56
vs limit 678.68, over=true, split=false, i.e. notes_split() refuses to split the note. notes_split
needs body_floor/bottom + sep + earlier notes + first_piece + notice_h <= orig_bottom; here the
first piece is probably a whole 2-line note kept together by widow/orphan control of the note
(kept_cuts), while Word's footnote text allows a 1-line split. Next test: ignore note widow
control in first_piece (allow a one-line first piece) and A/B 28 footnote pages.

## 2026-12-05 06:55 - Word 2013 shrink/overrun values re-tested on the Word 2010 reference

Binary at main 5e9a94e6, 89 pp for every setting. Lines matched / footnote pages (of 28):
shrink 0, overrun 0, 0.002, 0.005, 0.01, 0.02, 0.344, 0.355: 96.4% / 18 (all identical).
shrink 0.02: overrun 0 96.4%/18; overrun 0.344 86.0%/19.  shrink 0.05: 96.4%/18; 76.2%/19.
shrink 0.10: 96.4%/18; 66.0%/17.  shrink 0.25 (old default): 96.4%/18; 52.5% (0.344) or 52.0% (0.355)/14.
Reading: the space-shrink allowance only shows through the overrun term; with overrun 0 any shrink
gives the same 96.4%. Any shrink with a non-zero overrun (muse's 0.344 included) loses lines against
the Word 2010 PDF (-10 points at 0.02, -44 at 0.25); the one gain, footnote pages 18 -> 19 at
shrink 0.02-0.05, costs 10-20 points of line match, so it is not kept. Muse's 0.344 is fitted to
their own 100-page Word PDF of their docx; ours is an 89-page Word 2010 PDF of research.docx, so
the two references are different documents/exports. Defaults stay shrink 0.25 / overrun 0.355 only
because the env hooks are untouched; the measured Word 2010 setting is WC_SHRINK=0 WC_OVERRUN=0.

## 2026-12-05 06:40 - muse rounds 23 and 24 checked (read only), A/B on Word 2010 reference

- r23 (Allah ligature kept on under w14:ligatures=none; same-family Latin face): ligature part
  applied by hand (the patch did not apply cleanly; the same-family hunk has no counterpart in our
  builder). Result: PDF pixel-identical to before on all 89 pages (mean abs diff 823.40 both),
  18/28 footnote pages, 96.4% lines. No effect on this document in our engine. Not kept.
- r24 (cstheme glyph face + theme line gap): does not apply, it builds on muse code we do not
  have (4 of 4 and 4 of 8 hunks fail), and it targets Word 2013's theme-font line gap. Not ported.
Both are measured on Word 2013 in muse's repo; our reference is Word 2010.

## 2026-12-05 05:12 - RTL runs no longer borrow Latin w:b/w:i for complex script (muse r22 rule)

resolve.rs: bold_cs/italic_cs fall back to w:b/w:i only for non-RTL runs. Word decides Arabic bold
from w:bCs. A/B vs Word 2010 PDF (WC_SHRINK=0 WC_OVERRUN=0): footnote pages 18/28 and line match
96.4% unchanged, 89 pp; mean abs pixel diff (60 dpi) improves on p11-13 (9.57->9.50, 6.39->6.25,
8.53->8.44), no page worse, total 823.86 -> 823.40. Small, ink-only. cargo test not run yet (a
resolve.rs unit test may expect the old borrow): run tests alone next.

## 2026-12-05 04:40 - p26 own-fit mirror retried on the no-tail default: rejected

Mirroring fit_lines' text-fit in keep_together fixes p26 but footnote pages fall 18/28 -> 12/28
(shifts pages 30-31, 35-37, 39-46, 48-49, 52-53). Line match unchanged. Reverted. A keepNext fix
must be narrower than the general own-fit; p26's heading misses by 0.1 pt, so Word's rule there is
likely a different threshold, not the line-fit model. Next: p29, p44-53.

## 2026-12-05 04:25 - Word 2010 does not keep last-line space-after clear of footnotes: 17/28 -> 18/28

Change (flow.rs fit_lines): the paragraph's trailing space-after is no longer kept clear of the
footnote separator (old rule behind env WC_KEEPTAIL). Measured vs Word 2010 PDF, WC_SHRINK=0
WC_OVERRUN=0: footnote pages 17/28 -> 18/28 (p17 fixed, p18 fixed by consequence; remaining
mismatch 26,29,44,46,47,49,50,51,53, a strict subset of before), 89 pp, line match 96.4% unchanged.
p17 checked by eye: body and both notes match Word. Rejected same run: shrinking the footnote
reserve by the last note's space-after (17/28 -> 7/28). Cross-document validity unverified
(one document only). Next: p26 / p29 / p44-53.

## 2026-12-05 04:00 - p17 diagnosed to 0.4 pt; hypothesis: footnote reserve includes trailing space-after

Instrumentation (WC_DEBUG_FIT/SETTLE, env-gated) gives the exact failure on p17:
block 115 (the 2-line single-spaced list item ending with footnote ref 2):
line 0 fits (bottom 576.88 <= limit 658.79); line 1: bottom 603.40 + tail 8.00 (space-after kept
clear of the separator) = 611.40 > limit 611.00 - over by 0.4 pt, no split, orphan control then
moves both lines to p18. Word 2010 keeps the paragraph AND both footnotes (4 note lines) on p17.

Numbers: limit 611.00 = pb.bottom 658.79 - note2.h 47.79 (= 2x19.89 line + 8.00 space-after of the
FootnoteText style: 12 pt Simplified Arabic, hhea asc+desc = 1.6577em, lineGap 0, verified from the
font file). Word's own ink on p17 implies its reserve for the same 2-line note is ~8 pt smaller:
Word renders ~3 pt (not 8 pt) between the two notes and leaves ~4-7 pt below the last note line.

Hypothesis to A/B next: Word 2010's footnote reserve excludes the LAST note paragraph's trailing
space-after (it is dead space at the page bottom). This one change would also fix p26 by the same
mechanism (block 134's keepNext own-fit misses by 0.1 pt with the full reserve; with an 8 pt
smaller reserve the own-fit passes and keepNext then moves the heading, matching Word).

Implementation care: do NOT shrink PageBuilder::notes_h globally - flush_notes draws the note area
from orig_bottom - notes_h and Word's drawn note positions already match WC's current positions
(p26: 966 vs 967 px at 100 dpi). Discount the last note's tail only in the body-fit reserve
(notes_limit + the add_notes bottom reduction), and re-check flush_notes' fits/area logic against
the reduced bottom. Construction sites for the new NoteBox.tail field: flow.rs:951, notes.rs:294
(split: head=0.0, tail piece keeps it), notes.rs:335, notes.rs:415. Must A/B all 28 footnote pages:
the 17 currently-matching pages validate that Word's reserve is not smaller on non-knife-edge pages.

Also verified this run: Word's 1.5x body pitch (39.6 pt measured, WC 39.79) and Simplified Arabic
single pitch match within pixel noise; the p17 miss is a 0.4 pt knife-edge, not a line-height bug.

## 2026-12-05 03:35 - p26 keepNext: two fixes A/B'd and rejected; mechanism identified

Measured against the Word 2010 reference (WC_SHRINK=0 WC_OVERRUN=0 for all):
- muse 0005/0006 keepNext port: zero pixel change on this document (17/28 footnote pages,
  96.4% lines, identical to baseline). Reverted.
- keep_together own-fit mirror of fit_lines (text-fit + kept space after on notes pages):
  page 26 FIXED but footnote pages regressed 17/28 -> 11/28 (chapters shifted: 30,31,35-37,
  39-46,48,52). Line match unchanged at 96.4%. Reverted per the A/B gate.

Mechanism found (WC_DEBUG_KEEP/WC_DEBUG_KEEP2 instrumentation, env-gated, in flow.rs):
block 134 (the p26 heading) has keep_next=true and reaches keep_together, but its full-height
own-fit (39.79 pt) exceeds the remaining room (39.69 pt) by 0.1 pt, so the early return skips
the keepNext move; the line loop then places it via the notes-page text-fit exception. Word 2010
leaves the heading off the page. Which Word rule does it (whole-line-clear above footnotes, or a
full-height keepNext test) is still open: the own-fit mirror contradicts Word on 10+ other pages,
and p17 runs the other way (Word fits MORE body lines: to y=773 vs WC's y=727, at 100dpi).
Also found: Word uses the real Simplified Arabic Bold face on this machine (p1 title lines ~5%
wider than our synthetic bold); the font (simpbdo.ttf) is missing from the local set - requested
via main. Engine also carries the b/bCs resolution bug muse fixed in round 22 (RTL runs borrow
Latin bold); port pending its own A/B.

## Reference
Word 14.0.6029 (Office 2010), Windows XP SP3, locale ENU, no default printer, Letter, 1 inch margins. PDF via ExportAsFixedFormat. Reference PDF: 89 pages. The Word PDF draws Arabic as outlines, so it has no text layer: line breaks and paragraph positions come from a Word COM dump (word_paras.tsv, word_lines.tsv, word_footnotes.tsv; reports/ copies not stored for size).
Test document: the user's final research docx, unmodified (89 pages in Word).

## Measurements (same unmodified docx, WordCraft CLI `info`)
| Step | Pages | Word |
|---|---|---|
| Baseline, no Microsoft fonts installed | 103 | 89 |
| + Simplified Arabic.ttf (v1.01, the VM file) | 94 | 89 |
| + Times New Roman, Arial, Calibri, Cambria, Tahoma from the VM | 90 | 89 |

## Findings so far
1. Page, section, margin, header/footer, footnote-restart and bidi settings are identical in Word and WordCraft for all 17 sections (reports/word-settings-comparison.html, tools/settings_report.py).
2. Most of the page gap was missing fonts, not engine code. Without Times New Roman the Arabic falls back to Noto Naskh Arabic (line height 1.703 em vs 1.149 em), which pushed the cover onto two pages. With the real fonts the cover paragraph y positions match Word within 0 to 3 pt.
3. The Word PDF has no Arabic text layer, so text-based page alignment is invalid; cycle0 metrics are flagged as invalid (reports/cycle0/README.txt).
4. Remaining: 90 vs 89 pages. The extra page appears near Word pages 17 to 19 (lists of tables and figures) and some body pages hold 15 to 17 lines where Word holds 17 to 19. Root cause not yet found.

## Tools (tools/)
settings_report.py (Phase 5 report), compare.py (pixel diff and SSIM, pairing needs a text layer), linecount.py (text-line bands per page), lineends.py and paradrift.py (compare with the Word dump).

## Not done yet (honest list)
Engine code changes (none so far), Word-saved round trip checks, interactive HTML dashboard, heatmaps and overlays on correctly paired pages, benchmark set of small documents, footnote/table/header comparisons per page.

Main remote: https://github.com/eltaieb-eltalib/instinct-word-craft (private). The older private repo WordCraft-Word-Fidelity-Arabic is kept as is.

## Step log (newest last)
### Step: per-paragraph drift (tools/paradrift.py, run on cycle1 output with the VM fonts)
Method: Word COM dump (start page and y of each paragraph) vs WordCraft PDF text positions, matched by a letter skeleton.
Result: 254 of 333 non-table paragraphs matched. Page drift is 0 over most of the document (cover, front matter, chapters 1 and 2 mostly). Real drift of +1 page appears at Word paragraph 310 (page 51), 540 (page 70) and 913 (page 86): WordCraft pushes a keep-with-next heading and the paragraph after it to the next page where Word keeps them.
Detail for the first one (page 51): Word's page 50 and 51 fit about two body lines more than WordCraft's. WordCraft leaves the last two lines of the previous paragraph for the top of the next page ("widow" style tail, 2 lines + a footnote reference whose note then moves to that page), then the heading no longer fits with its 2 following lines before the footnote. Word shows the same footnote on the earlier page. So the open question is what Word counts as available height at the bottom of a page that carries a footnote (separator, note spacing, note line height), and how it breaks the 2-line tail.
Next: measure available body height on pages with footnotes in Word (yNoteStart in word_footnotes.tsv vs the last body line) and compare with notes.rs / flow.rs in WordCraft; test before changing code.
Open at this point: 90 vs 89 pages; no engine code changed yet.

## Step: footnote-page space (negative result, no engine change)
- Word p25: 15 body lines + 1-line note (note at y 692.25). WordCraft p25: 14 lines, note at 692.9.
- Body limit on that page = 720 - note box 27.9 - separator 13.4 = 678.7. The 15th line bottom is 688.8 and is rejected.
- Experiment A: let the leading below the last line overlap the note zone, only inside fit_height when notes are pending (flag WC_NOTE_LEADING=1). Page count stays 90; per-page line counts identical to the run without the flag (tools/linecount.py).
- Conclusion: fit_height is not the deciding check for these lines, or the limit is applied elsewhere (notes_limit / notes_split). Diff saved in reports/experiments-note-leading.patch (not applied).
- Next: trace which check rejects the line on p25 (flow.rs notes_limit callers), test first with a small docx that has one footnote page.

## Step: footnote-page leading, corrected experiment
- Finding: on a page with notes `free` is false in fit_lines, so the earlier guard (`free && ...`) never ran. Experiment B applies the leading rule when `!free` (flag WC_NOTE_LEADING=1).
- Result: line counts per page change (pages 21-35, 41-50 now carry one more band) but the page count stays 90. Not yet judged against Word per page; may over-fit (Word p25: 15 body lines).
- Not committed to the engine. Next: compare pages 25, 51, 70, 86 line by line with the Word dumps, and check the tail (space-after kept clear of separator) rule.

## Step: refined footnote-page rule + drift at p64/65 (experiments C, D; patch in reports/experiment-C-notepage-and-baseline.patch, engine unchanged)
- Experiment C: apply the leading-overlap rule on a page with notes only to lines that carry no new footnote (WC_NOTE_LEADING=1). Page-pixel diff vs Word improves on pages 52-53 (18.1 -> 12.6, 5.2 -> 3.2) and does not worsen 41/42/44/45 (the broad version B did: 11.2 -> 17.8, 10.9 -> 14.0). Pages 47 and 50 still do better under B (Word fits lines carrying a new note there). Page count stays 90. Paragraph 310 (Word p51) drift is fixed under B only.
- Finding on p64/65: Word fits table 2 + chart 2 + caption on p64; WordCraft moves chart 2 to p65 and the extra page follows (p70 para 540, p86 para 913). Geometry is equal (table bottom 451 pt both, chart 236.2 pt, caption before 3 / after 8, line 1.5). Caption text box bottom is 722.7 pt, 2.7 pt past the 720 limit; Word still keeps it (ink ends 716.5).
- Experiment D: for lines at the bottom margin use baseline instead of text bottom (WC_BASELINE_FIT=1). No change in any page: the keep-with-next picture+caption check does not go through fit_height. Next: trace the keepNext group check (flow.rs near line 486).

## Step: ENGINE FIX, kept picture+caption look-ahead (89 pages)
- Cause: keep-with-next look-ahead (`next_first_line` in crates/layout/src/flow.rs) required the next paragraph's whole first line box. A 1.5-spaced 16pt caption (text box bottom 722.7 pt, baseline 715 pt, margin 720 pt) therefore pushed chart 2 to the next page (p64 -> p65). Word keeps the pair when the caption baseline is above the margin.
- Rule: for the last line of a multiple-spaced (>1) paragraph in the look-ahead, the needed height is up to its baseline, not its line box.
- Result on the unmodified research.docx with the user's MS fonts (not in repo): 90 -> 89 pages (Word 89). Mean page pixel diff (20 dpi, vs Word PDF) 11.0; pages above 20: 8, 68, 73. Pages 65-89 improved from 20-30 to about 5-15.
- Not claimed: paragraph 310 (Word p51) still sits on the next page in WordCraft (footnote-page rule, experiments B/C in reports/), and line breaks within paragraphs are not yet compared with Word. Page-pixel diff is a coarse metric (about 12 even on aligned pages because Arabic glyph positions differ).
- Tests: cargo test -p wordcraft-layout started after this commit; result is appended below when finished.
- Test result (cargo test -p wordcraft-layout): 904 passed, 3 failed: auto_hyphenation_breaks_long_words, fragmented_hidden_text_lays_out_like_the_visible_text, hyphenation_and_proofing_follow_each_runs_language. All three are about hyphenation/line breaks of short test texts, not page fitting. NOT yet verified whether they also fail on the untouched original (~/wc-orig) with the same fonts installed; suspected cause is the MS fonts in ~/.fonts changing the test fonts. To check next.

## Step (after reset): rule C re-measured on the re-supplied Word PDF (89 pp), engine unchanged
- Current engine (commit b39c0e3f rule): 89 pages, same as Word. Mean page pixel diff (20 dpi gray, 170x220) 11.02.
- Rule C (leading may overlap the note area for lines that carry no new footnote; flag WC_NOTE_LEADING=1): mean 11.01; better on pages 52, 53; WORSE on pages 25, 34, 35 (p25 is the page it was meant to fix). So C is not Word's rule. Not adopted. Patch kept in reports/.
- Open: exact Word rule for how many body lines fit above a footnote (Word p25: 15 lines, WordCraft 14). Needs per-page evidence of both the lines that fit and those that do not (Word PDF line positions plus note height), not a guess from page diffs.

## Step: ENGINE RULE, line without a footnote of its own on a footnote page may leave its leading over the separator
- New check (tools/footnote_page_score.py, uses tools/footnote_page_lines.py): for each footnote page in the Word PDF and in WordCraft, count body lines above the footnote separator and compare where the last one ends (tolerance 4 pt, 100 dpi). Pixel diff was misleading for this (it ranked the rule worse on p25 although p25 now has Word's 15 lines).
- Before: 5 of 28 footnote pages match Word. After the rule: 14 of 28. Pages stay 89 (Word 89). Broader variant (also lines carrying a new footnote): 14 of 28 as well, but a different set (fixes 47, 50; breaks 40, 41, 43), so not adopted.
- Still mismatching: 15, 16, 17, 26, 29, 32, 33, 36, 44, 46, 47, 49, 50, 53. Mostly a footnote that sits on the neighbouring page (16/17, 32/33, 46/47, 49/50): lines with a NEW note follow another rule in Word. Next: find what separates 47/50 (Word fits the line) from 40/41/43 (Word does not).
- Code: crates/layout/src/flow.rs fit_height(.., note_page_line). Experiment patches in reports/.
- Test result after this rule (cargo test -p wordcraft-layout): 903 passed, 4 failed. Three are the earlier hyphenation/hidden-text failures (cause still unverified, not checked on the original). NEW failure caused by this rule: a_footnote_pushed_on_by_a_float_coming_back_is_on_its_reference_s_page_only (tests.rs:9194, synthetic float + two footnotes; "the float stays on page one" gets 0, expected 1). The old comment in fit_height says footnotes keep the whole line clear of them (an upstream observation, possibly from another Word version). Word 2010 on the reference document shows the opposite (p25: 15 lines). Decision left open: keep the rule (matches the reference document) and update that test's expectation, or gate it. Not changed yet.
- Also observed: Word has no footnote on pages 40, 43, 47, 50 where WordCraft sometimes has one, so the remaining footnote-page mismatches are probably line-break differences (the reference sits on a different line), not only fit rules. Next: line-break comparison per paragraph.

## Step: line-break check against Word (tools/line_extents.py), after second reset
- Inputs kept in Drive folder WordCraft-inputs (id 1OCBAjPrQWL-Y32scmpr67g68pL5SPZoq): research-final-89p.docx, word2010-reference-89p.pdf. MS fonts are re-extracted from the xp-office-v5 image parts in Drive folder 1N7spiOZzzv65Nux9hAvUz87HpMagnROt (7z -tmbr on the raw image, then -tntfs, WINDOWS/Fonts).
- tools/line_extents.py compares, per page, each text line's top y and left/right ink x (6 pt / 4 pt tolerance) between the Word PDF and WordCraft.
- Pages 20 and 24: every line matches (extents within tolerance): same line breaks as Word. Pages 19 (2 lines each) also equal.
- Pages 21, 22, 23: a few lines differ. Example p21: Word line 9 runs the full width (left x 72.7), WordCraft's is shorter (162.0), and the next lines then differ; later lines drift down by about 10 pt. So the remaining footnote-page mismatches come at least partly from different line breaks in some Arabic paragraphs, not only from the footnote fit rule.
- Not yet known: why WordCraft breaks earlier on those lines (candidates: justification/kashida space compression, space width, a word that fits by a few pt, footnote reference marker width). Next: take the p21 paragraph, measure the words and widths of the two lines, find which rule Word applies.

## Step: line-break measurement without a Word text layer (tools/line_match.py), proxy metrics
- Word's PDF has no text layer, so line breaks are compared from pixels. Two proxies (both noisy, not proof):
  1. Ink-profile match (9 px smoothing, correlation >= 0.85): 601 of 1155 Word lines (52.0%) have a matching WordCraft line anywhere in the document.
  2. Words-per-line sequence (word = ink run split by a gap of >= 5 px), ordered alignment: 605 of 1155 lines (52.4%).
- Caveat: the word-gap count is only good to about +-1 word per line (Word and WordCraft justify gaps differently), and profile matching also drops lines whose spacing differs slightly. On page 20 the per-line word counts agree to +-1 on every line (178 vs 180 words), which is probably the same breaks. On page 24 and 26 several lines differ by 3 or more words, which looks like real different breaks.
- So 52% is a lower bound on identical breaks, not a measured break-match rate. A real measurement needs Word's own line data (page, y, first/last character offset of every line) from the Word VM; the earlier dump was only a sample (81 lines).
- Next step: dump all lines of the docx from Word 2010 in the VM (VBA Range.Information per line) and compare exactly with WordCraft's lines; then fix the rule where they differ.

## Step: Word VM line dump attempt (failed, recorded)
- Restored the XP + Word 2010 VM (steps in tools/vm/README.md). No KVM in the sandbox, so QEMU runs in pure emulation. Word opened the docx and repaginated to 89 pages (14,165 words, 26 footnotes), matching the reference PDF.
- Per-word dump (page, y, x): about 2,000 words in 10 minutes, so the full document needs over an hour. Per-paragraph dump: 18 of 948 paragraphs in 30 minutes. Both stopped. No exact Word line data was obtained.
- Decision: continue with pixel-based per-page line comparison. The exact line-match rate is still unmeasured; do not quote it.

## Step: why do lines break differently? (p20 analysis) and a rejected experiment F
- Page 20, line 3: Word wraps the word "الاتصال" to line 4, WordCraft keeps it on line 3. Line extents of all 16 body lines on the page are identical (left 101-103, right 750-751 at 100 dpi), so margins, indents and justification width are the same.
- For lines with identical text (77 unjustified paragraph-end lines): width difference WordCraft minus Word is random, mean -1 px, about +-2 px per line at 100 dpi, no trend with line width (slope 0.03%). So there is no global scale error; the difference is small per-word noise. That is enough to flip a break when the last word is within about 2 px of the limit.
- Hypothesis tested: Word snaps glyph advances to a pixel grid. Experiment F: snap each glyph advance to a grid of WC_QUANT_DPI (patch kept in reports/experiment-F-advance-grid.patch, code reverted). Results over the grid: 96 dpi 88 pages, 12/28 footnote pages, 35.5% proxy; 120 dpi 89 pages, 18/28, 60.0%; 121 dpi 91 pages, 11/28, 65.5%; 119 dpi 88 pages; 116 dpi 46.1%; 150 dpi 52.5%; 600 dpi 52.5%.
- Verdict: chaotic (119, 120, 121 give 30.6%, 60.0%, 65.5%). A sensitive random response, not a root cause. Rejected. No engine change from this step.
- Still needed to find the real rule: Word's own glyph advances for Simplified Arabic at 16 pt (the PDF has outlines only; the VM could not be used, see previous step).

## Step: word and space widths on unjustified lines (tools/word_gaps.py) - lead only
- Rendered 300 dpi, split lines into words at gaps > 3.2 pt, compared identical-text paragraph-end lines (same word count, similar total width) between Word and WordCraft.
- Pages 3, 4, 14, 15, 17: WordCraft words are about 0.9 to 1.1 pt wider on average and the gaps between words about 0.7 to 0.9 pt narrower than Word (gaps W 6.1 vs C 5.7 pt over all pages, words +0.55 pt). Pages 20 and 27 show the opposite sign. 7 pages, 5 to 14 words per line.
- Not proven: the lines were paired by similar total width, which forces totals to agree, and my word split can merge or cut words. The result suggests Word gives spaces a little more and words a little less than WordCraft (a space or joining/kashida difference), which would flip breaks near the limit. Next: measure the same word in many places, and check the space advance used by WordCraft for Simplified Arabic against the font's own space advance.

## Dec 4 23:40-00:00: muse port + space/glyph width sweeps (experiments, all env-gated, OFF by default)
- muse-word-craft (read only): its 13 engine commits applied to branch muse-port: 89 pages, 14/28 footnote pages, 51.9% lines. No gain on this document, not merged to main.
- Baseline main: 89 pages, 14/28, 52.0% lines (601/1155).
- Hooks in builder.rs (env WC_SPACE_D, WC_CHAR_D, WC_SP_MODE/WC_SP_DPI, WC_TX_MODE/WC_TX_DPI), scripts tools/sweep_fudge.sh, tools/sweep_snap.sh.
- Extra +0.10..0.15 pt per space: 54.7-54.8% lines, 16/28 footnote, 89 pages. Noisy, not a root cause.
- Space advance snapped to 96 dpi pixel grid (ppem rounded): 54.1%, 16/28, 89 pages. Other dpi 49-53%.
- All text clusters snapped (WC_TX_*): dpi96 88 pp 30%; dpi120 91 pp 60.8% lines but pagination wrong; dpi192 89 pp 18/28 fn, 48.5%. Chaotic again. No setting beats baseline on pages+footnotes+lines together. Nothing claimed.
- Lead: line breaking is very sensitive to glyph advance rounding, so Word's true per-glyph width rule (not yet known) is the likely cause.

## Dec 5 00:05-00:12: per-glyph advance rounding (WC_GL_MODE=1, WC_GL_DPI), env-gated
- Each glyph advance rounded to whole pixels at ppem = round(size*dpi/72), scaled back to the real size.
- dpi 120-123 (16 pt -> ppem 27): 89 pages, footnote pages 17/28 (was 14), lines 61.6% at 122 (was 52.0%).
- dpi 117-119 (ppem 26): 88 pages, 12/28. dpi 124-128 (ppem 28): 89 pages, 17/28, 52.8%. dpi 132: 14/28, 46.8%. Cluster-level snapping and spaces-only snapping were worse.
- Empirical plateau, not yet explained: Word seems to lay out 16 pt text on a ppem-27 grid. Still off by default; not claimed as the final rule. Mismatch footnote pages now: 14, 17, 18, 26, 29, 44, 46, 47, 49, 50, 53.

## Dec 5 00:16-00:30: muse round 19 (shrink cap 0.344) and justification shrink sweep
- muse r19 changes only MAX_WORD_OVERRUN 0.355 -> 0.344 (Word 2013 value). Hooks WC_OVERRUN and WC_SHRINK added (env, default unchanged).
- On our Word 2010 reference, glyph rounding OFF: overrun 0.355 52.0%, 0.344 52.5%, 0.32 55.0%; 89 pp, 14/28 footnote.
- Glyph rounding ON (WC_GL_MODE=1 WC_GL_DPI=122), shrink 0.25: overrun 0.355 61.6% (17/28), 0.344 62.1% (17/28), 0.30 65.4% (17), 0.28 66.5% (17), 0.22 69.5% (16), 0.20 69.8% (16), 0.18 91 pp, 0.12 93 pp.
- Shrink 0.15 with overrun 0.3 gives 74.5% but 90 pages (rejected: pagination breaks).
- Landscape is noisy; line proxy and footnote pages move opposite ways. Word 2010 probably has a different compression rule than Word 2013 (muse's). Not adopted as default. No per-page regression check yet.

## Dec 5 00:30-00:35: per-size ppem search (env WC_PPEM_MAP="16:27,14:23")
- Only the 16 pt ppem matters here: 16:27 -> 17/28 fn, 61.6% lines, 89 pp; 16:26 -> 88 pp, 12/28, 41.1%; 16:28 -> 89 pp, 17/28, 52.6%.
- 14 pt ppem 22..25 and 12 pt ppem 19..21 change lines by 0.5% at most (noise). So the effect is a 16 pt, ppem-27 grid. Next: try floor/ceil instead of round, and per-font (Simplified Arabic vs Times) grids; no claim yet.

## Dec 5 00:40-00:42: why rounding is plausible, muse check
- muse-word-craft: no commits newer than round 19 (86fd345, 23:50) at 00:40. Nothing new to port.
- FreeType (hinted, BASIC layout) advances of Simplified Arabic at ppem 27 equal the linearly scaled advance rounded to a whole pixel for space, alef, lam, meem, noon, ha, beh, ain, dal, reh, yeh (13 of 13 checked). So WC_GL_MODE=1 is the same as GDI hinted advances at that ppem. The font has no hdmx table (Times and Arial do).
- Open question: why Word 2010 used ppem 27 for 16 pt (about 121.5 dpi). The 96 dpi screen value (ppem 21) gives 88 pages. Possible source: the PDF printer driver's resolution when the reference was produced. Not verified.

## Dec 5 00:51-00:56: rounding variants (WC_GL_RMODE) at ppem 27
- round: 89 pp, 17/28, 61.6%. floor: 88 pp, 11/28, 23.7%. ceil: 94 pp, 3/28, 35.5%. round(x-0.25): 88 pp, 11/28. round(x+0.25): 91 pp, 8/28, 64.2%.
- Plain round-to-nearest (what FreeType hinting gives) is the only variant that keeps 89 pages with 17/28. Keep it.

## Dec 5 01:07-01:13: footnote reference never breaks off its word (root cause for p14)
- On Word p14 the last paragraph ends "...الاستثمار.¹" on one line. WordCraft put the superscript 1 alone on an extra line: the break after the punctuation before a note reference was allowed (the reference is an object in the break text). Word keeps the mark with the text. Fix: no break between a text cluster and a following note reference (paragraph.rs, default on; env WC_NOTE_NOBREAK=0 turns it off).
- Measured (with WC_GL_MODE=1 WC_GL_DPI=122): footnote pages 18/28 (was 17), pages 89, lines 61.6% (same). p14 matches now. Without glyph rounding no change (14/28, 52.0%).
- muse round 20 (934a396) was measured and reverted by muse; nothing to port.

## Dec 5 01:20 correction: the note-reference no-break rule is NOT Word's rule
- Word p26 (printed page 33) shows the footnote mark ALONE on its own line after a full line ("...هامش ربح." then "1"), so Word does allow a break before a note mark. In p14, the mark fitted in Word only because Word's line was a little narrower in content. So forcing no-break fixed p14 by hiding a width difference, and would misplace cases like p26. Turned OFF by default again (WC_NOTE_NOBREAK=1 enables it). The earlier 18/28 only holds with that experiment on; the honest default state is 17/28 with glyph rounding (WC_GL_MODE=1 WC_GL_DPI=122).

## Dec 5 02:06-02:12: muse round 21 (overrun cap by space count) ported behind env WC_OVR_N=1
- muse 30a63b8: word_overrun_cap(n) = 0.3344 + 0.2141/n (Word 2013 measurements). Ported to lines.rs/justify.rs behind env (default unchanged).
- On our Word 2010 reference: gl=0: 89 pp, 14/28, 52.0% with and without; gl=1: 89 pp, 17/28, 61.6% with and without. No change, not adopted.
- Note: sandbox RAM is 2 GB; cargo test and cargo build must never run together. Layout test compile at -j1 took over 20 min and was stopped; baseline from earlier: 903 pass, 4 fail.

## How to run the best known setting (Dec 5)
WC_GL_MODE=1 WC_GL_DPI=122 target/release/wordcraft-cli convert research.docx out.pdf
Result on the user's research (Word 2010 reference, same fonts installed): 89/89 pages, 17/28 footnote pages, 61.6% line proxy. Without the variables: 89/89, 14/28, 52.0%. Not 100%. Needs the user's Windows fonts installed locally (never committed).

## Dec 5 02:21: independent documents (no Word 2010 PDF available)
- Five smoke-detector laser docx (Arabic): WordCraft default 53/53/55/53/55 pages, rounded (WC_GL_MODE=1 WC_GL_DPI=122) 55/55/55/55/55. The page count stored in the file by Word is 48 for all five; the research docx stores 95 though the Word 2010 PDF has 89, so stored counts come from another Word build and are not a reference. No claim possible for these docs. A Word 2010 PDF of one of them would allow a real independent check.

## Dec 5 02:36-02:42: footnote-size ppem and line-height snapping (both rejected)
- Footnote text is 12 pt Simplified Arabic. Its ppem (16 to 22) changes lines by 2.5% at most and fn stays 17/28: not the cause.
- Ascent/descent snapped to whole pixels at ppem 27 (WC_LH_MODE=1/2/3): 91 pp, 3/28 (round, ceil) and 88 pp, 0/28 (floor). Worse. Word's line height here is not pixel-snapped that way. Hook kept (env, off).
- Page 46/49/29 side by side: no stray structural item visible; differences are line breaks that shift paragraphs between pages.

## Dec 5 02:58: ROOT CAUSE of the line-break differences: Word 2010 does not compress spaces
- Measured last-line widths (tools: /tmp/ratio.py idea): WordCraft's linear widths already equal Word's (median ratio 1.0000, default, no rounding). The glyph-rounding gain was a side effect: it made lines wider so they broke earlier, mimicking a missing rule.
- Missing rule: the engine lets a justified line squeeze its spaces by up to 25% to fit one more word (Word 2013+ behaviour, compat mode 15). The reference is Word 2010, which ignores that compat setting and never squeezes spaces.
- Measured, no glyph rounding, WC_SHRINK=0 WC_OVERRUN=0: 89/89 pages, footnote pages 17/28, line proxy 96.4% (was 52.0%). Tiny shrink (0.02) already drops it to 91.9%; glyph rounding on top breaks it (93 pp, 47%).
- Still wrong footnote pages: 17, 18, 26, 29, 44, 46, 47, 49, 50, 51, 53.

## Dec 5 12:47: table whose header and body rows all keep with next moves as one (default on, WC_HDR_KEEP=0 restores)
- Table 9 (p72-73): every row but the last has keepNext, header row included (cantSplit + tblHeader). Word treats the run as one kept chain and moves the table (with its keepNext titles) to the next page when the chain fits a page. WordCraft left the header alone at the p72 foot.
- A/B on the Word 2010 reference (WC_SHRINK=0 WC_OVERRUN=0): still 89 pp, footnote pages 24/25, line match 96.4%. Per-page ink diff at 40 dpi: p67 9.0->5.7, p68 19.0->13.4, p72 9.5->4.4, p73 21.9->12.1, no page worse. Mean 8.14 -> 7.88.

## Dec 5 13:58: chart drawing follows the chart file (vendored craft-docx, licence MIT OR Apache-2.0)
- Word draws the six charts as the file says: grey frame, plot area at the inner manual layout, bold white 12 pt labels inside the bar end (one black outside), black value axis with outside ticks, axis text in Simplified Arabic. WordCraft drew its own default chart. The chart code is in the external craft-docx crate, so it is vendored in vendor/craft-docx and patched in Cargo.toml (changes listed in its README).
- A/B on the Word 2010 reference (WC_SHRINK=0 WC_OVERRUN=0): 89 pp, footnote pages 24/25 unchanged, line match 96.4% -> 96.9% (chart text now counted). Per-page ink diff at 40 dpi: p63 10.9->4.7, p64 13.1->7.1, p65 12.4->7.2, p67 5.7->1.5, p68 13.4->7.5, p70 8.6->4.1. Mean 7.88 -> 7.52. No page worse.
- Not matched: Word 2010 draws no category labels under the bars in these charts (the embedded workbooks are present and the cached categories are in the chart part, so the cause is not known); WordCraft still draws them. Cause not established, so not hidden.

## Dec 6 10:25: superscript raise 0.33 -> 0.40 (footnote marks); synthetic-bold advance tested and rejected
- Word 2010 draws the footnote mark higher than WordCraft. Raise is now 0.40 of the size (env WC_SUP_RAISE overrides). A/B on the Word 2010 reference (WC_SHRINK=0 WC_OVERRUN=0): 0.35 and 0.37 keep p44 failing; 0.40, 0.45 and 0.50 all give footnote pages 25/25 (p44 now matches), 89 pp, line match 96.9% unchanged, mean ink 7.5148 -> 7.5147, no page worse. 0.40 chosen as the smallest round value that passes.
- Word's bold in the reference is synthetic (the VM only had Simplified Arabic Regular) and bold lines are about 8-11% wider than ours. Experiment WC_BOLD_ADV (extra advance per letter, fraction of size, default 0): 0.01 lines 96.4%, 0.015 96.0%, 0.02 96.1%, 0.03 96.8% but 90 pp, 0.04 97.1% and 0.035 97.2% but 90 pp, 0.05+ 91 pp and most footnote pages break. Every value either loses lines or adds a page, so it is not the default. The cause of Word's bold width is not established.

## Dec 6 10:50: synthetic-bold advance, constant per glyph (experiment WC_BOLD_PT, default off)
- Measured widths of bold lines in the Word reference vs ours (matched by y, 100 dpi): table captions and titles at 16 pt are 1.10-1.11 times ours (about 0.67 pt per character, 0.6-0.75 over 32-53 chars); cover lines 1.06-1.11; p10 heading (20 pt) 1.355. Regular body lines match.
- A/B on the Word 2010 reference, WC_BOLD_PT (pt per letter and space; WC_SHRINK=0 WC_OVERRUN=0): 0.25 gives 89 pp but lines 96.0%; 0.5, 0.6, 0.67, 0.72, 0.75 give 90 pp with lines 96.8%, 97.1%, 97.0%, 96.8%, 97.1% and many pages worse in ink (mean 7.51 -> 8.44). Not the default.
- Why it fails: the bold label at the start of a body paragraph ("مشكلة الدراسة:", p11) is only 79.2 pt in Word vs 77.0 in ours (+2.2 pt), but the constant adds 8.7 pt. So Word does not widen every bold run by the same amount. The captions and headings that widen carry both w:b and w:bCs; the body labels have w:b only (with w:rtl). Next test: widen only runs with explicit bCs.

## Dec 6 11:35: synthetic-bold width is not a rule of "bold" (open, nothing changed)
- Fit on the lines where Word is wider than ours (16 pt, w:b+w:bCs+w:rtl, centred captions and titles): about 0.48 pt per letter plus 1.3 pt per space (0.03 em and 0.08 em), residuals under 1 pt on p64, p65, p70, p4, p9, p2.
- It fails elsewhere. The Heading3 label "مشكلة الدراسة:" (p11, bold from the style) is wider in Word by only 2.2 pt (the fit says 7). The inline label "ثانياً: دراسة الحسيني (2020):" (p14, direct w:b+w:bCs+w:rtl, 16 pt, justified paragraph) is 160.5 pt in Word, 159.1 pt in ours: no widening, with the same run properties as the captions. The p10 heading (20 pt, b+bCs, no w:rtl) is 1.355 times ours, far above the fit.
- A/B of the fit (WC_BOLD_ADV 0.025-0.03 em, WC_BOLD_SP 0.07-0.08 em, applied to runs with direct bCs): 90 pp, lines 97.0-97.1%, footnote pages 25/25, but mean ink 7.51 -> 8.41 with most pages after p14 worse, because the justified labels widen when Word's do not. Not adopted.
- The difference between widened and unwidened bold lines is not yet explained (paragraph alignment centre vs both, keepNext, line spacing exact/auto and digits are candidates).

## Dec 6 12:00: synthetic-bold widening applies to centred paragraphs only (experiment, default off)
- The lines Word widens are in centred paragraphs (table captions, titles, cover). Bold headings that are right-aligned (p56, p62, p71 "المبحث ...") and justified bold labels (p11, p14) match Word with no widening. Experiment: WC_BOLD_ADV / WC_BOLD_SP (fraction of the size per letter / per space) applied only when the paragraph is centred.
- A/B on the Word 2010 reference (WC_SHRINK=0 WC_OVERRUN=0), baseline 89 pp, lines 96.9% (1119/1155), ink 7.5147: WC_BOLD_ADV=0.03 WC_BOLD_SP=0.08 (and 0.025/0.07) give footnote pages 25/25, lines 98.5% (1138/1155), no page with 3 or more unmatched lines, but 90 pp and mean ink 8.10. Not made default: it is not "no page worse".
- Why: from p74 the two-line table captions ("جدول (10): ... لعبارات المحور 2: ...") break differently. Word keeps "المحور" on the first line (467 pt), ours moves it down, so Word's line 0 is widened by less than the fit says (about 19 pt over 85 characters), while single-line captions widen by 24 pt over 32. The widening is not a per-letter constant. Open.
- Same test with justified-only exclusion (all non-justified widened): lines 98.1%, but the right-aligned headings widen when Word's do not.

## Dec 6 12:12: the bold widening is in the spaces (centred paragraphs), not the letters
- Word-minus-ours width of centred bold lines (16 pt, b+bCs+rtl, 100 dpi): 7 words 23.8 / 6 spaces, 8 words 27.3 / 7 spaces, 7 words 23.1, 7 words 23.7, 5 words 19.5 / 4, 5 words 18.7, 5 words 20.9, 10 words 41.8 / 9. About 4 to 4.9 pt per space (0.25 em), no letter term needed. Full lines are not widened: p74-p76 line 0 is 467.3 in Word and 464.4 in ours (+2.9) although it has 9 spaces.
- A/B WC_BOLD_SP only (centred paragraphs only): 0.20 em lines 98.0%; 0.25 em lines 98.5% (1138/1155), no page with 3+ unmatched lines, footnote pages 25/25; 0.28 em breaks pagination (91 pp). At 0.25 em: 90 pp (baseline 89), ink 7.51 -> 8.11, so not made default. Spaces-only gives the same result as letters+spaces (0.03 em + 0.08 em).
- The remaining failure is the same one: ours widens a full line (p74 caption, 10 words) and moves "المحور" down, where Word keeps it and does not widen that line. Candidate: Word breaks the line with the unwidened spaces, then widens only what still fits (so a full line stays full), or the widening is a centring effect. Not tested.

## Dec 6 12:33: synthetic bold spaces in centred paragraphs are 0.25 em wider, only as far as the line has room (default on)
- Word draws the spaces of synthetic bold text wider in a centred paragraph, and a full line stays as broken: the extra is added after line breaking, to the inner bold spaces, at most up to the line's slack (crates/layout/src/para/lines.rs, widen_bold_spaces). WC_BOLD_SPX=0 turns it off. The earlier experiment that added the width before breaking (WC_BOLD_SP, WC_BOLD_ADV, WC_BOLD_PT, default 0) moved words down and gave 90 pp; they stay off.
- A/B on the Word 2010 reference (WC_SHRINK=0 WC_OVERRUN=0): 89 pp, footnote pages 25/25, line match 96.9% -> 99.0% (1119 -> 1144 of 1155), no page with 3 or more unmatched lines (before: p1), mean ink at 40 dpi 7.5147 -> 7.4476, no page worse. Values: 0.20 em 98.5%, 0.22 98.8%, 0.25 99.0%, 0.27 98.9%, 0.30 98.6% (1 page with 3 unmatched lines).
- Still unmatched: 11 lines. Not 100%.

## Dec 6 12:52: independent test on the diploma (nothing tuned on it)
- Diploma docx vs its real Word 2010 PDF (55 pp), page by page. Plain default build: 55 pp, lines 60.6% (436/719), ink 11.20. With WC_SHRINK=0 WC_OVERRUN=0: 55 pp, lines 94.3% (678/719), ink 9.76. All research numbers in this log use WC_SHRINK=0 WC_OVERRUN=0, which is not the default.
- On the diploma WC_BOLD_SPX, WC_DOT_LTR, WC_SUP_RAISE and WC_HDR_KEEP change nothing material. On the research doc BOLD_SPX is worth 96.9% -> 99.0%, raise 0.40 fixes p44, header-keep ink 7.80 -> 7.45.
- Worst diploma pages: p50, p51 (ink 71, 69; median 7.6), p40-41, p4. Cause: the Arduino code listing in a table cell. Word splits the cell across pages and lays the code lines right to left with the Arabic comments; we keep it on one page, left to right.
- Experiment WC_NOTE_TOL (page.rs, default 0): the footnote block sits 10 pt lower than Word on full pages (p21, p25, p33...). WC_NOTE_TOL=8 gives research ink 7.4476 -> 7.4376, no page worse; 12 and 20 break p49. Not default yet.

## Dec 6 12:58: Word 2010/2013 compatibility profile is the default (no space squeeze, no overrun)
- Decision (user, via main): the target is Word 2010; Word 2010 and 2013 measure the same. Justified lines no longer squeeze their spaces or let a word overrun the margin by default. `WC_COMPAT_PROFILE=mac` restores the squeeze measured in Word for Mac (spaces give up to 0.25 of their width, words overrun by up to 0.355 of their own); WC_SHRINK and WC_OVERRUN still override each value.
- Caveat: the squeeze constants came from Word for Mac measurements. They do not match the Word 2010 PDFs of either test document, so the Mac behaviour is now opt-in.
- Plain default build vs the Word 2010 PDFs, no env: research.docx 89 pp, lines 99.0% (1144/1155), ink 7.4476; diploma 55 pp, lines 94.3% (678/719), ink 9.761. With WC_COMPAT_PROFILE=mac: diploma 60.6%.
- Unit tests that assume the squeeze are being checked next.

## Dec 6 13:05: runs marked w:rtl with right-to-left text are an RTL embedding in a left-to-right paragraph (default on)
- Word lays a code line whose run has `w:rtl` and an Arabic comment out right to left (the diploma's Arduino listing: comment at the left, code at the right, the `;` before the code). WordCraft laid it left to right. paragraph.rs now gives such a run its own right-to-left bidi levels when the paragraph is left to right. WC_RUN_RTL=0 restores.
- Plain default build: research.docx 89 pp, lines 99.0% -> 99.1% (1145/1155), ink 7.4476 -> 7.4467, no page worse. Diploma: 55 pp, 94.3%, ink 9.761 -> 9.7611 (pages p50-51 still off because the page before them breaks earlier: Word's page 49 holds the bullet list, ours ends it a page sooner; first diverging diploma pages are p4, p40, p41).
- Not yet done: the page-break gap before the code block (Word keeps heading + intro with the first lines of the one-row table, which splits; ours moves the chain). The real first difference is upstream (p40-41).

## Compatibility mode 15 capped at 14 (Word 2010 profile)
Word 2010 does not know compatibilityMode 15 and lays such files out as mode 14 (space before kept after a page break before, table/widow rules). Default now caps at 14; WC_COMPAT_PROFILE=mac keeps 15; WC_COMPAT_CAP=n overrides.
A/B vs Word 2010 PDFs: diploma lines 94.3% -> 94.4%, ink 9.7611 -> 9.4929 (no page worse); research lines 99.1% -> 99.2%, ink 7.4467 -> 7.3719 (no page worse), fn 25/25, 89 pp.

## Chart number format: a quoted "%" is text, not a percent scale
vendor/craft-docx read/chart/format.rs scaled by 100 for any % in the literal text, including a quoted one, so the code 0.0"%" drew 60 as 6000.0%. Only an unquoted % scales now. AI/accounting research: data labels and axis show 60.0% and 0.00%-100.00%. Research and diploma unchanged (89 pp, fn 25/25, 99.2%; diploma 94.4%). No Word 2010 reference for that file yet.

## Headerless table whose rows all keep with next: the run moves on as a whole (table_flow.rs, flow.rs)
Diploma 3-4-2: heading (keepNext) + 9-row table, every row keepNext/cantSplit, run taller than a page. Word 2010 moved heading and table to the next page; we left heading + first rows at the foot of the page, because a run taller than a page was never moved. Now the kept paragraph and table move on when the whole run does not fit below, also when it is taller than a page (WC_BIG_CHAIN=0 restores).
A/B: diploma ink 9.4929 -> 6.2712, no page worse, 55 pp, lines 94.4%; research unchanged (89 pp, fn 25/25, 99.2%, ink 7.3719, no page worse).

## Layout unit tests after the Word 2010 default
Before: 891 passed, 16 failed. The tests encode the Mac behaviour (squeeze/overrun, last line's space after kept clear of notes, widow/orphan control on note splits). Those three Word 2010 differences now belong to the profile (mac_profile(): WC_OWN_NOSA, WC_KEEPTAIL and WC_NOTE_WIDOW defaults follow it) and under cfg(test) the Mac profile is the default (WC_COMPAT_PROFILE=word2010 selects the other). After: 903 passed, 4 failed, not touched: auto_hyphenation_breaks_long_words, hyphenation_and_proofing_follow_each_runs_language, fragmented_hidden_text_lays_out_like_the_visible_text, a_footnote_pushed_on_by_a_float_coming_back_is_on_its_reference_s_page_only. Not checked whether these 4 failed before this session. Default build output unchanged (diploma ink 6.2712, research 7.3719, fn 25/25).
Caveat: the Word 2010 default path itself has no unit tests; it is covered by the A/B on two Word 2010 PDFs.

## Automatic text colour on a dark cell fill; Courier New
With the user's Courier New (from the XP VM, local only, in ~/.fonts, not committed) the diploma code block lays out like Word: pages 50-53 match line for line. Automatic text colour was black on the dark cell (#272822); Word draws white. Cell fills under a line are now found at page level (display/page.rs, also for the PDF export that draws one item at a time) and automatic colour turns white on a fill with luma < 100.
A/B: diploma ink 6.2712 -> 6.0299 (Courier New) -> 6.0104 (white text), no page worse; research unchanged (7.3718, fn 25/25, 99.2%). The line-match percent on the diploma goes 94.4% -> 94.0% only because white text on the dark block is now detected as lines by the matcher.

## Footnote block on full pages (investigation, no code change)
Research, Word 2010 vs ours (separator y, from tools/footnote_page_lines.py): on the pages where the body fills the page (p21, 25, 28, 33, 34, 39, 42, 45, 48, 51) Word's separator is at 686.2 pt and ours at 695.5 pt (9.4 pt lower); the body text and page numbers match. Debug print of flush_notes: on those pages total=41.32, body_floor=bottom=688.78, so the note misses by 10.10 pt and `fits` is false; Word bottom-aligns the block anyway (same y as on pages where it fits), so the block overlaps the last body line's trailing line-spacing room.
Not a plain tolerance: WC_NOTE_TOL=8 -> ink 7.3718 -> 7.3618, 25/25, no page worse (p30, p47 only); WC_NOTE_TOL=10.2/14 -> p21.. fit but ink 7.4463 and p29-32, 46-49 get worse, because p29 and p46 (deficit 9.99, two-line note) are split by Word. The rule has to tell p21 (10.10, one-line note) from p29 (9.99, two-line note). Open: probably the test uses the note's first line and separator, not the whole note.
Unit tests: auto_hyphenation_breaks_long_words, hyphenation_and_proofing_follow_each_runs_language, fragmented_hidden_text_lays_out_like_the_visible_text fail because the hyphenation patterns come from craft-i18n language data (CRAFT_I18N_DIR is not set here), so no hyphen points exist. a_footnote_pushed_on_by_a_float_coming_back... also fails at commit 5e034ba9 (before the compatibility-profile work), so none of the 4 comes from this session's changes after that point.

### Footnote block: leading experiment (WC_NOTE_LEAD=1, off by default)
Fit test uses the body floor minus the last body line's multiple-spacing leading (`Line::leading`, the room Word lets a last line run into the bottom margin). Research: result equals WC_NOTE_TOL=10.2 (ink 7.4463, pages 29-32 and 46-49 worse, 24/25 footnote pages, p49 off). So the leading is >= 10.1 pt on the full pages and p21-style pages move up like Word, but p29/p46 (two-line note, miss by 9.99 pt) then fit as well, where Word splits them. The deciding quantity is still unknown; candidates: the last body paragraph's space-after on p29/p46, or the note's own last-line leading. Default unchanged (7.3718, 25/25).

### WC_NOTE_TOL default 8 pt (Word 2010 profile)
On by default as decided with main: research ink 7.3718 -> 7.3618 (89 pp, 99.2%, footnote pages 25/25, no page worse), diploma unchanged (55 pp, 6.0104, no page worse). It is a tolerance, not Word's rule (README says so). 0 in the Mac profile and under cfg(test); WC_NOTE_TOL=0 turns it off.

### Bidi: hyphen between digits in an RTL paragraph (WC_HYPHEN_RTL=0 turns it off)
Word 2010 shows a typed "3-4-1 جهاز..." (w:bidi paragraph, w:rtl run) as "1-4-3": the first digit group at the right end. UAX #9 W4 joins EN ES EN into one LTR number, which is what WordCraft showed ("3-4-1"). The hyphen between two digits (not inside Latin text) now takes the paragraph level, so the groups reverse as in Word. Evidence: diploma Word 2010 reference p39.
A/B: research unchanged (89 pp, 99.2%, 25/25, ink 7.3618, no page worse); diploma ink 6.0104 -> 6.0087, no page worse. AI docx (ai3, stored "2-1-5") now draws "5-1-2" with the chapter at the right end, as Word does; the reversed-storage version would show the heading number there.

### Experiment WC_RUN_LTR=1 (off): runs without w:rtl as an LTR embedding in an RTL paragraph
Diploma p36: "... لمدة t " (w:rtl run) + "≥" + " t_delay" (plain runs). Word draws "≥ t_delay" left to right to the left of "t"; we drew "t ≥ t_delay". The experiment lays consecutive plain runs that hold Latin letters and no RTL text out as one LTR embedding (edge spaces excluded).
A/B (research / diploma): research unchanged (7.3618, 99.2%, 25/25). Diploma: lines matched 94.0% -> 94.6%, pages with >=3 unmatched lines 5 -> 4, ink 6.0087 -> 6.0078, but p31 gets worse (ink 6.974 -> 7.046): "Raspberry Pi و (JahnaviB08, 2023) PIC Microcontrollers" changes order and Word's order was the old one. With the edge spaces included, ink is 6.0203 and 13 pages are worse. Too broad to enable; Word's rule is narrower (probably tied to the neutral-only plain run "≥" or to a Latin run following a w:rtl run that ends in Latin). Default unchanged.

## WC_RUN_LTR=2 (narrow: chunk starting with an operator sign), experiment, off
Research 89 pp, 99.2%, ink 7.3618 (unchanged). Diploma 55 pp, 94.0%, ink 6.0087 (unchanged). No page better or worse, so p36 "≥ t_delay" is not fixed by this rule. Left off.
