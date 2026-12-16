"""Line-break comparison using Word VM per-line dump (word_lines.tsv) vs WordCraft PDF text lines. Usage: lineends.py word_lines.tsv wc.pdf"""
import sys, re, csv, fitz, collections
def norm(t):
    t = re.sub(r'[\u064B-\u065F\u0640\u200e\u200f<>P]', '', t.replace('<P>',''))
    t = t.replace('أ','ا').replace('إ','ا').replace('آ','ا').replace('ى','ي').replace('ة','ه')
    t = t.replace('اإل','الا').replace('ال ا','الا')
    return re.findall(r'[\u0621-\u064A0-9A-Za-z]+', t)
rows = list(csv.DictReader(open(sys.argv[1], encoding='utf8'), delimiter='\t'))
d = fitz.open(sys.argv[2]); wc = []
for pn, p in enumerate(d, 1):
    for b in p.get_text('dict')['blocks']:
        for l in b.get('lines', []):
            w = norm(''.join(s['text'] for s in l['spans']))
            if w: wc.append((pn, w))
# stream of WC words with line boundaries
stream = [(w, i) for i, (pn, ws) in enumerate(wc) for w in ws]
sw = [w for w, _ in stream]
res = collections.defaultdict(lambda: [0, 0, 0])
for r in rows:
    ww = norm(r['text'])
    if len(ww) < 4: continue
    k = ww[:4]; hit = [i for i in range(len(sw) - 3) if sw[i:i+4] == k]
    if not hit: res[r['page']][2] += 1; continue
    i = hit[0]; line_id = stream[i][1]; wcl = wc[line_id][1]
    # does WC line break after the same last word as Word line?
    j = i + len(ww) - 1
    same_end = j < len(sw) and sw[j] == ww[-1] and (j + 1 >= len(sw) or stream[j+1][1] != line_id)
    starts_line = (i == 0 or stream[i-1][1] != line_id)
    res[r['page']][0] += 1; res[r['page']][1] += int(starts_line and same_end)
    print(r['page'], r['lineNo'], 'wordwords', len(ww), 'wcwords', len(wcl), 'identical' if starts_line and same_end else 'diff')
for p, (found, same, miss) in sorted(res.items(), key=lambda x: int(x[0])):
    print('page', p, 'found', found, 'identical', same, 'unmatched', miss)
