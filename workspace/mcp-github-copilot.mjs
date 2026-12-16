#!/usr/bin/env node
// stdio bridge -> GitHub Copilot MCP (remote HTTP, OAuth-less: Bearer token).
// puter spawns MCP servers through cmd.exe on Windows, which splits args that
// contain spaces ("Authorization: Bearer <token>"). This bridge spawns
// mcp-remote without a shell so the header stays one argv entry.
//
// Token: set GH_MCP_TOKEN in the environment (env block of the server config
// or the system environment). Never hard-code it here.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const token = process.env.GH_MCP_TOKEN;
if (!token) {
  console.error('mcp-github-copilot: GH_MCP_TOKEN is not set');
  process.exit(1);
}

// Resolve mcp-remote's CLI entry next to this file instead of going through
// npx.cmd (Node 24 on Windows refuses to spawn .cmd files without a shell).
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
let proxy = null;
for (let dir = here; ; dir = path.dirname(dir)) {
  const candidate = path.join(dir, 'node_modules', 'mcp-remote', 'dist', 'proxy.js');
  if (existsSync(candidate)) { proxy = candidate; break; }
  if (path.dirname(dir) === dir) break;
}
if (!proxy) {
  console.error('mcp-github-copilot: mcp-remote is not installed (npm install mcp-remote)');
  process.exit(1);
}

const child = spawn(
  process.execPath,
  [proxy, process.env.MCP_TEST_URL || 'https://api.githubcopilot.com/mcp/', '--header', `Authorization: Bearer ${token}`],
  { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: process.env }
);

process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);

child.on('exit', (code) => process.exit(code ?? 1));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
