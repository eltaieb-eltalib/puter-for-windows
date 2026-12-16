// Background Jobs (Parallel Engine v1, spec §4.6).
//
// A job is a unit of work that runs outside the current agent loop
// (fire-and-forget) while the main agent stays free to keep talking.
// Durable state lives in <workspace>/.puter-agent/jobs/<id>.json and is
// written after every status transition (write-then-rename, same pattern
// as core/dag.js), so getJob/listJobs return the last saved state even
// after a restart. A command job streams its output to <id>.log; a
// function job may return a JSON-serialisable value, saved to
// <id>.result.json.
//
// Statuses: queued | running | done | failed | cancelled.
//
// Live (in-process) jobs are also tracked in a module-level map so
// cancelJob can abort a running function or kill a spawned process tree,
// and waitForJob (tests only) can await completion. After a restart the
// map is empty: a job left 'running' on disk is orphaned (its process is
// gone with the old process) — cancelJob marks such a job 'cancelled' on
// disk, it never silently flips to 'done'.

import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const JOBS_DIR = '.puter-agent/jobs';

export const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'];
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

const newJobId = () => `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** A job id is only ever a file stem under JOBS_DIR — reject anything else so a crafted id can never escape the workspace. */
export function isValidJobId(id) {
  return typeof id === 'string' && /^job_[0-9a-z]+_[0-9a-z]+$/.test(id);
}

const stateFile = (workspace, id) => path.join(workspace, JOBS_DIR, `${id}.json`);
const logFile = (workspace, id) => path.join(workspace, JOBS_DIR, `${id}.log`);
const resultFile = (workspace, id) => path.join(workspace, JOBS_DIR, `${id}.result.json`);

async function persist(workspace, state) {
  const dir = path.join(workspace, JOBS_DIR);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${state.id}.tmp-${process.pid}`);
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmp, stateFile(workspace, state.id));
  return state;
}

/**
 * Synchronous version of persist, used only for the initial 'queued' write:
 * startJob/startCommandJob return the id synchronously, so the state file
 * must already exist when the caller first asks for it — otherwise a
 * getJob/waitForJob racing the first async persist reads "no such job".
 */
function persistSync(workspace, state) {
  const dir = path.join(workspace, JOBS_DIR);
  fss.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${state.id}.tmp-${process.pid}`);
  fss.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fss.renameSync(tmp, stateFile(workspace, state.id));
  return state;
}

function publicState(state) {
  // The on-disk shape is the public shape; strip nothing, but never leak internals.
  return { ...state };
}

// Live jobs in this process: id -> { controller?, child?, promise }.
const live = new Map();

function setStatus(workspace, state, status, extra = {}) {
  Object.assign(state, extra, { status, updatedAt: new Date().toISOString() });
  if (status === 'running' && !state.startedAt) state.startedAt = state.updatedAt;
  if (TERMINAL.has(status) && !state.finishedAt) state.finishedAt = state.updatedAt;
  return persist(workspace, state).catch(() => state);
}

/**
 * Start a background job running an async function.
 *   startJob(workspace, { kind, label, run }) -> id (synchronously returned; the
 *   work itself is fire-and-forget — the caller never awaits it).
 * `run` receives a handle { signal, onProgress(note) }: aborting the signal
 * (via cancelJob) should make run stop; onProgress(note) records a short
 * progress note on the durable state. run's return value, when JSON
 * serialisable, is saved to <id>.result.json. A throw becomes 'failed';
 * an abort (signal aborted, or an AbortError) becomes 'cancelled'.
 */
export function startJob(workspace, { kind = 'custom', label = '', run } = {}) {
  if (typeof run !== 'function') throw new Error('startJob needs a `run` function.');
  const now = new Date().toISOString();
  const state = {
    id: newJobId(),
    kind,
    label: String(label ?? ''),
    status: 'queued',
    progress: null,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    error: null,
  };
  const controller = new AbortController();
  const handle = {
    signal: controller.signal,
    onProgress: (note) => {
      state.progress = { note: String(note ?? ''), updatedAt: new Date().toISOString() };
      void persist(workspace, state);
    },
  };
  persistSync(workspace, state);
  const promise = (async () => {
    // 'queued' is already on disk (persistSync above), so getJob works from
    // the moment the id is known.
    await setStatus(workspace, state, 'running');
    try {
      const result = await run(handle);
      if (controller.signal.aborted) {
        await setStatus(workspace, state, 'cancelled', { error: 'cancelled by user' });
        return state;
      }
      if (result !== undefined) {
        try {
          await fs.writeFile(resultFile(workspace, state.id), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
          state.resultFile = `${state.id}.result.json`;
        } catch {
          // A non-serialisable result must not fail an otherwise done job.
          state.resultFile = null;
        }
      }
      await setStatus(workspace, state, 'done');
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        await setStatus(workspace, state, 'cancelled', { error: 'cancelled by user' });
      } else {
        await setStatus(workspace, state, 'failed', { error: String(err?.message ?? err).slice(0, 500) });
      }
    } finally {
      live.delete(state.id);
    }
    return state;
  })();
  // The caller gets the id now; the promise runs on its own. A rejection here
  // is already handled inside (failed/cancelled), so never let it surface.
  promise.catch(() => {});
  live.set(state.id, { controller, child: null, promise });
  return state.id;
}

/** Kill a process and its whole process group (POSIX) or tree (Windows) — same approach as tools/terminal.js killTree. */
function killTree(child) {
  if (!child?.pid) return;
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

/**
 * Start a long-running shell command in the background.
 *   startCommandJob(workspace, { command, args = [], cwd, label }) -> id
 * With args, the command is spawned directly (no shell); without args the
 * command string runs through the shell (like run_command). Output
 * (stdout+stderr) streams to <id>.log. Exit 0 -> 'done', anything else ->
 * 'failed' with the exit code; a spawn error -> 'failed'. Cancel kills the
 * process tree. Provider credentials are never inherited by the child.
 */
export function startCommandJob(workspace, { command, args = [], cwd, label = '' } = {}) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('startCommandJob needs a non-empty `command`.');
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new Error('`args` must be an array of strings.');
  const now = new Date().toISOString();
  const state = {
    id: newJobId(),
    kind: 'command',
    label: String(label ?? command).slice(0, 200),
    status: 'queued',
    progress: null,
    command,
    args,
    cwd: cwd ?? workspace,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    error: null,
  };
  const controller = new AbortController();
  let cancelled = false;
  persistSync(workspace, state);
  const promise = (async () => {
    // 'queued' is already on disk (persistSync above).
    const env = { ...process.env };
    delete env.PUTER_AUTH_TOKEN;
    delete env.GEMINI_API_KEY;
    delete env.OPENAI_API_KEY;
    let child;
    try {
      child = spawn(command, args, {
        cwd: state.cwd,
        shell: args.length === 0,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      await setStatus(workspace, state, 'failed', { error: `failed to start: ${err?.message ?? err}` });
      return state;
    }
    const entry = live.get(state.id);
    if (entry) entry.child = child;
    await setStatus(workspace, state, 'running');
    const logStream = (await fs.open(logFile(workspace, state.id), 'a')).createWriteStream();
    const append = (chunk) => {
      if (!logStream.destroyed) logStream.write(chunk);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const outcome = await new Promise((resolve) => {
      child.on('error', (err) => resolve({ error: err.message }));
      child.on('close', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }));
    });
    controller.signal.removeEventListener('abort', onAbort);
    logStream.end();
    await new Promise((r) => logStream.on('finish', r).on('error', r));
    if (cancelled || controller.signal.aborted) {
      await setStatus(workspace, state, 'cancelled', { exitCode: outcome.exitCode ?? null, error: 'cancelled by user' });
    } else if (outcome.error) {
      await setStatus(workspace, state, 'failed', { error: `failed to start: ${outcome.error}` });
    } else if (outcome.exitCode === 0) {
      await setStatus(workspace, state, 'done', { exitCode: 0 });
    } else {
      await setStatus(workspace, state, 'failed', { exitCode: outcome.exitCode, error: `exit code ${outcome.exitCode}${outcome.signal ? ` (signal ${outcome.signal})` : ''}` });
    }
    live.delete(state.id);
    return state;
  })();
  promise.catch(() => {});
  live.set(state.id, { controller, child: null, promise });
  return state.id;
}

/** Last saved state for a job, even after a restart. Returns null for an unknown or malformed id. */
export async function getJob(workspace, id) {
  if (!isValidJobId(id)) return null;
  try {
    return publicState(JSON.parse(await fs.readFile(stateFile(workspace, id), 'utf8')));
  } catch {
    return null;
  }
}

/** All jobs, newest first. Broken state files are skipped. */
export async function listJobs(workspace) {
  let files = [];
  try {
    files = (await fs.readdir(path.join(workspace, JOBS_DIR))).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const jobs = [];
  for (const f of files) {
    try {
      jobs.push(JSON.parse(await fs.readFile(path.join(workspace, JOBS_DIR, f), 'utf8')));
    } catch {
      /* skip broken */
    }
  }
  return jobs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/**
 * Cancel a job. A live job is aborted (function) or killed with its process
 * tree (command); its own completion handler then records 'cancelled'.
 * A non-live job still 'queued'/'running' on disk (e.g. after a restart,
 * where its process is gone) is marked 'cancelled' on disk directly.
 * Terminal jobs are returned unchanged. Returns the resulting state, or
 * null for an unknown id.
 */
export async function cancelJob(workspace, id) {
  if (!isValidJobId(id)) return null;
  const entry = live.get(id);
  if (entry) {
    entry.controller.abort();
    if (entry.child) killTree(entry.child);
    // The job's own completion path persists 'cancelled' and resolves the
    // promise; await it (bounded) so the caller sees the final state. A
    // function job that ignores its signal may never settle — then return
    // whatever is on disk rather than hanging.
    await Promise.race([entry.promise, new Promise((r) => setTimeout(r, 5000))]);
    return (await getJob(workspace, id)) ?? null;
  }
  const state = await getJob(workspace, id);
  if (!state) return null;
  if (TERMINAL.has(state.status)) return state;
  await setStatus(workspace, state, 'cancelled', { error: 'cancelled by user' });
  return state;
}

/**
 * Last output of a command job (tail of <id>.log), plus its final status.
 * Function jobs have no log; their result (if any) is in <id>.result.json
 * and is returned as `result` when present.
 */
export async function readJobOutput(workspace, id, { tailLines = 50 } = {}) {
  if (!isValidJobId(id)) return null;
  const state = await getJob(workspace, id);
  if (!state) return null;
  let output = '';
  try {
    const text = await fs.readFile(logFile(workspace, id), 'utf8');
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    output = lines.slice(-Math.max(0, tailLines)).join('\n');
  } catch {
    output = '';
  }
  let result;
  try {
    result = JSON.parse(await fs.readFile(resultFile(workspace, id), 'utf8'));
  } catch {
    result = undefined;
  }
  return { job_id: id, status: state.status, progress: state.progress, exitCode: state.exitCode, error: state.error, output, result };
}

/**
 * Await a job reaching a terminal status. Tests only: polls the durable
 * state (so it works across restarts too). Throws on timeout.
 */
export async function waitForJob(workspace, id, { timeoutMs = 30000, pollMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await getJob(workspace, id);
    // A null read before the deadline just means the state file has not
    // landed yet (or is mid-rename) — keep waiting; only the deadline
    // decides the id does not exist.
    if (state && TERMINAL.has(state.status)) return state;
    if (Date.now() >= deadline) {
      if (!state) throw new Error(`No job "${id}".`);
      throw new Error(`Timed out waiting for job "${id}" (still ${state.status} after ${timeoutMs} ms).`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
