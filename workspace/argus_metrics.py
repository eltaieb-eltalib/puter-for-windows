# -*- coding: utf-8 -*-
"""List the metrics Argus recorded in its history window."""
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
    return parts[0].get("text", "") if parts else json.dumps(resp)

send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
    "protocolVersion": "2024-11-05", "capabilities": {},
    "clientInfo": {"name": "probe", "version": "0.1"}}})
read()
send({"jsonrpc": "2.0", "method": "notifications/initialized"})

RANGE = {"from": "2026-12-15T17:47:31+02:00", "to": "2026-12-15T19:29:00+02:00"}
print(call(2, "list_history_metrics", RANGE))

p.stdin.close()
p.terminate()
