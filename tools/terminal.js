import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { checkCommandRules } from '../security/command-rules.js';
import { commandMayMutate, protectPathsFromCommand } from '../core/checkpoint.js';
import { classifyCommand, sandboxArgv, sandboxAvailable, sandboxEnv, scrubEnv } from '../core/sandbox.js';
import { loadUiSettings } from '../core/ui-settings.js';
import { display, requireApproval, resolvePath } from './helpers.js';

// Defence in depth, NOT a sandbox: a few catastrophic patterns are refused outright,
// before the user is even asked. Everything else still needs explicit approval.
const BLOCKED = [
  [/\bformat(\.com)?\s+[a-z]:/i, 'disk format'],
  [/\bdiskpart\b/i, 'diskpart'],
  [/\b(shutdown|poweroff|reboot)\b/i, 'shutdown/reboot'],
  [/\b(bcdedit|vssadmin|cipher\s+\/w)\b/i, 'system/boot/backup tampering'],
  [/\breg(\.exe)?\s+(delete|add|import)\b/i, 'registry modification'],
  [/\brm\s+(-\w*\s+)*-\w*[rf]\w*\s+(-\w+\s+)*(\/|~|\$HOME|\*)(\s|$)/i, 'recursive delete of root/home'],
  [/\b(del|erase)\b[^\n]*\s\/[sq][^\n]*\s[a-z]:\\?(\s|$)/i, 'delete of a whole drive'],
  [/\b(rd|rmdir)\b[^\n]*\s\/s[^\n]*\s[a-z]:\\?(\s|$)/i, 'delete of a whole drive'],
  [/remove-item[^\n]*-recurse[^\n]*\s[a-z]:\\?(\s|$)/i, 'delete of a whole drive'],
  [/(curl|wget|iwr|invoke-webrequest|irm|invoke-restmethod)[^\n|]*\|\s*(sh|bash|iex|invoke-expression|powershell|cmd)\b/i, 'download piped into a shell'],
];

export function findBlockedPattern(command) {
  for (const [re, label] of BLOCKED) if (re.test(command)) return label;
  return null;
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

export function runProcess(file, args, { cwd, shell, timeoutMs, idleMs = 0, signal, maxOutput, env: envOverride } = {}) {
  return new Promise((resolve) => {
    // Provider credentials must never be inherited by shell commands launched
    // by the agent: scrub every key/token/secret-like variable (core/sandbox.js).
    // A caller-supplied env (the sandbox's clean env) is scrubbed the same way.
    const env = scrubEnv(envOverride ?? process.env);

    const child = spawn(file, args, {
      cwd,
      shell,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'], // no stdin: interactive programs fail fast instead of hanging
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;
    let finished = false;
    let reason = null;
    let idleTimer = null;

    const append = (current, chunk) => {
      const next = current + chunk.toString('utf8');
      if (next.length <= maxOutput) return next;
      truncated = true;
      return next.slice(-maxOutput); // keep the tail: errors are usually at the end
    };
    const stop = (why) => {
      timedOut = true;
      reason = why;
      killTree(child);
    };
    // Idle watchdog: a command that prints nothing for a long time is almost certainly stuck
    // (waiting for input, a server that never exits, ...). Any output resets it.
    const bumpIdle = () => {
      if (!idleMs) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stop('idle'), idleMs);
    };
    child.stdout.on('data', (d) => {
      stdout = append(stdout, d);
      bumpIdle();
    });
    child.stderr.on('data', (d) => {
      stderr = append(stderr, d);
      bumpIdle();
    });
    bumpIdle();

    const timer = setTimeout(() => stop('total'), timeoutMs);
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });

    const done = (extra) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ...extra, stdout, stderr, timed_out: timedOut, timeout_reason: reason, output_truncated: truncated });
    };
    child.on('error', (err) => done({ exit_code: null, error: err.message }));
    child.on('close', (code, sig) => done({ exit_code: code, signal: sig }));
  });
}

export function timeoutFor(ctx, requested) {
  const fallback = ctx.settings.limits.commandTimeoutMs;
  const ms = Number.isFinite(requested) && requested > 0 ? requested : fallback;
  return Math.min(ms, 600000);
}

export function idleFor(ctx, requested) {
  const fallback = ctx.settings.limits.commandIdleMs ?? 30000;
  const ms = Number.isFinite(requested) && requested >= 0 ? requested : fallback;
  return Math.min(ms, 600000);
}

/** Effective sandbox settings: the workspace UI setting wins when set, else the app config, else auto/no-net. */
export function sandboxFor(ctx) {
  const ui = loadUiSettings(ctx.guard.root);
  const cfg = ctx.settings?.sandbox ?? {};
  return {
    mode: ui.sandboxMode ?? cfg.mode ?? 'auto',
    allowNet: ui.sandboxAllowNet ?? cfg.allowNet ?? false,
  };
}

/**
 * Decide whether this call runs inside the bubblewrap sandbox.
 * `force` (run_node/run_python: model-written code) sandboxes in auto mode.
 * Returns { sandboxed, note }: note explains a degraded, unsandboxed run
 * when bwrap is missing. In mode 'on' without bwrap we REFUSE instead of
 * running bare — isolation the user demanded must not silently vanish.
 * A cwd outside the workspace cannot be sandboxed (the sandbox only mounts
 * the workspace): in 'on' mode that refuses too; in 'auto' it runs
 * unsandboxed with a note, because full access explicitly allows that cwd.
 */
export function sandboxDecision(ctx, { force = false, command = null, cwd = null } = {}) {
  const sb = sandboxFor(ctx);
  const risky = command === null ? true : classifyCommand(command, { root: ctx.guard.root }).risky;
  const want = sb.mode === 'on' || (sb.mode === 'auto' && (force || risky));
  if (!want) return { sandboxed: false, note: null, sb };
  if (cwd) {
    const rel = path.relative(ctx.guard.root, cwd);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      if (sb.mode === 'on') {
        throw new ToolError('Sandbox is ON, but the working directory is outside the workspace — the sandbox only covers the workspace, so the command was refused rather than run without isolation. Use a cwd inside the workspace, or turn sandboxing off (/sandbox off).');
      }
      return { sandboxed: false, note: 'The working directory is outside the workspace, so this ran unsandboxed — the sandbox only covers the workspace.', sb };
    }
  }
  if (!sandboxAvailable()) {
    if (sb.mode === 'on') {
      throw new ToolError('Sandbox is ON, but bubblewrap (bwrap) is not available on this system — the command was refused rather than run without isolation. Turn sandboxing off (/sandbox off) to run it unisolated.');
    }
    return { sandboxed: false, note: 'Sandbox unavailable on this system (no bwrap): ran with approval + policy checks only, NOT isolated.', sb };
  }
  return { sandboxed: true, note: null, sb };
}

/** Run argv inside the sandbox (bwrap): the workspace is the only writable mount, no home, no network unless allowed. */
export function runSandboxed(ctx, { cmd, cwd, timeoutMs, idleMs, maxOutput }) {
  const sb = sandboxFor(ctx);
  return runProcess('bwrap', sandboxArgv({ workspace: ctx.guard.root, cwd, allowNet: sb.allowNet, cmd }), {
    cwd,
    shell: false,
    timeoutMs,
    idleMs,
    signal: ctx.signal,
    maxOutput,
    env: sandboxEnv(),
  });
}

export function summarize(res) {
  if (res.timed_out) return res.timeout_reason === 'idle' ? 'timed out (no output for too long)' : 'timed out';
  if (res.error) return `failed to start: ${res.error}`;
  return `exit code ${res.exit_code}`;
}

/** Final result for the model: always includes stdout/stderr (even partial) so it can decide the next step. */
export function finish(res) {
  const out = { ...res, success: res.exit_code === 0, summary: summarize(res) };
  if (res.timed_out) {
    out.note =
      res.timeout_reason === 'idle'
        ? 'The command was cancelled because it printed nothing for too long (it may be waiting for input or running a server). Output captured so far is included. Do not retry it unchanged: use a non-interactive/bounded variant, or raise idle_timeout_ms only if it is really silent but working.'
        : 'The command was cancelled because it exceeded its time limit. Output captured so far is included. Do not retry it unchanged: use a faster/bounded variant, or raise timeout_ms only if the work really needs it.';
  }
  return out;
}

const TIMEOUT_DESC = 'Hard limit in ms: expected time + margin (checks 10000-20000, installs/builds 120000-300000; max 600000).';
const IDLE_DESC = 'Kill after this many ms with no output (default 30000; 0 = off).';
const CWD_DESC = 'Working dir (workspace-relative or absolute). Default: workspace.';

// Windows default shell for run_command: PowerShell with UTF-8 output so Arabic
// prints correctly. PowerShell 5.1 has no && / ||, so those go to cmd.exe.
const PS_UTF8 = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ";
export function shellInvocation(command, { shell, platform = process.platform } = {}) {
  if (platform !== 'win32') return { cmd: ['sh', '-c', command], shell: false };
  const wanted = shell === 'cmd' || shell === 'powershell' ? shell : null;
  const useCmd = wanted === 'cmd' || (!wanted && /&&|\|\|/.test(command));
  if (useCmd) return { cmd: ['cmd', '/d', '/s', '/c', command], shell: false };
  return { cmd: ['powershell', '-NoProfile', '-NonInteractive', '-Command', PS_UTF8 + command], shell: false };
}

const runCommandTool = {
  name: 'run_command',
  description:
    'Run a shell command; returns exit_code/stdout/stderr. Windows: PowerShell (UTF-8) by default, cmd.exe when the command uses && or || or shell="cmd" (shell option: powershell | cmd). Elsewhere: sh. The user sees and approves the exact command. No stdin: never start servers, watchers or interactive programs. Risky commands (deletes, installs, downloads, anything touching home or outside the workspace) run isolated in a bubblewrap sandbox: workspace-only, no network, no home access — unless sandboxing is off. Safe commands run as before.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The full command line.' },
      cwd: { type: 'string', description: CWD_DESC },
      timeout_ms: { type: 'integer', description: TIMEOUT_DESC },
      idle_timeout_ms: { type: 'integer', description: IDLE_DESC },
      shell: { type: 'string', enum: ['powershell', 'cmd'], description: 'Windows shell to use (default: powershell with UTF-8; cmd is used automatically for && / || commands). Ignored elsewhere.' },
    },
    required: ['command'],
  },
  async execute({ command, cwd = '.', timeout_ms, idle_timeout_ms, shell }, ctx) {
    const blocked = findBlockedPattern(command);
    if (blocked) throw new ToolError(`Command refused by the safety policy (${blocked}).`);
    const dir = await resolvePath(ctx, cwd, 'run a command in');
    const rule = checkCommandRules(command, ctx.settings.rules);
    if (rule === 'deny') throw new ToolError('Command refused: it matches a deny rule in settings.rules.denyCommands. Use another approach.');
    // Sandbox decision first: it decides how the command runs, and the
    // approval card shows it — so the user approves the isolated run, not
    // just the text. (Mode 'on' without bwrap refuses here, before approval.)
    const decision = sandboxDecision(ctx, { command, cwd: dir });
    const approvalText = decision.sandboxed
      ? `Run command in ${display(ctx, dir)} — SANDBOXED (workspace-only, no network, no home access):\n    ${command}`
      : `Run command in ${display(ctx, dir)}:\n    ${command}`;
    if (rule !== 'allow') await requireApproval(ctx, 'runCommand', approvalText);
    // Shell commands bypass the file tools, so their writes are NOT protected
    // by default: snapshot the files the command names first, so a `rm`/`sed`
    // through the shell can still be undone. Best effort, never blocks the run.
    if (ctx.checkpoint && commandMayMutate(command)) {
      try {
        await protectPathsFromCommand(ctx.checkpoint, command, ctx.guard.root);
      } catch {
        /* best effort */
      }
    }
    const opts = {
      cwd: dir,
      timeoutMs: timeoutFor(ctx, timeout_ms),
      idleMs: idleFor(ctx, idle_timeout_ms),
      signal: ctx.signal,
      maxOutput: ctx.settings.limits.maxCommandOutputChars,
    };
    const inv = shellInvocation(command, { shell });
    const res = decision.sandboxed
      ? await runSandboxed(ctx, { cmd: ['sh', '-c', command], ...opts })
      : await runProcess(inv.cmd[0], inv.cmd.slice(1), { ...opts, shell: inv.shell });
    const out = finish(res);
    if (decision.sandboxed) out.sandboxed = true;
    if (decision.note) out.sandboxNote = decision.note;
    return out;
  },
};

const runNodeTool = {
  name: 'run_node',
  description:
    'Run a JavaScript file with Node.js (no shell); returns its output. Needs user approval. Runs isolated in the sandbox (workspace-only, no network, no home access) unless sandboxing is off.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: 'Script path, relative to the workspace root.' },
      args: { type: 'array', items: { type: 'string' }, description: 'CLI arguments.' },
      cwd: { type: 'string', description: CWD_DESC },
      timeout_ms: { type: 'integer', description: TIMEOUT_DESC },
      idle_timeout_ms: { type: 'integer', description: IDLE_DESC },
    },
    required: ['file'],
  },
  async execute({ file, args = [], cwd, timeout_ms, idle_timeout_ms }, ctx) {
    if (!args.every((a) => typeof a === 'string')) throw new ToolError('args must be an array of strings.');
    const abs = await resolvePath(ctx, file, 'run a script at');
    const workDir = cwd ? await resolvePath(ctx, cwd, 'run a script in') : ctx.guard.root;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile()) throw new ToolError(`"${file}" is not a file.`);
    } catch (err) {
      if (err.code === 'ENOENT') throw new ToolError(`Script not found: ${file}`);
      throw err;
    }
    await requireApproval(
      ctx,
      'runCommand',
      `Run Node.js script: node ${display(ctx, abs)}${args.length ? ` ${args.join(' ')}` : ''}`,
    );
    // Model-written code always runs sandboxed in auto mode (force: true).
    const decision = sandboxDecision(ctx, { force: true, cwd: workDir });
    const opts = {
      cwd: workDir,
      timeoutMs: timeoutFor(ctx, timeout_ms),
      idleMs: idleFor(ctx, idle_timeout_ms),
      signal: ctx.signal,
      maxOutput: ctx.settings.limits.maxCommandOutputChars,
    };
    const res = decision.sandboxed
      ? await runSandboxed(ctx, { cmd: [process.execPath, abs, ...args], ...opts })
      : await runProcess(process.execPath, [abs, ...args], { ...opts, shell: false });
    const out = finish(res);
    if (decision.sandboxed) out.sandboxed = true;
    if (decision.note) out.sandboxNote = decision.note;
    return out;
  },
};


const PY_CANDIDATES = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];

const runPythonTool = {
  name: 'run_python',
  description:
    'Run a Python script (no shell); returns its output. Good for data work, parsing and calculations. Create the script first. Needs user approval. Runs isolated in the sandbox (workspace-only, no network, no home access) unless sandboxing is off.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: 'Script path, relative to the workspace root.' },
      args: { type: 'array', items: { type: 'string' }, description: 'CLI arguments.' },
      cwd: { type: 'string', description: CWD_DESC },
      timeout_ms: { type: 'integer', description: TIMEOUT_DESC },
      idle_timeout_ms: { type: 'integer', description: IDLE_DESC },
    },
    required: ['file'],
  },
  async execute({ file, args = [], cwd, timeout_ms, idle_timeout_ms }, ctx) {
    if (!args.every((a) => typeof a === 'string')) throw new ToolError('args must be an array of strings.');
    const abs = await resolvePath(ctx, file, 'run a script at');
    const workDir = cwd ? await resolvePath(ctx, cwd, 'run a script in') : ctx.guard.root;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile()) throw new ToolError(`"${file}" is not a file.`);
    } catch (err) {
      if (err.code === 'ENOENT') throw new ToolError(`Script not found: ${file}`);
      throw err;
    }
    await requireApproval(
      ctx,
      'runCommand',
      `Run Python script: python ${display(ctx, abs)}${args.length ? ` ${args.join(' ')}` : ''}`,
    );
    // Model-written code always runs sandboxed in auto mode (force: true).
    const decision = sandboxDecision(ctx, { force: true, cwd: workDir });
    const opts = {
      cwd: workDir,
      timeoutMs: timeoutFor(ctx, timeout_ms),
      idleMs: idleFor(ctx, idle_timeout_ms),
      signal: ctx.signal,
      maxOutput: ctx.settings.limits.maxCommandOutputChars,
    };
    let res;
    if (decision.sandboxed) {
      // Inside the sandbox only /usr/bin/python3 is guaranteed; the
      // candidates loop runs on the host, where 'python' may exist instead.
      res = await runSandboxed(ctx, { cmd: ['python3', abs, ...args], ...opts });
    } else {
      for (const exe of PY_CANDIDATES) {
        res = await runProcess(exe, [abs, ...args], { ...opts, shell: false });
        if (!(res.error && /ENOENT/.test(res.error))) break; // interpreter exists (or failed for another reason)
      }
    }
    if (res.error && /ENOENT/.test(res.error)) {
      throw new ToolError('Python is not installed or not on PATH. Use run_node / run_command with Node.js instead.');
    }
    const out = finish(res);
    if (decision.sandboxed) out.sandboxed = true;
    if (decision.note) out.sandboxNote = decision.note;
    return out;
  },
};

export const terminalTools = [runCommandTool, runNodeTool, runPythonTool];

