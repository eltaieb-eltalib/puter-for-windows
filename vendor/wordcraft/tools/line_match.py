"""Document-wide line matching Word PDF vs WordCraft PDF (fonts identical, so a line with the same
words, same breaks and same spacing has a near identical ink profile). Usage: line_match.py ref.pdf wc.pdf
Prints the share of Word lines that have a matching WordCraft line, and per page the unmatched line count."""
import sys,subprocess,glob,os
import numpy as np
from PIL import Image
S=100/72
def lines(pdf,tag):
    d=f'/tmp/lm_{tag}';os.makedirs(d,exist_ok=True)
    for f in glob.glob(d+'/*'):os.remove(f)
    subprocess.run(['pdftoppm','-r','100','-gray',pdf,d+'/p'],stderr=subprocess.DEVNULL)
    out=[]
    for pi,f in enumerate(sorted(glob.glob(d+'/p-*.pgm')),1):
        a=np.array(Image.open(f))<150
        rows=a.sum(1)>0;s=None
        for y in range(a.shape[0]+1):
            v=y<a.shape[0] and rows[y]
            if v and s is None:s=y
            if (not v) and s is not None:
                if y-s>=8:
                    prof=a[s:y].sum(0).astype(float);xs=np.where(prof>0)[0]
                    out.append((pi,round(s/S,1),xs[0],xs[-1],prof))
                s=None
    return out
def vec(prof,w):
    v=np.zeros(w);n=min(w,len(prof));v[:n]=prof[:n];v=np.convolve(v,np.ones(9)/9,'same');v=v-v.mean();nrm=np.linalg.norm(v);return v/nrm if nrm else v
if __name__=='__main__':
    W=lines(sys.argv[1],'w');C=lines(sys.argv[2],'c');w=900
    mw=np.array([vec(l[4],w) for l in W]);mc=np.array([vec(l[4],w) for l in C])
    sim=mw@mc.T
    # prefer same extents
    best=sim.max(1);arg=sim.argmax(1)
    thr=0.85
    ok=best>=thr
    print('word lines',len(W),'wordcraft lines',len(C),'word lines with a matching wordcraft line',int(ok.sum()),f'({100*ok.sum()/len(W):.1f}%)')
    pages={}
    for i,l in enumerate(W): pages.setdefault(l[0],[0,0]);pages[l[0]][0]+=1;pages[l[0]][1]+=int(ok[i])
    bad=[(p,v[0]-v[1]) for p,v in pages.items() if v[0]-v[1]>=3]
    print('pages with >=3 unmatched lines:',len(bad),bad[:60])

def word_count(prof,gap_px=5):
    """Words on a line = ink runs separated by blank runs of at least gap_px (about 3.6 pt)."""
    ink=prof>0;xs=np.where(ink)[0]
    if len(xs)==0: return 0
    seg=ink[xs[0]:xs[-1]+1];n=1;run=0
    for v in seg:
        if v: 
            if run>=gap_px:n+=1
            run=0
        else: run+=1
    return n
