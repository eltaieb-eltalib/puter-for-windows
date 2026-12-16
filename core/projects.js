// Projects: choosing and switching the agent's workspace folder from the web UI.
//
// The agent serves ONE workspace at a time (the folder it was started with).
// A project is simply a workspace folder the user has allowed in settings:
//
//   "projects": {
//     "roots": ["./workspace", "/home/user/work/my-app"],  // explicit project folders
//     "base": "/home/user/work"                            // ...or: every immediate
//   }                                                     // subdirectory of base
//
// - Relative entries resolve against the PARENT of the current workspace (for the
//   default layout that parent is the repo root, so "./workspace" is the boot folder).
// - The current workspace is always allowed, even when it is not listed.
// - A switch target must equal one of the allowed folders exactly (after realpath,
//   so symlinks and ".." cannot smuggle in a folder outside the list). Nothing
//   outside the allowlist is ever listed, read or switched to.
// - Sessions are per-project: each project's sessions live under its own
//   .puter-agent/sessions/ folder, so switching projects loads that project's
//   sessions and the agent (guard, hooks, audit, run history, approvals) is
//   re-pointed at the new folder via Agent.setWorkspace.

import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../security/path-guard.js';

export const MAX_AGENTS_MD_CHARS = 200_000;

/** Parent of the current workspace: the anchor relative config entries resolve against. */
const anchorOf = (currentWorkspace) => path.dirname(path.resolve(currentWorkspace));

function resolveConfigured(entry, anchor) {
  if (typeof entry !== 'string' || !entry.trim()) return null;
  return path.resolve(anchor, entry.trim());
}

/** Real path of a directory, or null when it does not exist / is not a directory. */
function realDir(p) {
  try {
    const real = fs.realpathSync(p);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * The allowed project folders, as absolute real paths: the configured roots (in
 * config order), the immediate subdirectories of the configured base (sorted by
 * name), and the current workspace itself. Missing entries are skipped silently.
 */
export function allowedProjectDirs(settings, currentWorkspace) {
  const anchor = anchorOf(currentWorkspace);
  const out = [];
  const add = (p) => {
    const real = p ? realDir(p) : null;
    if (real && !out.includes(real)) out.push(real);
  };
  const cfg = settings?.projects && typeof settings.projects === 'object' ? settings.projects : {};
  for (const entry of Array.isArray(cfg.roots) ? cfg.roots : []) add(resolveConfigured(entry, anchor));
  const base = resolveConfigured(cfg.base, anchor);
  if (base) {
    const realBase = realDir(base);
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { entries = []; }
    for (const e of entries.filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      // A symlink inside the base that points outside it is NOT a project.
      const real = realDir(path.join(base, e.name));
      if (real && realBase && isInside(realBase, real)) add(real);
    }
  }
  add(path.resolve(currentWorkspace)); // the boot workspace is always allowed
  return out;
}

/** Read the current branch of a git checkout from disk (no shell needed). */
export function readGitBranch(dir) {
  try {
    let gitDir = path.join(dir, '.git');
    let st;
    try { st = fs.statSync(gitDir); } catch { return { branch: null, detached: null }; }
    if (st.isFile()) {
      // Worktree / submodule: .git is a pointer ("gitdir: <path>").
      const pointer = fs.readFileSync(gitDir, 'utf8').trim();
      const m = pointer.match(/^gitdir:\s*(.+)$/);
      if (!m) return { branch: null, detached: null };
      gitDir = path.resolve(dir, m[1]);
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (ref) return { branch: ref[1], detached: null };
    if (/^[0-9a-f]{40}$/i.test(head)) return { branch: null, detached: head.slice(0, 7) };
    return { branch: null, detached: null };
  } catch {
    return { branch: null, detached: null };
  }
}

/**
 * Public info about one project folder. `agentsMd` is the AGENTS.md content
 * (capped) when `withAgentsMd` is true and the file exists, otherwise null.
 */
export function readProjectInfo(dir, { withAgentsMd = false } = {}) {
  const real = realDir(dir) ?? path.resolve(dir);
  const { branch, detached } = readGitBranch(real);
  let hasAgentsMd = false;
  let agentsMd = null;
  try {
    const raw = fs.readFileSync(path.join(real, 'AGENTS.md'), 'utf8');
    hasAgentsMd = true;
    if (withAgentsMd) agentsMd = raw.slice(0, MAX_AGENTS_MD_CHARS);
  } catch { /* no AGENTS.md: not an error */ }
  return { path: real, name: path.basename(real), branch, detached, hasAgentsMd, agentsMd };
}

/** The allowed projects with their info (no AGENTS.md content — the list stays light). */
export function listProjects(settings, currentWorkspace) {
  const current = realDir(currentWorkspace) ?? path.resolve(currentWorkspace);
  return allowedProjectDirs(settings, currentWorkspace).map((dir) => {
    const { agentsMd: _ignored, ...info } = readProjectInfo(dir);
    return { ...info, current: dir === current };
  });
}

/**
 * Validate a switch target. Returns { ok: true, path } with the absolute real
 * path, or { ok: false, error } with a plain-language reason — and nothing is
 * changed on failure. Rejects empty input, NUL bytes, missing/non-directory
 * paths, and anything outside the allowlist (including ".." traversal and
 * symlinks pointing out of it).
 */
export function resolveProject(settings, currentWorkspace, input) {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: 'Project path must be a non-empty string.' };
  if (input.includes('\0')) return { ok: false, error: 'Project path contains a NUL byte.' };
  const candidate = path.isAbsolute(input) ? path.resolve(input) : path.resolve(anchorOf(currentWorkspace), input);
  const real = realDir(candidate);
  if (!real) return { ok: false, error: `No such project folder: ${input}` };
  const allowed = allowedProjectDirs(settings, currentWorkspace);
  if (!allowed.includes(real)) {
    return { ok: false, error: `Project is not in the allowed projects list. Add it to settings.projects (roots or base) first. / المشروع غير مسموح به — أضفه إلى settings.projects أولاً.` };
  }
  return { ok: true, path: real };
}

/** True when `target` is exactly one of the allowed project folders (post-realpath). */
export function isAllowedProject(settings, currentWorkspace, target) {
  return resolveProject(settings, currentWorkspace, target).ok;
}
