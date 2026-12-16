// Git Worktree Manager (Phase 0 — Parallel Engine v1).
//
// One isolated worktree per parallel unit, cut from the base branch, so a
// sub-agent only ever sees its own checkout. See
// docs/parallel-execution-spec.md §4.4. Uses `git worktree` via child_process
// — the same execFile style as core/diff.js (git read-only there; here git
// writes worktrees and branches, which is new).
//
// Safety: worktree/branch names come from agent_ids, which contract.js
// restricts to [A-Za-z0-9_-]; names are still re-validated here so this
// module is safe to call on its own.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const BRANCH_PREFIX = 'parallel/';

export function worktreeRoot(workspace) {
  return path.join(path.resolve(workspace), '.puter-agent', 'worktrees');
}

export function branchName(name) {
  return `${BRANCH_PREFIX}${name}`;
}

function assertSafeName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new Error(`invalid worktree name ${JSON.stringify(name)}: must match ${NAME_RE}`);
  }
}

async function git(workspace, args, { allowFailure = false } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: path.resolve(workspace),
      maxBuffer: 10 * 1024 * 1024,
    });
    // trimEnd only: trim() would eat the leading space of the first
    // `git status --porcelain` line, which is part of the XY status column.
    return { ok: true, stdout: stdout.replace(/\s+$/, ''), stderr: stderr.replace(/\s+$/, '') };
  } catch (err) {
    const stdout = (err.stdout ?? '').toString().trim();
    const stderr = (err.stderr ?? '').toString().trim();
    if (allowFailure) return { ok: false, stdout, stderr, code: err.code };
    throw new Error(`git ${args.join(' ')} failed: ${stderr || stdout || err.message}`);
  }
}

export async function isGitRepo(workspace) {
  const r = await git(workspace, ['rev-parse', '--git-dir'], { allowFailure: true });
  return r.ok;
}

/** Uncommitted changes in the main working tree (porcelain lines, [] when clean). */
export async function dirtyFiles(workspace) {
  const r = await git(workspace, ['status', '--porcelain']);
  if (!r.stdout) return [];
  return r.stdout.split('\n').map((line) => line.slice(3)).filter(Boolean);
}

async function headOf(dir) {
  const r = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return r.stdout.trim();
}

/**
 * Create an isolated worktree for one unit.
 *
 * - Refuses with a clear error when the workspace is not a git repository.
 * - Refuses when a worktree with this name already exists.
 * - Runs `git worktree add <path> -b parallel/<name> <base ?? HEAD>`.
 * - A dirty main working tree does NOT block creation: the worktree checks
 *   out the committed base, so uncommitted changes cannot conflict with it.
 *   The dirty files are recorded in the result (`dirtyFiles`) instead of
 *   silently ignored, so the coordinator can warn the user.
 */
export async function createWorktree(workspace, name, { base } = {}) {
  assertSafeName(name);
  const root = path.resolve(workspace);
  if (!(await isGitRepo(root))) {
    throw new Error(`cannot create worktree "${name}": ${root} is not a git repository`);
  }
  const wtPath = path.join(worktreeRoot(root), name);
  let exists = false;
  try {
    await fs.stat(wtPath);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    throw new Error(`worktree "${name}" already exists at ${wtPath}`);
  }
  const branch = branchName(name);
  const branchTaken = await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    allowFailure: true,
  });
  if (branchTaken.ok) {
    throw new Error(`branch "${branch}" already exists; remove it or pick another unit name`);
  }
  const dirty = await dirtyFiles(root);
  await fs.mkdir(worktreeRoot(root), { recursive: true });
  await git(root, ['worktree', 'add', wtPath, '-b', branch, base ?? 'HEAD']);
  const head = await headOf(wtPath);
  return { name, path: wtPath, branch, head, dirtyFiles: dirty };
}

/**
 * Parse `git worktree list --porcelain`. Entries carry:
 * { path, head, branch|null, detached, bare, prunable, prunableReason, name|null }
 * where `name` is set when the worktree lives under worktreeRoot(workspace).
 */
export async function listWorktrees(workspace) {
  const root = path.resolve(workspace);
  if (!(await isGitRepo(root))) {
    throw new Error(`cannot list worktrees: ${root} is not a git repository`);
  }
  const r = await git(root, ['worktree', 'list', '--porcelain']);
  const entries = [];
  let cur = null;
  const flush = () => {
    if (cur) entries.push(cur);
  };
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      flush();
      cur = { path: line.slice(9), head: null, branch: null, detached: false, bare: false, prunable: false, prunableReason: null, name: null };
    } else if (!cur) {
      continue;
    } else if (line.startsWith('HEAD ')) {
      cur.head = line.slice(5);
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    } else if (line === 'detached') {
      cur.detached = true;
    } else if (line === 'bare') {
      cur.bare = true;
    } else if (line.startsWith('prunable ')) {
      cur.prunable = true;
      cur.prunableReason = line.slice(9);
    }
  }
  flush();
  const wtRoot = worktreeRoot(root);
  for (const e of entries) {
    const rel = path.relative(wtRoot, e.path);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep)) {
      e.name = rel;
    }
  }
  return entries;
}

export async function getWorktree(workspace, name) {
  assertSafeName(name);
  const list = await listWorktrees(workspace);
  return list.find((e) => e.name === name) ?? null;
}

/**
 * Remove a unit's worktree and its branch. `git worktree remove --force`
 * first; the branch is deleted afterwards (best effort — a missing branch is
 * not an error). Any leftover directory is removed from disk.
 */
export async function removeWorktree(workspace, name, { force = true } = {}) {
  assertSafeName(name);
  const root = path.resolve(workspace);
  const entry = await getWorktree(root, name);
  if (!entry) {
    throw new Error(`no worktree named "${name}" under ${worktreeRoot(root)}`);
  }
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(entry.path);
  await git(root, args);
  let branchDeleted = false;
  const del = await git(root, ['branch', '-D', branchName(name)], { allowFailure: true });
  branchDeleted = del.ok;
  // Defensive: worktree remove should have taken the directory, but a
  // half-removed entry leaves it behind.
  await fs.rm(entry.path, { recursive: true, force: true });
  return { name, removed: true, branchDeleted };
}

/**
 * `git worktree prune` plus removal of orphaned entries: worktrees listed by
 * git under our root whose directory is gone from disk. Returns the pruned
 * unit names.
 */
export async function pruneWorktrees(workspace) {
  const root = path.resolve(workspace);
  if (!(await isGitRepo(root))) {
    throw new Error(`cannot prune worktrees: ${root} is not a git repository`);
  }
  // Capture the list first: `git worktree prune` itself drops the metadata
  // of entries whose directory is gone, so afterwards they are unlistable.
  const before = (await listWorktrees(root)).filter((e) => e.name !== null);
  await git(root, ['worktree', 'prune']);
  const after = await listWorktrees(root);
  const afterNames = new Set(after.map((e) => e.name));
  const pruned = [];
  for (const e of before) {
    if (afterNames.has(e.name)) continue;
    await fs.rm(e.path, { recursive: true, force: true });
    pruned.push(e.name);
  }
  for (const e of after) {
    if (e.name === null) continue;
    try {
      await fs.stat(e.path);
    } catch {
      await fs.rm(e.path, { recursive: true, force: true });
      pruned.push(e.name);
    }
  }
  return { pruned };
}
