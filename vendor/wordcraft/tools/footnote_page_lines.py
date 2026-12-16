from PIL import Image
import numpy as np,glob,sys
S=100/72
def info(f):
    a=np.array(Image.open(f))<150
    h,w=a.shape
    # separator: row with dark run 100-250px wide (short line) between y 450pt..740pt
    sep=None
    for y in range(int(400*S),int(740*S)):
        r=a[y]; n=r.sum()
        if 0.12*w<n<0.35*w and r[int(.05*w):].sum()==n:
            # check contiguous
            xs=np.where(r)[0]
            if xs[-1]-xs[0]+1<=n*1.05: sep=y;break
    if sep is None: return None
    rows=(a[:,int(.1*w):int(.9*w)].sum(1)>0)
    # body bands above sep
    bands=[];s=None
    for y in range(int(60*S),sep-2):
        if rows[y] and s is None:s=y
        if not rows[y] and s is not None:
            if y-s>8*S*0.6:bands.append((s,y))
            s=None
    last=bands[-1][1] if bands else None
    return sep/S,(last/S if last else None),len(bands)
for p in range(14,54):
    k=p-14+1
    fw=sorted(glob.glob('/tmp/r1/w-*.pgm'))[k-1];fc=sorted(glob.glob('/tmp/r1/c-*.pgm'))[k-1]
    iw,ic=info(fw),info(fc)
    print(p,'W',iw and tuple(round(x,1) if x else x for x in iw[:2])+(iw[2],),'C',ic and tuple(round(x,1) if x else x for x in ic[:2])+(ic[2],))
