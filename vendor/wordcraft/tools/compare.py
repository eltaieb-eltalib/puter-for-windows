#!/usr/bin/env python3
"""Phase 11/13: compare Word PDF vs WordCraft PDF. Usage: compare.py word.pdf wc.pdf outdir
Pages are aligned by content (monotonic DP on word-set similarity) because page counts differ.
Metrics per aligned pair: line count, line-end match, pixel diff ratio, SSIM. Writes metrics.json + png per pair."""
import sys, json, os, re
import fitz, numpy as np
from PIL import Image
from scipy.ndimage import uniform_filter
wp, cp, out = sys.argv[1:4]; os.makedirs(out, exist_ok=True)
def load(path):
    d = fitz.open(path); pages = []
    for p in d:
        lines = []
        for b in p.get_text('dict')['blocks']:
            for l in b.get('lines', []):
                t = ''.join(s['text'] for s in l['spans']).strip()
                if t: lines.append((round(l['bbox'][1]), l['bbox'][0], l['bbox'][2], t))
        words = set(w for _,_,_,t in lines for w in re.findall(r'\w+', t) if len(w) > 2)
        pages.append(dict(lines=lines, words=words))
    return d, pages
wd, W = load(wp); cd, C = load(cp)
n, m = len(W), len(C)
def sim(a, b):
    u = len(a['words'] | b['words']); return len(a['words'] & b['words']) / u if u else 0
S = [[sim(W[i], C[j]) for j in range(m)] for i in range(n)]
# monotonic alignment: dp over (i,j) with skips costing 0.15
NEG = -1e9; dp = np.full((n+1, m+1), 0.0); bt = {}
for i in range(1, n+1):
    for j in range(1, m+1):
        opts = [(dp[i-1][j-1] + S[i-1][j-1], 'd'), (dp[i-1][j] - 0.15, 'u'), (dp[i][j-1] - 0.15, 'l')]
        dp[i][j], bt[(i, j)] = max(opts)
i, j = n, m; pairs = []
while i > 0 and j > 0:
    t = bt[(i, j)]
    if t == 'd': pairs.append((i-1, j-1)); i -= 1; j -= 1
    elif t == 'u': pairs.append((i-1, None)); i -= 1
    else: pairs.append((None, j-1)); j -= 1
pairs.reverse()
def render(doc, k, scale=1.0):
    pix = doc[k].get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY)
    return np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w).astype(np.float64)
def ssim(a, b, win=7):
    C1, C2 = (0.01*255)**2, (0.03*255)**2
    ma, mb = uniform_filter(a, win), uniform_filter(b, win)
    va, vb = uniform_filter(a*a, win)-ma*ma, uniform_filter(b*b, win)-mb*mb; cov = uniform_filter(a*b, win)-ma*mb
    return float(np.mean(((2*ma*mb+C1)*(2*cov+C2))/((ma*ma+mb*mb+C1)*(va+vb+C2))))
res = []
for wi, ci in pairs:
    r = dict(word_page=None if wi is None else wi+1, wc_page=None if ci is None else ci+1)
    if wi is not None and ci is not None:
        A, B = render(wd, wi), render(cd, ci)
        h, w = min(A.shape[0], B.shape[0]), min(A.shape[1], B.shape[1]); A, B = A[:h,:w], B[:h,:w]
        diff = np.abs(A-B); r['pixel_diff_ratio'] = float((diff > 64).mean()); r['ssim'] = ssim(A, B); r['content_sim'] = S[wi][ci]
        wl, cl = W[wi]['lines'], C[ci]['lines']; r['word_lines'] = len(wl); r['wc_lines'] = len(cl)
        we = [re.findall(r'\w+', t)[-1:] for _,_,_,t in wl]; ce = set(tuple(re.findall(r'\w+', t)[-1:]) for _,_,_,t in cl)
        r['line_end_match'] = sum(1 for x in we if tuple(x) in ce) / max(1, len(we))
        heat = np.stack([255-(diff>64)*0-0*A, 255-diff, 255-diff], -1).astype(np.uint8)
        side = np.concatenate([A, B, 255-diff], 1).astype(np.uint8)
        Image.fromarray(side).save(f'{out}/pair_w{wi+1:03d}_c{ci+1:03d}.png')
    res.append(r)
ok = [r for r in res if 'ssim' in r]
summ = dict(word_pages=n, wc_pages=m, aligned=len(ok), unmatched_word=sum(1 for r in res if r['wc_page'] is None), unmatched_wc=sum(1 for r in res if r['word_page'] is None),
    mean_ssim=float(np.mean([r['ssim'] for r in ok])), min_ssim=float(min(r['ssim'] for r in ok)), mean_line_end_match=float(np.mean([r['line_end_match'] for r in ok])),
    worst_line_end=sorted([(r['line_end_match'], r['word_page']) for r in ok])[:8])
json.dump(dict(summary=summ, pages=res), open(f'{out}/metrics.json', 'w'), indent=1); print(json.dumps(summ, indent=1))
