import sys,subprocess,glob,os,importlib.util
src=open('tools/footnote_page_lines.py').read().split("for p in range(14,54):")[0]
exec(src)
def render(pdf,tag):
    os.makedirs(f'/tmp/sc_{tag}',exist_ok=True)
    for f in glob.glob(f'/tmp/sc_{tag}/*'): os.remove(f)
    subprocess.run(['pdftoppm','-r','100','-f','14','-l','53','-gray',pdf,f'/tmp/sc_{tag}/p'],stderr=subprocess.DEVNULL)
    fs=sorted(glob.glob(f'/tmp/sc_{tag}/p-*.pgm'));return {14+i:info(f) for i,f in enumerate(fs)}
W=render('/home/sandbox/ref/word.pdf','w')
for pdf in sys.argv[1:]:
    C=render(pdf,'c');ok=[];bad=[]
    for p in range(14,54):
        a,b=W[p],C[p]
        if a is None and b is None: continue
        if a and b and a[2]==b[2] and abs(a[1]-b[1])<4: ok.append(p)
        else: bad.append(p)
    print(os.path.basename(pdf),'match',len(ok),'mismatch',len(bad),bad)
