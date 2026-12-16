# -*- coding: utf-8 -*-
"""Fetch Argus history series for key metrics and save them to JSON."""
import subprocess, json

p = subprocess.Popen(
    [r"C:\Program Files\Argus\argus.exe", "--mcp"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
)

def send(obj):
    p.stdin.write((json.dumps(obj) + "\n").encode())
    p.stdin.flush()

def read():
    return p.stdout.readline().decode(errors="replace").strip()

def call(i, name, args):
    send({"jsonrpc": "2.0", "id": i, "method": "tools/call",
          "params": {"name": name, "arguments": args}})
    resp = json.loads(read())
    parts = resp.get("result", {}).get("content", [])
    return json.loads(parts[0].get("text", "{}")) if parts else {}

send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
    "protocolVersion": "2024-11-05", "capabilities": {},
    "clientInfo": {"name": "probe", "version": "0.1"}}})
read()
send({"jsonrpc": "2.0", "method": "notifications/initialized"})

RANGE = {"from": "2026-12-15T17:47:31+02:00", "to": "2026-12-15T19:29:00+02:00",
         "points": 200}
KEYS = ["cpu", "cpuKernel", "commitUsed", "battery",
        "nic.953af9cd978b4318925df78df9a37ffa.receive",
        "nic.953af9cd978b4318925df78df9a37ffa.send"]

data = call(2, "get_history_series", {"keys": KEYS, **RANGE})
with open("argus_series.json", "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=1)

# short summary
series = data.get("series", data)
print("top-level keys:", list(data.keys()))
print(json.dumps(data, ensure_ascii=False)[:1200])

p.stdin.close()
p.terminate()
