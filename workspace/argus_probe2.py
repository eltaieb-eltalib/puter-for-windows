# -*- coding: utf-8 -*-
"""Call get_overview on the Argus MCP server over stdio."""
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
read()  # init result

send({"jsonrpc": "2.0", "method": "notifications/initialized"})
send({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
      "params": {"name": "get_overview", "arguments": {}}})
resp = json.loads(read())
content = resp.get("result", {}).get("content", [])
for c in content:
    print(c.get("text", "")[:2500])

p.stdin.close()
p.terminate()
