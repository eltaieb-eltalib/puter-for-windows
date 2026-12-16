import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Tool health check: fast, side-effect free, warning only — it never blocks a run.
// For every tool it reports { name, status: 'ok'|'degraded'|'missing', reason }:
//   missing  - the definition itself is incomplete (no name, no description, no execute())
//   degraded - defined, but something it needs is absent: a declared env key, a binary
//              on PATH, or a module (optional dependency). Provider tools without their
//              key land here, never as 'missing': the tool exists, it just cannot run yet.
//   ok       - defined and everything it declares is present.
//
// A tool declares what it needs with an optional `requires` field:
//   requires: { env: ['SOME_API_KEY'], binaries: ['puter-vm'], modules: ['playwright-core'] }
// No built-in tool currently declares an env key (web search/fetch use public endpoints
// and need no key); qemu tools declare the `puter-vm` binary, browser tools declare
// the `playwright-core` module. Anything without `requires` is checked on its
// definition alone.

const require = createRequire(import.meta.url);

/** True when `binary` is an executable file on PATH (checked with fs only, no subprocess). */
export function binaryOnPath(binary) {
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      fs.accessSync(path.join(dir, binary), fs.constants.X_OK);
      return true;
    } catch {
      /* not here */
    }
  }
  return false;
}

/** True when the module resolves from this package (optional dependency installed). */
export function moduleAvailable(name) {
  try {
    require.resolve(name);
    return true;
  } catch {
    return false;
  }
}

function definitionProblems(tool) {
  const problems = [];
  if (!tool || typeof tool.name !== 'string' || !tool.name) problems.push('no name');
  if (typeof tool?.description !== 'string' || !tool.description.trim()) problems.push('no description');
  if (typeof tool?.execute !== 'function') problems.push('no execute()');
  return problems;
}

/** Check one tool object. `env` is injectable so tests can simulate a missing key. */
export function checkTool(tool, { env = process.env } = {}) {
  const name = typeof tool?.name === 'string' && tool.name ? tool.name : String(tool?.name ?? '(unnamed)');
  const missing = definitionProblems(tool);
  if (missing.length) return { name, status: 'missing', reason: `incomplete definition: ${missing.join(', ')}` };
  const degraded = [];
  if (tool.parameters === undefined || tool.parameters === null || typeof tool.parameters !== 'object') {
    degraded.push('parameters schema missing');
  }
  const requires = tool.requires ?? {};
  for (const key of requires.env ?? []) {
    if (!env[key]) degraded.push(`needs env ${key}`);
  }
  for (const binary of requires.binaries ?? []) {
    if (!binaryOnPath(binary)) degraded.push(`needs binary "${binary}" on PATH`);
  }
  for (const mod of requires.modules ?? []) {
    if (!moduleAvailable(mod)) degraded.push(`needs module "${mod}" (optional dependency not installed)`);
  }
  if (degraded.length) return { name, status: 'degraded', reason: degraded.join('; ') };
  return { name, status: 'ok', reason: 'ready' };
}

/** Check a registry (with .list()) or a plain array of tool objects. */
export function checkTools(registry, opts) {
  const list = Array.isArray(registry) ? registry : typeof registry?.list === 'function' ? registry.list() : [];
  return list.map((tool) => checkTool(tool, opts));
}

/** Counts for a checkTools result: { total, ok, degraded, missing }. */
export function summarizeHealth(results) {
  const summary = { total: results.length, ok: 0, degraded: 0, missing: 0 };
  for (const r of results) {
    if (r.status === 'ok') summary.ok++;
    else if (r.status === 'degraded') summary.degraded++;
    else summary.missing++;
  }
  return summary;
}
