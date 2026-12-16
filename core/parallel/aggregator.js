// Result Aggregator (Parallel Engine v1, spec §4.3 steps 4-6, §4.7).
//
// verify -> merge -> aggregate. Every merge is reversible: the main
// workspace is checkpointed (core/checkpoint.js) before any file is copied,
// and rollbackMerge restores exactly that checkpoint.
//
// Two deliberate deviations from the spec text, both forced by the real code:
//   - core/verify.js is a VerifyTracker ("changed code, then run something"
//     nudges); it does not run commands. verifyUnit therefore runs the
//     unit's verifyCommand itself (child_process) and checks the changed
//     files against allowed_paths.
//   - The spec says "run the tests mentioned in success_criteria", but
//     success_criteria are free-text strings, not commands. The only
//     executable test is unit.verifyCommand; without one, verification is
//     the scope check (all changed files inside allowed_paths).

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Checkpoint } from '../checkpoint.js';
import { normalizeAllowedPath } from './contract.js';

const execFileAsync = promisify(execFile);
const VERIFY_TIMEOUT_MS = 120_000;
const TAIL_CHARS = 2000;

const tail = (s) => {
  const t = String(s ?? '');
  return t.length > TAIL_CHARS ? `…${t.slice(-TAIL_CHARS)}` : t;
};

async function git(cwd, args) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message ?? ''),
      code: err.code,
    };
  }
}

/** Parse `git status --porcelain -z` into { changed, deleted } (workspace-relative paths). */
export function parsePorcelainZ(out) {
  const fields = String(out ?? '').split('\0');
  if (fields.length && fields[fields.length - 1] === '') fields.pop();
  const changed = [];
  const deleted = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    if (!file) continue;
    if (xy[0] === 'R' || xy[1] === 'R' || xy[0] === 'C' || xy[1] === 'C') {
      // Rename/copy: the next field is the source path.
      const src = fields[i + 1];
      i++;
      changed.push(file);
      if (src) deleted.push(src);
      continue;
    }
    if (xy.includes('D')) {
      deleted.push(file);
      continue;
    }
    changed.push(file);
  }
  return { changed, deleted };
}

/** Parse `git status --porcelain` (non -z) into a Set of dirty relative paths. */
export function parsePorcelainLines(out) {
  const dirty = new Set();
  for (const line of String(out ?? '').split('\n')) {
    if (line.length < 4) continue;
    const rest = line.slice(3);
    if (!rest) continue;
    // Rename lines look like "old -> new": both sides count as dirty.
    for (const part of rest.split(' -> ')) {
      const p = part.trim().replace(/^"(.*)"$/, '$1');
      if (p) dirty.add(p);
    }
  }
  return dirty;
}

/** True when workspace-relative `rel` is inside one of the unit's allowed_paths. */
export function isWithinAllowed(allowedPaths, rel) {
  const clean = String(rel ?? '').replace(/\\/g, '/');
  if (!clean || clean.startsWith('..') || path.isAbsolute(clean)) return false;
  return (allowedPaths ?? []).some((ap) => {
    const n = normalizeAllowedPath(ap);
    return n !== null && (clean === n || clean.startsWith(`${n}/`));
  });
}

/** Dirty files in a workspace (one entry per file, untracked included). */
export async function listDirtyFiles(workspace) {
  const st = await git(workspace, ['status', '--porcelain', '-uall']);
  if (!st.ok) throw new Error(`git status failed: ${st.stderr || 'unknown error'}`);
  return [...parsePorcelainLines(st.stdout)];
}

async function runVerifyCommand(cwd, command) {
  const isWin = process.platform === 'win32';
  const shell = isWin ? 'cmd.exe' : 'sh';
  const shellArgs = isWin ? ['/c', command] : ['-c', command];
  try {
    const { stdout, stderr } = await execFileAsync(shell, shellArgs, {
      cwd,
      timeout: VERIFY_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    const output = tail(`${stdout ?? ''}${stderr ?? ''}`);
    return { ran: 1, passed: 1, failed: 0, command, exitCode: 0, output };
  } catch (err) {
    const output = tail(`${err.stdout ?? ''}${err.stderr ?? ''}\n${err.message ?? ''}`);
    return { ran: 1, passed: 0, failed: 1, command, exitCode: typeof err.code === 'number' ? err.code : -1, output };
  }
}

/**
 * Verify one finished unit inside its worktree.
 *   - changed files come from `git status` and must ALL sit inside allowed_paths;
 *   - when unit.verifyCommand is set it must exit 0 inside the worktree.
 * Returns { ok, changedFiles, deletedFiles, testResult, errors }.
 */
export async function verifyUnit({ workspace, worktreePath, unit }) {
  const errors = [];
  // -uall lists every untracked file individually: without it git collapses
  // a new directory to "dir/", which is not a mergeable file path.
  const st = await git(worktreePath, ['status', '--porcelain', '-z', '-uall']);
  if (!st.ok) {
    return { ok: false, changedFiles: [], deletedFiles: [], testResult: null, errors: [`git status failed in worktree: ${st.stderr || 'unknown error'}`] };
  }
  const { changed, deleted } = parsePorcelainZ(st.stdout);
  const outOfScope = [...changed, ...deleted].filter((f) => !isWithinAllowed(unit.allowed_paths ?? [], f));
  if (outOfScope.length) {
    errors.push(`files outside allowed_paths (${(unit.allowed_paths ?? []).join(', ')}): ${outOfScope.join(', ')}`);
  }
  let testResult = null;
  if (unit.verifyCommand) {
    testResult = await runVerifyCommand(worktreePath, unit.verifyCommand);
    if (testResult.exitCode !== 0) {
      errors.push(`verify command failed (exit ${testResult.exitCode}): ${unit.verifyCommand}\n${testResult.output}`);
    }
  }
  return { ok: errors.length === 0, changedFiles: changed, deletedFiles: deleted, testResult, errors };
}

/**
 * Merge a verified unit's files from its worktree into the main workspace.
 *   - The main workspace is checkpointed first (Checkpoint.protect per
 *     target file), so the merge is reversible via rollbackMerge.
 *   - Conflict rule (spec §4.4, no auto-resolution in v1): a target file
 *     that became dirty in the main workspace SINCE the batch started
 *     (baseline.dirty) blocks the merge — { blocked: true, conflicts }.
 *     Without a baseline, any target file dirty in the main workspace now
 *     blocks (conservative).
 * Returns { mergeId, mergedFiles, deletedFiles } or { blocked: true, conflicts, mergeId: null, mergedFiles: [] }.
 */
export async function mergeUnit({ workspace, worktreePath, unit, changedFiles, deletedFiles = [], baseline }) {
  const changed = [...(changedFiles ?? [])];
  const removed = [...(deletedFiles ?? [])];
  const targets = [...changed, ...removed];
  if (!targets.length) return { mergeId: null, mergedFiles: [], deletedFiles: [] };

  const current = await git(workspace, ['status', '--porcelain', '-uall']);
  if (!current.ok) {
    return { mergeId: null, mergedFiles: [], deletedFiles: [], blocked: true, conflicts: [], error: `git status failed in workspace: ${current.stderr || 'unknown error'}` };
  }
  const nowDirty = parsePorcelainLines(current.stdout);
  const baselineDirty = new Set(baseline?.dirty ?? []);
  const conflicts = targets.filter((f) => nowDirty.has(f) && !baselineDirty.has(f));
  if (conflicts.length) {
    return { mergeId: null, mergedFiles: [], deletedFiles: [], blocked: true, conflicts };
  }

  const cp = new Checkpoint(workspace);
  const mergedFiles = [];
  for (const rel of changed) {
    const src = path.join(worktreePath, rel);
    const dst = path.join(workspace, rel);
    await cp.protect(dst);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
    mergedFiles.push(rel);
  }
  for (const rel of removed) {
    const dst = path.join(workspace, rel);
    await cp.protect(dst);
    await fs.rm(dst, { force: true });
  }
  return { mergeId: cp.id, mergedFiles, deletedFiles: removed };
}

/**
 * Undo one merge: restore the main workspace from the checkpoint the merge
 * created (same backups /undo uses, one checkpoint instead of the newest).
 * Returns { mergeId, restored, removed } or null when the checkpoint is gone.
 */
export async function rollbackMerge(workspace, mergeId) {
  if (typeof mergeId !== 'string' || !mergeId || mergeId.includes('/') || mergeId.includes('\\') || mergeId.includes('..')) return null;
  const dir = path.join(workspace, '.puter-agent', 'checkpoints', mergeId);
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
  const restored = [];
  const removed = [];
  for (const e of [...(manifest.entries ?? [])].reverse()) {
    const target = path.join(workspace, e.rel);
    if (e.existed) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(path.join(dir, 'files', e.rel), target);
      restored.push(e.rel);
    } else {
      await fs.rm(target, { force: true });
      removed.push(e.rel);
    }
  }
  await fs.rm(dir, { recursive: true, force: true });
  return { mergeId, restored, removed };
}

/**
 * One final report for a batch.
 * `results` is a map (or array) keyed by agent_id:
 *   { status: 'done'|'failed'|'blocked', tokens, mergedFiles, error, report }
 * Returns { status, completed, failed, blocked, files, totalTokens, totalCost?, report, units }.
 * status: 'failed' when any unit failed, else 'blocked' when any unit is
 * blocked, else 'done'.
 */
export function aggregateResults(units, results, opts = {}) {
  const byId = new Map();
  if (Array.isArray(results)) {
    for (const r of results) if (r?.agent_id) byId.set(r.agent_id, r);
  } else if (results && typeof results === 'object') {
    for (const [k, v] of Object.entries(results)) byId.set(k, v);
  }
  let completed = 0;
  let failed = 0;
  let blocked = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let hasCost = false;
  const files = [];
  const detail = [];
  for (const unit of units ?? []) {
    const r = byId.get(unit.agent_id) ?? {};
    const status = r.status ?? 'blocked';
    if (status === 'done' || status === 'completed') completed++;
    else if (status === 'failed') failed++;
    else blocked++;
    totalTokens += Number(r.tokens ?? r.totalTokens ?? 0) || 0;
    if (Number.isFinite(Number(r.cost))) {
      totalCost += Number(r.cost);
      hasCost = true;
    }
    for (const f of r.mergedFiles ?? r.files ?? []) {
      if (!files.includes(f)) files.push(f);
    }
    detail.push({
      agent_id: unit.agent_id,
      status,
      tokens: Number(r.tokens ?? r.totalTokens ?? 0) || 0,
      files: [...(r.mergedFiles ?? [])],
      error: r.error ?? null,
      report: r.report ?? null,
    });
  }
  const status = failed > 0 ? 'failed' : blocked > 0 ? 'blocked' : 'done';
  const lines = [
    `Batch: ${completed} done, ${failed} failed, ${blocked} blocked (of ${(units ?? []).length} unit(s)).`,
    `Files merged: ${files.length}. Total tokens: ${totalTokens}.`,
  ];
  for (const d of detail) {
    lines.push(`- ${d.agent_id}: ${d.status}${d.files.length ? ` (${d.files.length} file(s))` : ''}${d.error ? ` — ${String(d.error).slice(0, 200)}` : ''}`);
  }
  return {
    status,
    completed,
    failed,
    blocked,
    files,
    totalTokens,
    ...(hasCost ? { totalCost } : {}),
    report: lines.join('\n'),
    units: detail,
    ...(opts.model ? { model: opts.model } : {}),
  };
}
