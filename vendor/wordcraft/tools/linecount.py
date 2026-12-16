import sys, fitz, numpy as np
def bands(page):
    pix = page.get_pixmap(matrix=fitz.Matrix(2,2), colorspace=fitz.csGRAY)
    a = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w)
    ink = (a < 140).sum(1) > 0
    out=[]; s=None
    for y,v in enumerate(ink):
        if v and s is None: s=y
        if not v and s is not None:
            if y-s>=6: out.append((s/2,y/2))
            s=None
    return out
for f in sys.argv[1:]:
    d = fitz.open(f); seq=[len(bands(p)) for p in d]
    print(f, len(seq), 'total bands', sum(seq)); print(seq)
