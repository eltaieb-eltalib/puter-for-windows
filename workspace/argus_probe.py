# -*- coding: utf-8 -*-
"""Probe the Argus MCP server over stdio: initialize, then list its tools."""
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
print("INIT:", read())

send({"jsonrpc": "2.0", "method": "notifications/initialized"})

send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
tools = json.loads(read())
ts = tools["result"]["tools"]
print(f"\nTOOLS ({len(ts)}):")
for t in ts:
    print("-", t["name"], "|", t["description"][:80].replace("\n", " "))

p.stdin.close()
p.terminate()
