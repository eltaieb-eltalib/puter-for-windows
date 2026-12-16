"""Per-page text line extents (left x, right x in pt) from a PDF, by raster bands. Usage: line_extents.py ref.pdf wc.pdf first last"""
import sys,subprocess,glob,os
import numpy as np
from PIL import Image
S=100/72
def page_lines(f):
    a=np.array(Image.open(f))<150
    rows=a[:, :].sum(1)>0
    out=[];s=None
    for y in range(a.shape[0]):
        if rows[y] and s is None:s=y
        if (not rows[y]) and s is not None:
            if y-s>=6: 
                xs=np.where(a[s:y].any(0))[0]
                out.append((round(s/S,1),round(xs[0]/S,1),round(xs[-1]/S,1)))
            s=None
    return out
def render(pdf,tag,a,b):
    d=f'/tmp/le_{tag}';os.makedirs(d,exist_ok=True)
    for f in glob.glob(d+'/*'):os.remove(f)
    subprocess.run(['pdftoppm','-r','100','-f',str(a),'-l',str(b),'-gray',pdf,d+'/p'],stderr=subprocess.DEVNULL)
    return [page_lines(f) for f in sorted(glob.glob(d+'/p-*.pgm'))]
if __name__=='__main__':
    ref,wc,a,b=sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4])
    R=render(ref,'r',a,b);C=render(wc,'c',a,b)
    for i,(r,c) in enumerate(zip(R,C)):
        p=a+i
        n=min(len(r),len(c));bad=[j for j in range(n) if abs(r[j][1]-c[j][1])>6 or abs(r[j][2]-c[j][2])>6 or abs(r[j][0]-c[j][0])>4]
        print(p,'lines W',len(r),'C',len(c),'first diff line',bad[:1],'ndiff',len(bad))
