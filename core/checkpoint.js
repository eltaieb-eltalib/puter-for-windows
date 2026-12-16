import fs from 'node:fs/promises';
import path from 'node:path';

const DIR = '.puter-agent/checkpoints';
const KEEP = 10;

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * Before the agent changes a file, keep the original. `/undo` puts everything back
 * (restores overwritten/edited/deleted/moved files and removes files the task created).
 *
 * A checkpoint carries a label + the task that created it, so `/checkpoints` can
 * show WHAT each point is (not just when). `label` is a short kind ('run',
 * 'fork', ...); `task` is the user request it belongs to, if any.
 */
export class Checkpoint {
  constructor(root, { label = '', task = '' } = {}) {
    this.root = root;
    this.id = stamp();
    this.createdAt = new Date().toISOString();
    this.label = String(label ?? '').slice(0, 40);
    this.task = String(task ?? '').slice(0, 120);
    this.dir = path.join(root, DIR, this.id);
    this.entries = []; // { rel, existed, backup? }
    this.seen = new Set();
  }

  get size() {
    return this.entries.length;
  }

  /** Call BEFORE writing/deleting `abs`. Records the original state once per file. */
  async protect(abs) {
    if (this.seen.has(abs)) return;
    this.seen.add(abs);
    const rel = path.relative(this.root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return; // outside the workspace: not tracked
    let stat = null;
    try {
      stat = await fs.lstat(abs);
    } catch {
      /* does not exist yet */
    }
    if (!stat) {
      this.entries.push({ rel, existed: false });
    } else if (stat.isFile()) {
      const backup = path.join(this.dir, 'files', rel);
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await fs.copyFile(abs, backup);
      this.entries.push({ rel, existed: true });
    }
    await this.#writeManifest();
  }

  async #writeManifest() {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(
      path.join(this.dir, 'manifest.json'),
      JSON.stringify({ id: this.id, createdAt: this.createdAt, label: this.label, task: this.task, entries: this.entries }),
      'utf8',
    );
  }
}

/** Delete ONE checkpoint by id (its backups go with it). Returns false when missing. */
export async function deleteCheckpoint(root, id) {
  if (typeof id !== 'string' || !id || id.includes('/') || id.includes('..')) return false;
  const dir = path.join(root, DIR, id);
  try {
    await fs.stat(dir);
  } catch {
    return false;
  }
  await fs.rm(dir, { recursive: true, force: true });
  return true;
}

// A shell command that can change files (not just read them). Used to decide
// whether run_command should snapshot the files it names before running.
const MUTATE_RE = /(^|[\s;&|])(rm|del|mv|move|cp|copy|sed|awk|perl|python3?|node|npm|npx|pip3?|git|patch|mkdir|rmdir|touch|tee)\b|>>?/i;

export function commandMayMutate(command) {
  return typeof command === 'string' && MUTATE_RE.test(command);
}

/**
 * Best-effort snapshot before a shell command runs: every workspace file the
 * command names (quoted or bare, including redirect targets) is protected, so
 * a `rm`/`sed`/`mv` through the shell can still be undone. Never throws —
 * a missed path is a missed backup, not a failed command. Skips globs,
 * directories, missing files and anything outside the workspace.
 */
export async function protectPathsFromCommand(checkpoint, command, root) {
  if (!checkpoint || typeof command !== 'string') return 0;
  const tokens = command.split(/[\s;&|]+/).map((t) => t.replace(/^["']|["']$/g, '')).filter(Boolean);
  let protectedCount = 0;
  for (const tok of tokens.slice(0, 40)) {
    if (/[*?[\]]/.test(tok) || tok.startsWith('-')) continue; // glob / flag, not a path
    const abs = path.resolve(root, tok);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    try {
      await checkpoint.protect(abs);
      protectedCount++;
    } catch {
      /* best effort */
    }
  }
  return protectedCount;
}

async function listIds(root) {
  try {
    return (await fs.readdir(path.join(root, DIR))).sort();
  } catch {
    return [];
  }
}

/** Remove old checkpoints (keep the newest few). */
export async function pruneCheckpoints(root) {
  const ids = await listIds(root);
  for (const id of ids.slice(0, -KEEP)) await fs.rm(path.join(root, DIR, id), { recursive: true, force: true });
}

/** Undo the most recent checkpoint. Returns { id, restored, removed } or null when there is none. */
export async function undoLast(root) {
  const ids = await listIds(root);
  for (const id of ids.reverse()) {
    const dir = path.join(root, DIR, id);
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    } catch {
      await fs.rm(dir, { recursive: true, force: true });
      continue;
    }
    const restored = [];
    const removed = [];
    for (const e of [...manifest.entries].reverse()) {
      const target = path.join(root, e.rel);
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
    return { id, restored, removed };
  }
  return null;
}

/** Checkpoints newest first: [{ id, files, label, task, createdAt }] (one per task that changed files). */
export async function listCheckpoints(root) {
  const out = [];
  for (const id of (await listIds(root)).reverse()) {
    try {
      const m = JSON.parse(await fs.readFile(path.join(root, DIR, id, 'manifest.json'), 'utf8'));
      out.push({
        id,
        files: m.entries.length,
        paths: m.entries.map((e) => e.rel),
        label: typeof m.label === 'string' ? m.label : '',
        task: typeof m.task === 'string' ? m.task : '',
        createdAt: typeof m.createdAt === 'string' ? m.createdAt : '',
      });
    } catch {
      /* broken checkpoint: ignore */
    }
  }
  return out;
}

/**
 * The newest checkpoint entry covering workspace-relative `rel`, with its saved
 * "before" content. Returns { content, existed, checkpointId } or null when no
 * checkpoint protected the file. `existed: false` means the file did not exist
 * before the change, so before is empty (the whole file is additions).
 */
export async function findBefore(root, rel) {
  for (const id of (await listIds(root)).reverse()) {
    const dir = path.join(root, DIR, id);
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    } catch {
      continue;
    }
    const entry = manifest.entries.find((e) => e.rel === rel);
    if (!entry) continue;
    if (!entry.existed) return { content: '', existed: false, checkpointId: id };
    try {
      const content = await fs.readFile(path.join(dir, 'files', rel), 'utf8');
      return { content, existed: true, checkpointId: id };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Restore ONE file to its state before the newest checkpoint that protected it —
 * the same backups /undo uses, one file instead of the whole checkpoint. A file
 * that did not exist before is removed. Returns { checkpointId, restored } or
 * { checkpointId, removed }, or null when no checkpoint covers the file.
 */
export async function restoreFile(root, rel) {
  const before = await findBefore(root, rel);
  if (!before) return null;
  const target = path.join(root, rel);
  if (!before.existed) {
    await fs.rm(target, { force: true });
    return { checkpointId: before.checkpointId, removed: true };
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(path.join(root, DIR, before.checkpointId, 'files', rel), target);
  return { checkpointId: before.checkpointId, restored: true };
}

/** Roll the workspace back to BEFORE checkpoint `id` (undoes it and every newer one). Returns the undone list. */
export async function rewindTo(root, id) {
  const known = await listCheckpoints(root);
  if (!known.some((c) => c.id === id)) return null;
  const undone = [];
  for (;;) {
    const res = await undoLast(root);
    if (!res) break;
    undone.push(res);
    if (res.id === id) break;
  }
  return undone;
}
