# -*- coding: utf-8 -*-
"""Build a self-contained HTML dashboard of SVG charts from argus_series.json."""
import json
from datetime import datetime

with open("argus_series.json", encoding="utf-8") as f:
    d = json.load(f)

at = [datetime.fromisoformat(t) for t in d["at"]]
t0 = at[0].timestamp()
span = max(at[-1].timestamp() - t0, 1)

CHARTS = [
    ("cpu", "CPU usage", "%", 1, "#3b82f6"),
    ("cpuKernel", "CPU kernel time", "%", 1, "#8b5cf6"),
    ("commitUsed", "RAM committed", "GiB", 1 / (1024**3), "#10b981"),
    ("battery", "Battery", "%", 1, "#f59e0b"),
    ("nic.953af9cd978b4318925df78df9a37ffa.receive", "Network receive", "KB/s", 1/1024, "#06b6d4"),
    ("nic.953af9cd978b4318925df78df9a37ffa.send", "Network send", "KB/s", 1/1024, "#ef4444"),
]

W, H, PAD = 900, 180, 36

def chart(key, title, unit, scale, color):
    s = d["series"].get(key)
    if not s:
        return f"<p>{title}: no data</p>"
    vals = [(v * scale) if v is not None else None for v in s["mean"]]
    mx = max((v for v in vals if v is not None), default=1) or 1
    pts = []
    for t, v in zip(at, vals):
        if v is None:
            continue
        x = PAD + (t.timestamp() - t0) / span * (W - 2 * PAD)
        y = H - PAD - v / mx * (H - 2 * PAD)
        pts.append(f"{x:.1f},{y:.1f}")
    poly = " ".join(pts)
    avg = sum(v for v in vals if v is not None) / max(len([v for v in vals if v is not None]), 1)
    return f"""
<div class="card">
  <h3>{title} <span class="unit">({unit})</span></h3>
  <svg viewBox="0 0 {W} {H}" xmlns="http://www.w3.org/2000/svg">
    <rect x="0" y="0" width="{W}" height="{H}" fill="#111827"/>
    <line x1="{PAD}" y1="{H-PAD}" x2="{W-PAD}" y2="{H-PAD}" stroke="#374151"/>
    <line x1="{PAD}" y1="{PAD}" x2="{PAD}" y2="{H-PAD}" stroke="#374151"/>
    <text x="{PAD-6}" y="{PAD+6}" fill="#9ca3af" font-size="11" text-anchor="end">{mx:.0f}</text>
    <text x="{PAD-6}" y="{H-PAD}" fill="#9ca3af" font-size="11" text-anchor="end">0</text>
    <text x="{W-PAD}" y="{H-PAD+16}" fill="#9ca3af" font-size="11" text-anchor="end">{at[-1]:%H:%M}</text>
    <text x="{PAD}" y="{H-PAD+16}" fill="#9ca3af" font-size="11">{at[0]:%H:%M}</text>
    <polyline points="{poly}" fill="none" stroke="{color}" stroke-width="1.6"/>
  </svg>
  <p class="stat">average <b>{avg:.1f}</b> {unit} &nbsp;·&nbsp; max <b>{mx:.1f}</b> {unit}</p>
</div>"""

gaps = "".join(
    f"<li>{g['from'][11:16]} → {g['to'][11:16]} ({g['reason']})</li>" for g in d.get("gaps", [])
)

html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Argus history charts</title>
<style>
 body{{font-family:Segoe UI,sans-serif;background:#0b1120;color:#e5e7eb;margin:24px}}
 h1{{font-size:20px}} h3{{margin:0 0 8px;font-size:14px}} .unit{{color:#9ca3af;font-weight:400}}
 .card{{background:#111827;border:1px solid #1f2937;border-radius:10px;padding:14px;margin:14px 0;max-width:930px}}
 svg{{width:100%;height:auto;display:block}} .stat{{color:#9ca3af;font-size:12px;margin:8px 0 0}}
 ul{{color:#9ca3af;font-size:13px}}
</style></head><body>
<h1>Argus history · {at[0]:%Y-%m-%d %H:%M} → {at[-1]:%H:%M} · 1-minute buckets</h1>
{''.join(chart(*c) for c in CHARTS)}
<div class="card"><h3>Recording gaps</h3><ul>{gaps}</ul></div>
</body></html>
"""

with open("argus_charts.html", "w", encoding="utf-8") as f:
    f.write(html)
print("written argus_charts.html", len(html), "bytes")
