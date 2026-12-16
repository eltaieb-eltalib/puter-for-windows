// Session diffs: "before" vs "after" for every file the agent changed in a session.
//
// Where "before" comes from, in order:
//   1. git — when the workspace is a git checkout, `git diff HEAD` (read-only) tells
//      whether git knows the file, and `git show HEAD:<path>` gives the committed
//      content. A file that is not in HEAD is new: before is empty, the whole file
//      is additions.
//   2. checkpoint — otherwise, the newest checkpoint that protected the file
//      (see core/checkpoint.js: findBefore). That is the content before the most
//      recent change to that file, not necessarily before the session.
//   3. none — neither exists: the diff says so honestly instead of inventing a before.
//
// The line diff itself is a small built-in LCS diff (no new dependencies): common
// prefix/suffix trimmed first, LCS on the middle, and a delete-all/add-all fallback
// when the middle is too big for the DP table. Binary files (NUL byte) get no lines.

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { findBefore, restoreFile } from './checkpoint.js';

export const MAX_DIFF_LINES = 5000;
export const MAX_DIFF_BYTES = 1_000_000;
const LCS_CELL_LIMIT = 4_000_000;
const DECISIONS_FILE = '.puter-agent/diff-decisions.json';

const toPosix = (p) => p.split(path.sep).join('/');

/** Split text into lines. '' -> []; a trailing newline does not add an empty line. */
export function splitLines(text) {
  const t = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (t === '') return [];
  const lines = t.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Line diff of `before` vs `after`.
 * Returns { lines: [{ type: 'context'|'add'|'del', text, beforeLine, afterLine }],
 *           added, removed }. Line numbers are 1-based, null on the side the line
 * does not exist on.
 */
export function computeDiff(before, after) {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const lines = [];
  for (let i = 0; i < start; i++) lines.push({ type: 'context', text: a[i], beforeLine: i + 1, afterLine: i + 1 });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length <= LCS_CELL_LIMIT) {
    // LCS dynamic program over the middle (prefix/suffix already trimmed).
    const n = midA.length;
    const m = midB.length;
    const dp = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * (m + 1) + j] = midA[i] === midB[j]
          ? dp[(i + 1) * (m + 1) + j + 1] + 1
          : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        lines.push({ type: 'context', text: midA[i], beforeLine: start + i + 1, afterLine: start + j + 1 });
        i++;
        j++;
      } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) {
        lines.push({ type: 'del', text: midA[i], beforeLine: start + i + 1, afterLine: null });
        i++;
      } else {
        lines.push({ type: 'add', text: midB[j], beforeLine: null, afterLine: start + j + 1 });
        j++;
      }
    }
    while (i < n) { lines.push({ type: 'del', text: midA[i], beforeLine: start + i + 1, afterLine: null }); i++; }
    while (j < m) { lines.push({ type: 'add', text: midB[j], beforeLine: null, afterLine: start + j + 1 }); j++; }
  } else {
    // Too big for the table: the whole middle changed (still correct, just coarse).
    for (let i = 0; i < midA.length; i++) lines.push({ type: 'del', text: midA[i], beforeLine: start + i + 1, afterLine: null });
    for (let j = 0; j < midB.length; j++) lines.push({ type: 'add', text: midB[j], beforeLine: null, afterLine: start + j + 1 });
  }
  for (let i = endA; i < a.length; i++) {
    lines.push({ type: 'context', text: a[i], beforeLine: i + 1, afterLine: endB + (i - endA) + 1 });
  }
  return {
    lines,
    added: lines.filter((l) => l.type === 'add').length,
    removed: lines.filter((l) => l.type === 'del').length,
  };
}

const runGit = (args, cwd) => new Promise((resolve) => {
  execFile('git', args, { cwd, timeout: 10000, maxBuffer: 4_000_000, windowsHide: true }, (err, stdout) => {
    resolve({ ok: !err, out: String(stdout ?? '') });
  });
});

/**
 * "Before" content of workspace-relative `rel` from git HEAD.
 * Returns null when the folder is not a git checkout, git is missing, or the file
 * sits outside the repo. Otherwise { content, inHead, changed }: `inHead` false
 * means the file is new in the working tree (before is empty).
 */
export async function gitBefore(root, rel) {
  const top = await runGit(['-C', root, 'rev-parse', '--show-toplevel'], root);
  if (!top.ok || !top.out.trim()) return null;
  const repoRoot = top.out.trim();
  const abs = path.join(root, rel);
  const gitRel = toPosix(path.relative(repoRoot, abs));
  if (!gitRel || gitRel === '.' || gitRel.startsWith('..')) return null; // outside the repo
  // A repo with no commits yet: HEAD does not exist, so every file is new.
  const head = await runGit(['-C', root, 'rev-parse', '--verify', 'HEAD'], root);
  if (!head.ok) return { content: '', inHead: false, changed: true };
  // Read-only check: does git know this file changed vs HEAD?
  const diff = await runGit(['-C', root, 'diff', 'HEAD', '--', gitRel], root);
  if (!diff.ok) return null;
  const show = await runGit(['-C', root, 'show', `HEAD:${gitRel}`], root);
  if (show.ok) return { content: show.out, inHead: true, changed: diff.out.trim() !== '' };
  return { content: '', inHead: false, changed: true };
}

/** Current on-disk state of workspace-relative `rel`: { exists, content, binary }. */
export async function readAfter(root, rel) {
  const abs = path.join(root, rel);
  let stat = null;
  try {
    stat = await fs.lstat(abs);
  } catch {
    return { exists: false, content: null, binary: false };
  }
  if (!stat.isFile()) return { exists: false, content: null, binary: false, isDirectory: stat.isDirectory() };
  const content = await fs.readFile(abs, 'utf8');
  return { exists: true, content, binary: content.includes('\0') };
}

/**
 * Resolve the "before" for a file: git first, then the newest checkpoint covering
 * it, otherwise none. { source: 'git'|'checkpoint'|'none', before, inHead?,
 * existed?, checkpointId? }. `before` is null exactly when source is 'none'.
 */
export async function resolveBefore(root, rel) {
  const git = await gitBefore(root, rel);
  if (git) return { source: 'git', before: git.content, inHead: git.inHead, changed: git.changed, checkpointId: null };
  const cp = await findBefore(root, rel);
  if (cp) return { source: 'checkpoint', before: cp.content, existed: cp.existed, checkpointId: cp.checkpointId };
  return { source: 'none', before: null, checkpointId: null };
}

/** Added / deleted / modified / unchanged, from a resolved before and the on-disk after. */
export function diffStatus(before, after) {
  const hasBefore = before.before !== null && before.before !== undefined;
  // The file did not exist before the change (new in git HEAD terms, or the
  // checkpoint recorded existed: false): "before" is empty by definition.
  const neverExisted = hasBefore && before.before === ''
    && ((before.source === 'git' && !before.inHead) || (before.source === 'checkpoint' && !before.existed));
  if (!after.exists) return neverExisted ? 'unchanged' : (hasBefore ? 'deleted' : 'unknown');
  if (neverExisted) return 'added';
  if (hasBefore && before.before === after.content) return 'unchanged';
  return 'modified';
}

/**
 * Revert one file to its "before" (git HEAD content, or the checkpoint backup).
 * A file that did not exist before is removed. Returns { ok, action, source,
 * checkpointId? } or { ok: false, error }. Never invents a before: with source
 * 'none' it refuses. Binary files revert only via checkpoint (byte-exact copy);
 * a binary git before cannot be written back safely through text.
 */
export async function revertFile(root, rel) {
  const before = await resolveBefore(root, rel);
  if (before.source === 'none' || before.before === null) {
    return { ok: false, error: 'No "before" is available for this file — nothing to restore. / لا يوجد نسخة "قبل" لهذا الملف — لا يمكن التراجع عنه.' };
  }
  if (before.source === 'checkpoint') {
    // Reuses the checkpoint restore mechanism (same backups /undo uses), one file.
    const res = await restoreFile(root, rel);
    if (!res) return { ok: false, error: 'The checkpoint backup for this file is gone.' };
    return { ok: true, action: res.removed ? 'removed' : 'restored', source: 'checkpoint', checkpointId: res.checkpointId };
  }
  if (before.before.includes('\0')) {
    return { ok: false, error: 'Binary file: git cannot restore it as text. / ملف ثنائي: لا يمكن استعادته من git كنص.' };
  }
  const target = path.join(root, rel);
  if (before.before === '' && !before.inHead) {
    await fs.rm(target, { force: true });
    return { ok: true, action: 'removed', source: 'git' };
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, before.before, 'utf8');
  return { ok: true, action: 'restored', source: 'git' };
}

/** Whether this file can be reverted (a before exists, and a binary git before is excluded). */
export function isRevertible(before, after) {
  if (before.source === 'none' || before.before === null) return false;
  if (before.source === 'git' && (before.before.includes('\0') || (after.content ?? '').includes('\0'))) return false;
  return true;
}

// ---- Accept / revert decisions: per session, in .puter-agent/diff-decisions.json ----
// Accepting records the decision only — it never touches the file. Decisions are
// best-effort state (a failed write never breaks the request); writes are chained
// so two quick decisions cannot clobber each other.
let writeChain = Promise.resolve();

export async function readDecisions(root) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(root, DECISIONS_FILE), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

export function recordDecision(root, sessionId, file, decision) {
  const key = sessionId ?? 'default';
  writeChain = writeChain.then(async () => {
    const all = await readDecisions(root);
    all[key] = { ...(all[key] ?? {}), [file]: { decision, at: new Date().toISOString() } };
    await fs.mkdir(path.join(root, '.puter-agent'), { recursive: true });
    await fs.writeFile(path.join(root, DECISIONS_FILE), `${JSON.stringify(all, null, 2)}\n`, 'utf8');
    return all[key][file];
  }).catch(() => null);
  return writeChain;
}
