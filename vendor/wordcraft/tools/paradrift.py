"""Per-paragraph page drift Word vs WordCraft. Usage: paradrift.py word_paras.tsv wc.pdf
Matching uses a 'skeleton' (alef, lam, hamza forms, marks and non-letters removed) because PDF text extraction
of lam-alef ligatures differs from the docx text. Matching is monotonic in document order."""
import sys, re, csv, fitz
def skel(t):
    t = re.sub(r'[\u064B-\u065F\u0640\u200e\u200f]', '', t)
    return re.sub(r'[^\u0621-\u064A0-9A-Za-z]|[اأإآلى]', '', t)
rows = list(csv.DictReader(open(sys.argv[1], encoding='utf8'), delimiter='\t'))
d = fitz.open(sys.argv[2]); stream = ''; marks = []
for pn, p in enumerate(d, 1):
    for b in p.get_text('dict')['blocks']:
        for l in b.get('lines', []):
            t = skel(''.join(s['text'] for s in l['spans']))
            if t: marks.append((len(stream), pn, l['bbox'][1])); stream += t
import bisect
starts = [m[0] for m in marks]
last = 0; out = []
for r in rows:
    if r['inTable'] == 'True': continue
    k = skel(r['text40'])[:10]
    if len(k) < 8: continue
    i = stream.find(k, last)
    if i < 0 or i - last > 30000: continue
    j = bisect.bisect_right(starts, i) - 1
    out.append((int(r['idx']), int(r['startPage']), marks[j][1], float(r['yFirstLinePt']), round(marks[j][2], 1))); last = i
print('matched', len(out), 'of', sum(1 for r in rows if r['inTable'] != 'True'), 'non-table paragraphs')
prev = None
for o in out:
    dr = o[2] - o[1]
    if dr != prev: print('para', o[0], 'word page', o[1], 'wc page', o[2], 'drift', dr, 'word y', o[3], 'wc y', o[4]); prev = dr
