import sys,subprocess,numpy as np
from PIL import Image
sys.path.insert(0,'/home/sandbox/WordCraft-Word-Fidelity-Arabic/tools')
from line_match import lines
D=300
def page_img(pdf,p):
    subprocess.run(['pdftoppm','-r',str(D),'-gray','-f',str(p),'-l',str(p),pdf,'/tmp/gp'],stderr=subprocess.DEVNULL)
    import glob;f=sorted(glob.glob('/tmp/gp-*.pgm'))[-1];a=np.array(Image.open(f))<150;import os;os.remove(f);return a
def words(a,y0,y1):
    prof=a[y0:y1].sum(0)>0;xs=np.where(prof)[0]
    ws=[];s=xs[0];prev=xs[0]
    for x in xs[1:]:
        if x-prev>D*0.045: ws.append((s,prev));s=x   # gap > 0.045in = 3.2pt
        prev=x
    ws.append((s,prev));return ws
Wl=lines('/home/sandbox/ref/word.pdf','w');Cl=lines('/home/sandbox/wc10.pdf','c')
out=[]
for p in (3,4,11,14,15,17,20,27,30):
    W=[l for l in Wl if l[0]==p and l[2]>140 and l[3]>700];C=[l for l in Cl if l[0]==p and l[2]>140 and l[3]>700]
    aw=page_img('/home/sandbox/ref/word.pdf',p);ac=page_img('/home/sandbox/wc10.pdf',p)
    for a in W:
        for b in C:
            if abs(a[1]-b[1])<4 and abs((a[3]-a[2])-(b[3]-b[2]))<12:
                y=lambda t:int(t*D/72)
                ww=words(aw,y(a[1]),y(a[1])+int(14*D/72));wc=words(ac,y(b[1]),y(b[1])+int(14*D/72))
                if len(ww)==len(wc) and len(ww)>3:
                    gw=[ww[i+1][0]-ww[i][1] for i in range(len(ww)-1)]  # RTL: gap between consecutive words
                    gc=[wc[i+1][0]-wc[i][1] for i in range(len(wc)-1)]
                    wdw=[w[1]-w[0] for w in ww];wdc=[w[1]-w[0] for w in wc]
                    out.append((p,len(ww),np.mean(gw)*72/D,np.mean(gc)*72/D,np.mean(np.array(wdc)-np.array(wdw))*72/D,sum(wdw)*72/D,sum(wdc)*72/D))
                break
for o in out: print('p%d words %d gap(pt) W %.2f C %.2f  mean word width diff(C-W) %.3f  total word width W %.1f C %.1f'%o)
if out:
    print('mean gap W %.2f C %.2f; mean word diff %.3f pt'%(np.mean([o[2] for o in out]),np.mean([o[3] for o in out]),np.mean([o[4] for o in out])))
