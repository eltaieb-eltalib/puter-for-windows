// Doctor: a full-installation health check (/doctor).
//
// One function, runDoctor(), inspects everything a puter-agent install needs
// and returns a plain report: { summary: { ok, warn, fail }, checks: [{ id,
// name, status: 'ok'|'warn'|'fail', detail, fix? }] }. It never throws — a
// check that crashes is reported as a failure, not hidden. Nothing here reads
// or prints a secret: provider keys are checked for presence only, by name.
//
// Checks: Node version (package.json engines: >=20.3.0), at least one model
// provider configured, every registered tool's definition + requirements
// (reuses core/tool-health.js, the same check behind /health), the external
// programs the agent actually depends on, installed fonts (fc-list), free
// disk space in the workspace, workspace writability, loadable skills, the
// sandbox engine, and configured MCP servers.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { binaryOnPath, checkTools, summarizeHealth } from './tool-health.js';
import { sandboxAvailable, sandboxSpec } from './sandbox.js';
import { discoverSkills, disabledSkillNames } from './skills.js';
import { PROVIDER_NAMES, envKeyFor } from '../providers/provider-manager.js';

const MIN_NODE = [20, 3, 0];

/** External programs the agent genuinely depends on (binary, why it matters, how to fix it). */
export const EXTERNAL_TOOLS = [
  { bin: 'git', why: 'version control, worktrees, PR automation', fix: 'Install git (https://git-scm.com/downloads).' },
  { bin: 'python3', why: 'helper scripts (TOC refresh, probes)', fix: 'Install Python 3 (https://www.python.org/downloads/).' },
  { bin: 'soffice', why: 'DOCX to PDF export (LibreOffice)', fix: 'Install LibreOffice (https://www.libreoffice.org/download/).' },
  { bin: 'pdftotext', why: 'verifying exported PDFs', fix: 'Install poppler-utils (apt install poppler-utils).' },
  { bin: 'tesseract', why: 'reading text on screen (screen_observe OCR)', fix: 'Install Tesseract with Arabic data (apt install tesseract-ocr tesseract-ocr-ara).' },
  { bin: 'bwrap', why: 'sandbox isolation for risky commands', fix: 'Install bubblewrap (apt install bubblewrap); without it the sandbox degrades to policy + approval.' },
  { bin: 'fc-list', why: 'checking installed fonts', fix: 'Install fontconfig (apt install fontconfig).' },
];

const GB = 1024 * 1024 * 1024;

function nodeCheck() {
  const parts = process.version.replace(/^v/, '').split('.').map(Number);
  const ok = parts[0] > MIN_NODE[0] || (parts[0] === MIN_NODE[0] && (parts[1] > MIN_NODE[1] || (parts[1] === MIN_NODE[1] && parts[2] >= MIN_NODE[2])));
  return {
    id: 'node', name: 'Node.js',
    status: ok ? 'ok' : 'fail',
    detail: `${process.version} (needs >= ${MIN_NODE.join('.')})`,
    ...(ok ? {} : { fix: 'Install Node.js 20.3 or newer (https://nodejs.org/).' }),
  };
}

function providersCheck(env) {
  const configured = [];
  for (const name of PROVIDER_NAMES) {
    const key = envKeyFor(name);
    if (key === null) {
      if (name === 'puter' && env.PUTER_AUTH_TOKEN) configured.push('puter');
      continue;
    }
    if (typeof env[key] === 'string' && env[key].trim()) configured.push(name);
  }
  if (configured.length) {
    return { id: 'providers', name: 'Model providers', status: 'ok', detail: `configured: ${configured.join(', ')} (keys checked by name only, never read)` };
  }
  return {
    id: 'providers', name: 'Model providers', status: 'warn',
    detail: 'no provider key is set in the environment',
    fix: 'Set one provider key in .env (e.g. GEMINI_API_KEY, OPENAI_API_KEY, SUBQ_API_KEY) or sign in to Puter (PUTER_AUTH_TOKEN).',
  };
}

function toolsCheck(registry) {
  if (!registry) return { id: 'tools', name: 'Agent tools', status: 'warn', detail: 'no tool registry to check' };
  const results = checkTools(registry);
  const s = summarizeHealth(results);
  const bad = results.filter((r) => r.status !== 'ok');
  if (s.missing > 0) {
    return {
      id: 'tools', name: 'Agent tools', status: 'fail',
      detail: `${s.total} tools — ${s.ok} ok, ${s.degraded} degraded, ${s.missing} missing: ${bad.filter((r) => r.status === 'missing').slice(0, 5).map((r) => r.name).join(', ')}`,
      fix: 'A tool definition is incomplete (no name, description or execute). Reinstall or update puter-agent.',
    };
  }
  if (s.degraded > 0) {
    return {
      id: 'tools', name: 'Agent tools', status: 'warn',
      detail: `${s.total} tools — ${s.ok} ok, ${s.degraded} degraded: ${bad.slice(0, 5).map((r) => `${r.name} (${r.reason})`).join('; ')}`,
      fix: 'Degraded tools still work where their requirement is not needed; install what is missing for full function.',
    };
  }
  return { id: 'tools', name: 'Agent tools', status: 'ok', detail: `${s.total} tools, all defined with their requirements present` };
}

function externalCheck() {
  const missing = EXTERNAL_TOOLS.filter((t) => !binaryOnPath(t.bin));
  if (!missing.length) return { id: 'external', name: 'External programs', status: 'ok', detail: `${EXTERNAL_TOOLS.map((t) => t.bin).join(', ')} — all present` };
  return {
    id: 'external', name: 'External programs', status: 'warn',
    detail: `missing: ${missing.map((t) => `${t.bin} (${t.why})`).join('; ')}`,
    fix: missing.map((t) => `${t.bin}: ${t.fix}`).join(' '),
  };
}

function fontsCheck() {
  if (!binaryOnPath('fc-list')) return { id: 'fonts', name: 'Fonts', status: 'warn', detail: 'fc-list is not installed, so installed fonts cannot be checked', fix: 'Install fontconfig (apt install fontconfig).' };
  let count = 0;
  try {
    const r = spawnSync('fc-list', [], { encoding: 'utf8', timeout: 15000 });
    count = r.status === 0 ? r.stdout.split('\n').filter((l) => l.trim()).length : 0;
  } catch {
    count = 0;
  }
  if (count === 0) return { id: 'fonts', name: 'Fonts', status: 'warn', detail: 'fontconfig reports no installed fonts', fix: 'Install at least one font family (e.g. fonts-noto, or the thesis fonts in ~/workspace/fonts/).' };
  return { id: 'fonts', name: 'Fonts', status: 'ok', detail: `${count} font faces reported by fc-list` };
}

/** Pure thresholds for the disk check (unit-tested): <100 MB fail, <1 GB warn, else ok. */
export function diskStatusForFreeBytes(free) {
  if (free < 100 * 1024 * 1024) return 'fail';
  if (free < GB) return 'warn';
  return 'ok';
}

function diskCheck(workspace) {
  try {
    const st = fs.statfsSync(workspace);
    const free = st.bfree * st.bsize;
    const gb = (free / GB).toFixed(1);
    const status = diskStatusForFreeBytes(free);
    if (status === 'fail') return { id: 'disk', name: 'Disk space', status, detail: `only ${gb} GB free in the workspace`, fix: 'Free disk space before running large jobs.' };
    if (status === 'warn') return { id: 'disk', name: 'Disk space', status, detail: `${gb} GB free in the workspace`, fix: 'Free some disk space soon.' };
    return { id: 'disk', name: 'Disk space', status, detail: `${gb} GB free in the workspace` };
  } catch (err) {
    return { id: 'disk', name: 'Disk space', status: 'warn', detail: `could not measure free space: ${err.message}` };
  }
}

function workspaceCheck(workspace) {
  if (!workspace) return { id: 'workspace', name: 'Workspace', status: 'fail', detail: 'no workspace is configured', fix: 'Start the agent with a workspace folder.' };
  try {
    fs.accessSync(workspace, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return { id: 'workspace', name: 'Workspace', status: 'fail', detail: `${workspace} is missing or not writable`, fix: 'Point the agent at an existing, writable folder.' };
  }
  return { id: 'workspace', name: 'Workspace', status: 'ok', detail: `${workspace} — readable and writable` };
}

function skillsCheck(workspace) {
  try {
    const skills = discoverSkills({ workspace });
    const disabled = disabledSkillNames(workspace);
    if (!skills.length) return { id: 'skills', name: 'Skills', status: 'warn', detail: 'no skills found (bundled or workspace)', fix: 'Check that the skills/ folder next to the repo is intact.' };
    return { id: 'skills', name: 'Skills', status: 'ok', detail: `${skills.length} skill(s)${disabled.size ? `, ${disabled.size} disabled` : ''}: ${skills.map((s) => s.name).join(', ')}` };
  } catch (err) {
    return { id: 'skills', name: 'Skills', status: 'fail', detail: `skill discovery failed: ${err.message}`, fix: 'Check the skills/ folders for a malformed SKILL.md.' };
  }
}

function sandboxCheck() {
  const spec = sandboxSpec();
  if (sandboxAvailable()) return { id: 'sandbox', name: 'Sandbox', status: 'ok', detail: spec.engine };
  return { id: 'sandbox', name: 'Sandbox', status: 'warn', detail: spec.fallback, fix: 'On Linux install bubblewrap (apt install bubblewrap); on Windows/macOS the sandbox is unavailable and risky commands fall back to approval + policy.' };
}

function mcpCheck(settings, registry) {
  const configured = settings?.mcpServers && typeof settings.mcpServers === 'object'
    ? Object.entries(settings.mcpServers).filter(([, c]) => !c?.disabled).map(([n]) => n)
    : [];
  const failed = (registry?.mcpStatus ?? []).filter((s) => !s.ok);
  if (failed.length) {
    return { id: 'mcp', name: 'MCP servers', status: 'warn', detail: `${failed.length} server(s) failed to start: ${failed.map((s) => `${s.name} (${s.error})`).join('; ')}`, fix: 'Check the failing server command in config/settings.json under mcpServers.' };
  }
  if (!configured.length) return { id: 'mcp', name: 'MCP servers', status: 'ok', detail: 'none configured — optional' };
  return { id: 'mcp', name: 'MCP servers', status: 'ok', detail: `${configured.length} configured: ${configured.join(', ')}` };
}

/** Run every check. Never throws; a crashing check is reported as a failure. */
export function runDoctor({ workspace = null, registry = null, settings = null, env = process.env } = {}) {
  const checks = [];
  const run = (fn, ...args) => {
    try {
      checks.push(fn(...args));
    } catch (err) {
      checks.push({ id: 'unknown', name: 'Check', status: 'fail', detail: `check crashed: ${err?.message ?? err}` });
    }
  };
  run(nodeCheck);
  run(providersCheck, env);
  run(toolsCheck, registry);
  run(externalCheck);
  run(fontsCheck);
  run(diskCheck, workspace);
  run(workspaceCheck, workspace);
  run(skillsCheck, workspace);
  run(sandboxCheck);
  run(mcpCheck, settings, registry);
  const summary = { ok: 0, warn: 0, fail: 0, total: checks.length };
  for (const c of checks) summary[c.status] += 1;
  return { generatedAt: new Date().toISOString(), workspace, summary, checks };
}

/** Plain-text report for the terminal (and /api/command). */
export function formatDoctorReport(result) {
  const mark = { ok: '✓', warn: '!', fail: '✗' };
  const lines = [`Doctor: ${result.summary.ok} ok, ${result.summary.warn} warnings, ${result.summary.fail} failures (of ${result.summary.total} checks)`];
  for (const c of result.checks) {
    lines.push(`  ${mark[c.status]} ${c.name} — ${c.detail}`);
    if (c.fix) lines.push(`      fix: ${c.fix}`);
  }
  if (result.summary.fail > 0) lines.push('Fix the failures above before relying on the agent for real work.');
  else if (result.summary.warn > 0) lines.push('Warnings only — the agent works, with the limits noted above.');
  else lines.push('Everything checks out.');
  return lines.join('\n');
}
