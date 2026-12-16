// Verification Engine: independent proof that a run's deliverables exist and
// are what they claim to be — BEFORE the agent tells the user "done".
// The old VerifyTracker only nudged the model ("you changed code, run it");
// this engine re-reads the finished artefacts from disk itself and returns
// a pass/fail verdict the agent must report honestly:
//   - every file the run changed: exists, non-empty, and structurally valid
//     for its type (JS parses, JSON parses, PDF/DOCX headers are real)
//   - claimed content: a file that should contain X actually contains X
//   - optionally: the project's test suite passes (off by default — slow)
// A failed check never throws: it is a failed CHECK, reported in the verdict.
// The agent gate (core/agent.js) appends a clear failure block to the final
// answer instead of reporting success that did not happen.

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';

function run(cmd, args, { cwd, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), timedOut: Boolean(err?.killed) });
    });
    child.on('error', (err) => resolve({ code: 1, stdout: '', stderr: String(err?.message ?? err), timedOut: false }));
  });
}

const normText = (s) => String(s ?? '').replace(/[\u202a-\u202e\u200e\u200f]/g, '').replace(/\s+/g, ' ').trim();

/** Resolve a change/display path against the workspace root. */
export function resolveCheckPath(root, p) {
  const raw = String(p ?? '');
  if (!raw) return null;
  const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // outside the workspace
  return { abs, rel: rel.split(path.sep).join('/') };
}

/**
 * One file, checked independently from disk. Returns a check object:
 * { name, ok, detail }. `contains` is a substring that must be present
 * (tolerant of bidi marks/whitespace); `minBytes` defaults to 1.
 */
export async function checkFile(root, file, { contains, minBytes = 1 } = {}) {
  const name = `file ${file?.path ?? file}`;
  const resolved = resolveCheckPath(root, typeof file === 'string' ? file : file?.path);
  if (!resolved) return { name, ok: false, detail: 'path is outside the workspace' };
  let buf;
  try {
    buf = await fs.readFile(resolved.abs);
  } catch {
    return { name, ok: false, detail: `missing: ${resolved.rel} does not exist` };
  }
  if (buf.length < minBytes) return { name, ok: false, detail: `${resolved.rel} is empty (${buf.length} bytes)` };
  const ext = path.extname(resolved.rel).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(buf.toString('utf8'));
    } catch (err) {
      return { name, ok: false, detail: `${resolved.rel} is not valid JSON: ${err.message}` };
    }
  } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const r = await run(process.execPath, ['--check', resolved.abs]);
    if (r.code !== 0) return { name, ok: false, detail: `${resolved.rel} does not parse: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 3).join(' ')}` };
  } else if (ext === '.pdf') {
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return { name, ok: false, detail: `${resolved.rel} is not a PDF file` };
  } else if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') {
    if (buf.subarray(0, 4).toString('latin1') !== 'PK\x03\x04') return { name, ok: false, detail: `${resolved.rel} is not a valid Office (ZIP) file` };
  }
  if (contains !== undefined && contains !== '') {
    const text = normText(buf.toString('utf8'));
    if (!text.includes(normText(contains))) return { name, ok: false, detail: `${resolved.rel} does not contain "${String(contains).slice(0, 80)}"` };
  }
  return { name, ok: true, detail: `${resolved.rel} (${buf.length} bytes)` };
}

/** Run the project's test suite (npm test) and report its pass/fail counts. */
export async function checkTests(root, { timeoutMs = 300000 } = {}) {
  const name = 'project tests (npm test)';
  let pkg;
  try {
    pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  } catch {
    return { name, ok: false, detail: 'no package.json in the workspace' };
  }
  if (!pkg.scripts?.test) return { name, ok: false, detail: 'package.json has no test script' };
  const r = await run('npm', ['test'], { cwd: root, timeoutMs });
  const tail = `${r.stdout}\n${r.stderr}`.slice(-3000);
  const pass = tail.match(/pass (\d+)/)?.[1];
  const fail = tail.match(/fail (\d+)/)?.[1];
  if (r.code === 0 && fail === '0') return { name, ok: true, detail: `npm test passed${pass ? ` (${pass} passed)` : ''}` };
  return { name, ok: false, detail: `npm test failed (exit ${r.code}${pass !== undefined ? `, ${pass} passed` : ''}${fail !== undefined ? `, ${fail} failed` : ''})` };
}

/** Check every file a run changed (ctx.changes: [{ action, path }]). Deleted files must be gone, created directories must exist, everything else must exist and be valid. */
export async function verifyChanges(root, changes = []) {
  const checks = [];
  const seen = new Set();
  for (const c of Array.isArray(changes) ? changes : []) {
    const p = typeof c === 'string' ? c : c?.path;
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const action = typeof c === 'string' ? '' : c?.action ?? '';
    if (action === 'deleted') checks.push(await checkGone(root, p));
    else if (action === 'created-dir') checks.push(await checkDir(root, p));
    else checks.push(await checkFile(root, p));
  }
  return summarize(checks);
}

/** A file that should be gone: ok when it does not exist. */
export async function checkGone(root, p) {
  const name = `file ${p} deleted`;
  const resolved = resolveCheckPath(root, p);
  if (!resolved) return { name, ok: false, detail: 'path is outside the workspace' };
  try {
    await fs.stat(resolved.abs);
    return { name, ok: false, detail: `${resolved.rel} still exists` };
  } catch {
    return { name, ok: true, detail: `${resolved.rel} is gone` };
  }
}

/** A directory that should exist. */
export async function checkDir(root, p) {
  const name = `directory ${p}`;
  const resolved = resolveCheckPath(root, p);
  if (!resolved) return { name, ok: false, detail: 'path is outside the workspace' };
  try {
    const stat = await fs.stat(resolved.abs);
    if (!stat.isDirectory()) return { name, ok: false, detail: `${resolved.rel} is not a directory` };
    return { name, ok: true, detail: `${resolved.rel} exists` };
  } catch {
    return { name, ok: false, detail: `${resolved.rel} does not exist` };
  }
}

/** Check an explicit list of deliverables: [{ path, contains?, minBytes? }]. */
export async function verifyFiles(root, files = []) {
  const checks = [];
  for (const f of Array.isArray(files) ? files : []) checks.push(await checkFile(root, f, f ?? {}));
  return summarize(checks);
}

function summarize(checks) {
  const failed = checks.filter((c) => !c.ok);
  return { passed: failed.length === 0, checks, failed: failed.length, total: checks.length };
}

/**
 * The full pre-delivery verdict for a run: its changed files, plus the test
 * suite when requested. An empty change list passes vacuously (nothing to
 * prove) — the gate only runs when the run changed files.
 */
export async function verifyRun(root, { changes = [], runTests = false } = {}) {
  const verdict = await verifyChanges(root, changes);
  if (runTests) {
    const t = await checkTests(root);
    verdict.checks.push(t);
    if (!t.ok) verdict.failed += 1;
    verdict.total = verdict.checks.length;
    verdict.passed = verdict.failed === 0;
  }
  return verdict;
}
