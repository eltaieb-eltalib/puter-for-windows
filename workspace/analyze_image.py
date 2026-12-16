from PIL import Image
from collections import Counter
import colorsys, sys

path = sys.argv[1] if len(sys.argv) > 1 else r"F:\puter agent for windows\workspace\aas.jfif"
orig = Image.open(path)
print("size:", orig.size, "mode:", orig.mode)
img = orig.convert("RGB")
img.thumbnail((160, 160))
px = list(img.getdata())
c = Counter((r // 32 * 32, g // 32 * 32, b // 32 * 32) for r, g, b in px)
print("top colors (quantized RGB, share):")
for col, n in c.most_common(8):
    print(f"  {col}: {100 * n / len(px):.1f}%")
brs = [(r + g + b) / 3 for r, g, b in px]
print("mean brightness:", round(sum(brs) / len(brs), 1))
sat = [colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)[1] for r, g, b in px]
print("mean saturation:", round(sum(sat) / len(sat), 2))
# rough vertical split description: average brightness per band
w, h = img.size
bands = 8
for i in range(bands):
    y0, y1 = i * h // bands, (i + 1) * h // bands
    band = list(img.crop((0, y0, w, y1)).getdata())
    b = sum((r + g + b) / 3 for r, g, b in band) / len(band)
    print(f"band {i} (y {y0}-{y1}): brightness {b:.0f}")
