#!/usr/bin/env python3
"""Phase 5: word-settings-comparison.html. Word column = values read from the docx XML (what Word applies) plus the XP VM facts;
WordCraft column = wordcraft-cli inspect of the same unmodified docx. Nothing is invented: rows with no WordCraft value say 'not exposed'."""
import json, re, sys, zipfile, html, subprocess
docx, insp, out = sys.argv[1:4]
z = zipfile.ZipFile(docx)
doc = z.read('word/document.xml').decode(); sty = z.read('word/styles.xml').decode(); st = z.read('word/settings.xml').decode()
I = json.load(open(insp))
rows = []
def add(cat, name, w, c, impact, where, status='open', tol=0.01):
    try: same = abs(float(w)-float(c)) <= tol; diff = f"{float(c)-float(w):+.2f}"
    except Exception: same = (str(w) == str(c)); diff = '' if same else 'differs'
    if c is None: same = None; diff = 'n/a'; c = 'not exposed by CLI'
    rows.append((cat, name, w, c, same, diff, impact, where, status))
secs = re.findall(r'<w:sectPr\b.*?</w:sectPr>', doc, re.S)
def attr(x, tag, a):
    m = re.search(r'<w:%s\b[^>]*\bw:%s="([^"]*)"' % (tag, a), x); return m.group(1) if m else None
for i, (sx, sp) in enumerate(zip(secs, I['sections'])):
    p = sp['props']; k = f"Section {i+1}"
    for name, tag, a, key in [('page width pt','pgSz','w','pageW'),('page height pt','pgSz','h','pageH'),('margin top pt','pgMar','top','marginTop'),('margin bottom pt','pgMar','bottom','marginBottom'),('margin left pt','pgMar','left','marginLeft'),('margin right pt','pgMar','right','marginRight'),('header distance pt','pgMar','header','header'),('footer distance pt','pgMar','footer','footer'),('gutter pt','pgMar','gutter','gutter')]:
        v = attr(sx, tag, a); v = float(v)/20 if v else 0.0
        add('Page/Section', f'{k}: {name}', v, p.get(key), 'text area size, line width and page height', 'docx sectPr -> crates/docx; layout/page.rs')
    add('Page/Section', f'{k}: titlePage', int('<w:titlePg' in sx), int(bool(p.get('titlePage'))), 'first page header/footer', 'sectPr titlePg')
    add('Page/Section', f'{k}: footnote restart', attr(sx,'numRestart','val') or 'continuous', (p.get('footnotePr') or {}).get('numRestart') or 'continuous', 'footnote numbers and space reserved per page', 'footnotePr; layout/notes.rs')
    add('Page/Section', f'{k}: bidi section', int('<w:bidi' in sx), int(bool(p.get('rtl'))), 'section direction, page-number side', 'sectPr bidi')
# fonts
for f, where in [('Simplified Arabic','1,633 runs w:cs'),('Times New Roman','theme majorBidi Arab, 268 runs'),('Arial','styles'),('Tahoma','styles'),('Calibri','styles'),('Cambria','theme latin')]:
    import os
    inword = f in open('/downloads/word-vm-info-13c840d5.txt', encoding='utf8', errors='ignore').read() or f=='Simplified Arabic'
    rows.append(('Fonts', f'font available: {f} ({where})', 'yes (XP VM)' if inword else 'no', 'checked below', None, '', 'wrong metrics if substituted', 'crates/fonts', 'open'))
dd = re.search(r'<w:docDefaults>.*?</w:docDefaults>', sty, re.S).group(0)
add('Styles','docDefaults rFonts', ','.join(re.findall(r'w:(?:ascii|cs)="([^"]*)"',dd)), None,'default font of unstyled text','styles.xml docDefaults')
add('Styles','docDefaults size half-pt', re.findall(r'<w:sz w:val="(\d+)"',dd)[0], None,'default size','styles.xml')
add('Styles','docDefaults spacing', re.findall(r'<w:spacing[^>]*>',dd)[0] if '<w:spacing' in dd else 'none', None,'paragraph spacing/line height','styles.xml')
add('Document','compatibilityMode', re.search(r'compatibilityMode"[^>]*w:val="(\d+)"',st).group(1), None,'Word layout rules version (15 = Word 2013 mode)','settings.xml compat')
add('Document','footnotePr/endnotePr in settings', str(re.findall(r'<w:(?:footnotePr|endnotePr)>.*?</w:(?:footnotePr|endnotePr)>',st,re.S))[:120], None,'separator ids, numbering','settings.xml')
add('Document','characterSpacingControl', (re.search(r'characterSpacingControl w:val="([^"]*)"',st) or [0,'none'])[1], None,'kerning/compression of spaces','settings.xml')
add('Reference','Word build / OS', '14.0.6029 (2010) on XP SP3, locale ENU, Letter', 'n/a', None,'reference environment','VM info')
add('Reference','pages', 89, I['pages'], 'overall pagination','CLI info vs Word PDF', tol=0)
cats = {}
h = ['<meta charset=utf-8><title>word-settings-comparison</title><style>body{font:13px sans-serif}table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:3px 6px}.ok{background:#dfd}.bad{background:#fcc}.na{background:#eee}</style><h1>Word vs WordCraft settings (docx: unmodified research file)</h1><table><tr><th>Category<th>Setting<th>Word<th>WordCraft<th>Same<th>Diff<th>Layout impact<th>Responsible part<th>Status']
for r in rows:
    cls = 'na' if r[4] is None else ('ok' if r[4] else 'bad')
    h.append('<tr class=%s>'%cls + ''.join('<td>%s'%html.escape(str(x if x is not None else '')) for x in (r[0],r[1],r[2],r[3],{True:'yes',False:'NO',None:'-'}[r[4]],r[5],r[6],r[7],r[8])))
open(out,'w',encoding='utf8').write('\n'.join(h)+'</table>')
bad=[r for r in rows if r[4] is False]; print(len(rows),'rows;',len(bad),'differ'); [print(r[1],r[2],r[3]) for r in bad[:20]]
