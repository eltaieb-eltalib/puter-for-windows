# -*- coding: utf-8 -*-
"""Print the input schemas of Argus history tools."""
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

send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
    "protocolVersion": "2024-11-05", "capabilities": {},
    "clientInfo": {"name": "probe", "version": "0.1"}}})
read()
send({"jsonrpc": "2.0", "method": "notifications/initialized"})
send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
tools = json.loads(read())["result"]["tools"]
for t in tools:
    if "history" in t["name"]:
        print("==", t["name"])
        print(json.dumps(t["inputSchema"], indent=1)[:1800])
        print()

p.stdin.close()
p.terminate()
