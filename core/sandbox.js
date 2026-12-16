// Sandbox: real isolation for risky commands, on top of the existing
// defence-in-depth (blocked catastrophic patterns + approval rules).
//
// What the sandbox IS on this host (Linux): bubblewrap (`bwrap`) user
// namespaces, verified working here — no kernel module, no root needed:
//   - Filesystem: ONLY the workspace is mounted writable. System libraries
//     (/usr, /bin, /lib, /lib64, /opt, /etc) are read-only; the user's home
//     (~/.ssh, ~/.config, browser profiles, other projects) is NOT mounted
//     at all, so a command cannot read or touch it; /proc is not mounted.
//   - Network: OFF by default (--unshare-net: no interface at all). A
//     command that needs the network must run with allowNet, which the user
//     enables explicitly (/sandbox net on) — the model cannot enable it.
//   - Processes: its own PID namespace, fake root inside (uid 0 mapped to
//     the unprivileged user — no real privilege), dies with the parent.
//   - Environment: provider keys/tokens/secrets are scrubbed from the
//     environment of EVERY spawned process (sandboxed or not — see
//     scrubEnv); the sandbox additionally gets a clean HOME=/tmp.
// What it is NOT:
//   - Not available on Windows/macOS (no bwrap there): mode 'auto' degrades
//     to policy + approval there, and says so in the result — it never
//     pretends to isolate. Mode 'on' refuses instead of running bare.
//   - Not a VM: a sandboxed command still shares the host kernel, and it
//     can still use the CPU/disk inside the workspace. It stops credential
//     theft, escapes from the workspace and network exfiltration — not
//     resource abuse (timeouts still apply).
//   - Ordinary work stays fast: mode 'auto' (default) sandboxes ONLY risky
//     commands; reads and safe commands run exactly as before, with zero
//     new friction. run_node/run_python are always sandboxed in auto mode:
//     they run model-written code.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SANDBOX_MODES = ['off', 'auto', 'on'];

let cachedAvailable = null;

/** bwrap present and usable (Linux only). Cached; never throws. */
export function sandboxAvailable() {
  if (cachedAvailable !== null) return cachedAvailable;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    cachedAvailable = false;
    return false;
  }
  try {
    cachedAvailable = spawnSync('bwrap', ['--version'], { stdio: 'ignore' }).status === 0;
  } catch {
    cachedAvailable = false;
  }
  return cachedAvailable;
}

/** Plain-language description of what the sandbox isolates (for /sandbox and docs). */
export function sandboxSpec() {
  return {
    available: sandboxAvailable(),
    engine: 'bubblewrap (bwrap) user namespaces',
    filesystem: 'only the workspace is writable; system paths read-only; home (~/.ssh, ~/.config, other projects) is not mounted; no /proc',
    network: 'off by default; allowNet shares the host network (user-enabled only)',
    environment: 'provider keys/tokens/secrets are never passed to child processes; sandboxed HOME=/tmp',
    processes: 'own PID namespace, fake root (uid 0 mapped to the unprivileged user), dies with the parent',
    limits: 'not a VM: shares the host kernel; CPU/disk inside the workspace are still usable; timeouts still apply',
    fallback: 'no bwrap on this system: auto mode runs with approval + policy checks only and says so; on mode refuses',
  };
}

// ---- Risk classification (for mode 'auto') ----

const RISKY_PATTERNS = [
  [/\b(rm|del|erase|remove-item|rd|rmdir)\b/i, 'deletes files'],
  [/\b(mv|move|cp|copy)\b/i, 'moves/copies files'],
  [/\b(sed|awk|perl)\b/i, 'edits files through a stream editor'],
  [/>>?/, 'redirects output to a file'],
  [/\btee\b/i, 'writes through tee'],
  [/\b(npm|npx|pip3?|yarn|pnpm|apt|apt-get|brew|choco|winget)\s+(i|install|add|update|upgrade)\b/i, 'installs software'],
  [/\b(curl|wget|iwr|invoke-webrequest|aria2c)\b/i, 'downloads from the network'],
  [/\b(ssh|scp|sftp|ftp|nc|netcat)\b/i, 'talks to another machine'],
  [/\b(sudo|runas)\b|\bsu\s/i, 'elevates privileges'],
  [/\bgit\s+(push|clone|fetch|pull)\b/i, 'talks to a remote git host'],
  [/\b(env|printenv)\b/i, 'prints the environment (may contain secrets)'],
  [/(^|[\s"'])(~|\$HOME|%USERPROFILE%|\.ssh|\.config|\.gnupg)/, 'touches the home folder'],
];

/** Absolute paths outside the workspace (POSIX + Windows drive paths). */
function outsidePaths(command, root) {
  const hits = [];
  if (!root) return hits;
  for (const tok of String(command).split(/[\s;&|"']+/).filter(Boolean)) {
    if (/[*?[\]]/.test(tok) || tok.startsWith('-')) continue;
    let abs = null;
    if (path.posix.isAbsolute(tok)) abs = tok;
    else if (/^[a-zA-Z]:[\\/]/.test(tok)) abs = tok;
    if (!abs) continue;
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) hits.push(tok);
  }
  return hits;
}

/**
 * Classify a shell command: { risky, reasons }. Safe = reads and local,
 * well-understood commands (ls, cat, node --check, npm test, git status).
 * Risky = anything that writes, deletes, installs, downloads, reaches the
 * network, touches home, elevates, or names a path outside the workspace.
 */
export function classifyCommand(command, { root } = {}) {
  const reasons = [];
  const text = String(command ?? '');
  for (const [re, label] of RISKY_PATTERNS) if (re.test(text)) reasons.push(label);
  for (const p of outsidePaths(text, root)) reasons.push(`path outside the workspace: ${p}`);
  return { risky: reasons.length > 0, reasons };
}

// ---- Environment scrubbing (applies to EVERY spawned process) ----

const CREDENTIAL_KEY_RE = /(_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PRIVATE_KEY)$/i;
const CREDENTIAL_MID_RE = /_(SECRET|TOKEN|PASSWORD|PASSWD)_/i;
const CREDENTIAL_KEYS = new Set([
  'PUTER_AUTH_TOKEN', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
  'SUBQ_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'HF_TOKEN',
]);

/** A copy of env with anything credential-like removed. Never mutates its input. */
export function scrubEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (CREDENTIAL_KEYS.has(key) || CREDENTIAL_KEY_RE.test(key) || CREDENTIAL_MID_RE.test(key)) delete out[key];
  }
  return out;
}

// ---- bwrap argv ----

/**
 * bwrap arguments for running a command inside the sandbox. `cmd` is the
 * command argv to run inside (e.g. ['sh', '-c', '...'] or [node, file]).
 * The workspace is the only writable mount; /tmp is a fresh empty tmpfs.
 */
export function sandboxArgv({ workspace, cwd, allowNet = false, cmd = [] }) {
  const root = path.resolve(workspace);
  const dir = cwd ? path.resolve(root, cwd) : root;
  const args = [
    '--unshare-user', '--uid', '0', '--gid', '0',
    '--unshare-pid',
    '--die-with-parent',
  ];
  if (!allowNet) args.push('--unshare-net');
  // A missing bind source makes bwrap fail the whole command, so only bind
  // paths that exist on this host (/lib64, /opt may be absent on some systems).
  for (const p of ['/usr', '/bin', '/lib', '/lib64', '/opt', '/etc']) {
    if (fs.existsSync(p)) args.push('--ro-bind', p, p);
  }
  if (allowNet && fs.existsSync('/run/hatch')) args.push('--ro-bind', '/run/hatch', '/run/hatch'); // egress TLS CA bundle
  args.push(
    '--tmpfs', '/tmp',
    '--bind', root, root,
    '--dev', '/dev',
    '--chdir', dir,
    '--',
    ...cmd,
  );
  return args;
}

/** Environment for a sandboxed process: scrubbed, with a clean HOME inside /tmp. */
export function sandboxEnv(env = process.env) {
  return { ...scrubEnv(env), HOME: '/tmp', TMPDIR: '/tmp' };
}
