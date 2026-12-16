import socket,sys,time
from PIL import Image
s=socket.socket(socket.AF_UNIX);s.connect('/tmp/mon.sock');s.settimeout(1);time.sleep(.2)
def cmd(c,w=0.4):
    s.send((c+'\n').encode());time.sleep(w)
    try: s.recv(9000)
    except: pass
sp={'"':'shift-apostrophe',' ':'spc','\\':'backslash',':':'shift-semicolon','.':'dot','/':'slash','-':'minus','_':'shift-minus',',':'comma','(':'shift-9',')':'shift-0','=':'equal','&':'shift-7','<':'shift-comma','>':'shift-dot','|':'shift-backslash','+':'shift-equal','*':'shift-8',';':'semicolon'}
def typ(t):
    for ch in t:
        if ch in sp: k=sp[ch]
        elif ch.isupper(): k='shift-'+ch.lower()
        else: k=ch
        cmd('sendkey '+k,0.15)
def shot(n):
    cmd('screendump /tmp/%s.ppm'%n,1.5); Image.open('/tmp/%s.ppm'%n).save('/downloads/%s.png'%n)
for a in sys.argv[1:]:
    if a.startswith('T:'): typ(a[2:])
    elif a.startswith('S:'): shot(a[2:])
    elif a.startswith('W:'): time.sleep(float(a[2:]))
    elif a=='ret': cmd('sendkey ret',0.3)
    else: cmd('sendkey '+a,0.3)
