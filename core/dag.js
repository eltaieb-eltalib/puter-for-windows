// Workflow DAG engine (Phase 1): deterministic, resumable workflows with
// dependencies, per-step retry and alternative-adapter fallback.
//
// What already existed: core/workflows.js (linear workflows: save/load/list,
// {{params}} templating via fill(), secret refusal, fragile GUI steps) and
// tools/workflow.js workflow_run (sequential replay, approval gate, from_step
// resume, per-step task checkpoint). What was missing: dependencies between
// steps (a DAG, not a list), a retry policy per step, an alternative tool to
// try when a step fails, and durable per-step state so a run resumes exactly
// where it stopped instead of replaying from a step number.
//
// A DAG workflow is plain JSON:
//   { name, params: { p: default }, steps: [
//       { id, tool, args, dependsOn: [ids], retry: { retries, baseDelayMs },
//         fallback: { tool, args }, allowFailure: false } ] }
//   args may use {{params}} and {{steps.<id>.result.<field>}} (a step's output
//   feeding a later step). No LLM is involved: the engine is deterministic.
//
// Reuses: workflows.js fill/paramsIn + writeCheckpoint (task checkpoint on
// finish), core/recovery.js (retry -> fallback -> human gate), approvals.js
// (the human gate: registry.execute still asks for risky steps one by one).
// Run state lives in <workspace>/.puter-agent/dag-runs/<runId>.json and is
// written after every step (write-then-rename), so a crash resumes cleanly.

import fs from 'node:fs/promises';
import path from 'node:path';
import { writeCheckpoint } from './workflows.js';
import { recover } from './recovery.js';

export const DAG_DIR = '.puter-agent/dag-runs';

const newRunId = () => `dag_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** Validate a DAG definition. Returns { ok, issues }. */
export function validateDag(def) {
  const issues = [];
  if (!def || typeof def !== 'object') return { ok: false, issues: ['workflow definition is not an object'] };
  if (!Array.isArray(def.steps) || !def.steps.length) return { ok: false, issues: ['workflow has no steps'] };
  const ids = new Set();
  for (const [i, s] of def.steps.entries()) {
    if (!s || typeof s !== 'object') {
      issues.push(`step ${i + 1}: not an object`);
      continue;
    }
    if (typeof s.id !== 'string' || !s.id) issues.push(`step ${i + 1}: missing id`);
    else if (ids.has(s.id)) issues.push(`duplicate step id "${s.id}"`);
    else ids.add(s.id);
    if (typeof s.tool !== 'string' || !s.tool) issues.push(`step ${s.id ?? i + 1}: missing tool`);
    if (s.args !== undefined && (typeof s.args !== 'object' || s.args === null || Array.isArray(s.args))) issues.push(`step ${s.id ?? i + 1}: args must be an object`);
    if (s.dependsOn !== undefined && !Array.isArray(s.dependsOn)) issues.push(`step ${s.id ?? i + 1}: dependsOn must be an array`);
    if (s.retry !== undefined && (typeof s.retry !== 'object' || s.retry === null)) issues.push(`step ${s.id ?? i + 1}: retry must be an object`);
    if (s.fallback !== undefined && typeof s.fallback?.tool !== 'string') issues.push(`step ${s.id ?? i + 1}: fallback needs a tool`);
  }
  for (const s of def.steps) {
    if (!s || !Array.isArray(s.dependsOn)) continue;
    for (const dep of s.dependsOn) {
      if (!ids.has(dep)) issues.push(`step "${s.id}": depends on unknown step "${dep}"`);
      if (dep === s.id) issues.push(`step "${s.id}": depends on itself`);
    }
  }
  if (!issues.length) {
    try {
      topoOrder(def.steps);
    } catch (err) {
      issues.push(String(err?.message ?? err));
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Topological order (Kahn, stable by declaration order). Throws on a cycle. */
export function topoOrder(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const indegree = new Map(steps.map((s) => [s.id, (s.dependsOn ?? []).length]));
  const ready = steps.filter((s) => indegree.get(s.id) === 0).map((s) => s.id);
  const order = [];
  while (ready.length) {
    const id = ready.shift();
    order.push(byId.get(id));
    for (const s of steps) {
      if (!(s.dependsOn ?? []).includes(id)) continue;
      indegree.set(s.id, indegree.get(s.id) - 1);
      if (indegree.get(s.id) === 0) ready.push(s.id);
    }
  }
  if (order.length !== steps.length) throw new Error('workflow has a dependency cycle');
  return order;
}

function lookup(values, dotted) {
  let cur = values;
  for (const part of dotted.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function deepMap(v, f) {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => deepMap(x, f));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepMap(x, f)]));
  return v;
}

/**
 * Render {{params}} and {{steps.<id>.result.<field>}} in args. Unknown
 * placeholders are left as-is so the tool validation reports them.
 */
export function renderArgs(args, values) {
  return deepMap(args, (s) =>
    s.replace(/\{\{([A-Za-z0-9_.]+)\}\}/g, (m, name) => {
      const v = lookup(values, name);
      return v === undefined ? m : typeof v === 'string' ? v : JSON.stringify(v);
    }),
  );
}

const runFile = (workspace, runId) => path.join(workspace, DAG_DIR, `${runId}.json`);

async function persist(workspace, state) {
  const dir = path.join(workspace, DAG_DIR);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${state.runId}.tmp-${process.pid}`);
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmp, runFile(workspace, state.runId));
  return state;
}

export async function loadDagRun(workspace, runId) {
  try {
    return JSON.parse(await fs.readFile(runFile(workspace, runId), 'utf8'));
  } catch {
    return null;
  }
}

export async function listDagRuns(workspace) {
  let files = [];
  try {
    files = (await fs.readdir(path.join(workspace, DAG_DIR))).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const runs = [];
  for (const f of files) {
    try {
      runs.push(JSON.parse(await fs.readFile(path.join(workspace, DAG_DIR, f), 'utf8')));
    } catch {
      /* skip broken */
    }
  }
  return runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
}

/**
 * Run a DAG workflow. registry is the ToolRegistry (or any { execute(name, args, ctx) }).
 * Returns the run state { runId, name, status, steps: { id: {...} }, ... }.
 * status: 'done' | 'failed' | 'needs_human'. Resume with { resumeRunId }:
 * steps already 'done' are skipped and their stored results feed later steps.
 */
export async function runDag({ workspace, def, params = {}, registry, ctx = {}, resumeRunId = null, onStep } = {}) {
  const validation = validateDag(def);
  if (!validation.ok) throw new Error(`Invalid workflow: ${validation.issues.join('; ')}`);
  const order = topoOrder(def.steps);

  let state;
  if (resumeRunId) {
    state = await loadDagRun(workspace, resumeRunId);
    if (!state) throw new Error(`No DAG run "${resumeRunId}".`);
    if (state.name !== def.name) throw new Error(`Run "${resumeRunId}" is for workflow "${state.name}", not "${def.name}".`);
    state.status = 'running';
    state.updatedAt = new Date().toISOString();
  } else {
    state = {
      runId: newRunId(),
      name: def.name ?? 'workflow',
      status: 'running',
      params,
      definition: def,
      steps: Object.fromEntries(def.steps.map((s) => [s.id, { status: 'pending', attempts: 0 }])),
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }
  await persist(workspace, state);

  const values = { ...params, steps: {} };
  // Steps that never run because an earlier step stopped the run are 'skipped',
  // not 'pending' — the run is over, nothing is waiting for them.
  const markRemainingSkipped = (reason) => {
    for (const s of order) {
      if (state.steps[s.id].status === 'pending') state.steps[s.id] = { status: 'skipped', error: reason };
    }
  };
  for (const s of order) {
    const st = state.steps[s.id];
    if (st.status === 'done' && st.result !== undefined) {
      values.steps[s.id] = { result: st.result };
      continue;
    }
    // A failed dependency means this step can never run: skip it.
    const failedDep = (s.dependsOn ?? []).find((d) => state.steps[d]?.status !== 'done');
    if (failedDep) {
      state.steps[s.id] = { status: 'skipped', error: `dependency "${failedDep}" did not complete` };
      await persist(workspace, state);
      continue;
    }
    const args = renderArgs(s.args ?? {}, values);
    const fallbackArgs = s.fallback ? renderArgs(s.fallback.args ?? s.args ?? {}, values) : null;
    const outcome = await recover(
      async () => {
        const r = await registry.execute(s.tool, args, ctx);
        if (!r.ok) throw new Error(r.error ?? `tool "${s.tool}" failed`);
        return r.result ?? {};
      },
      {
        retries: s.retry?.retries ?? 1,
        baseDelayMs: s.retry?.baseDelayMs ?? 500,
        fallbacks: s.fallback
          ? [
              {
                name: `fallback:${s.fallback.tool}`,
                fn: async () => {
                  const r = await registry.execute(s.fallback.tool, fallbackArgs, ctx);
                  if (!r.ok) throw new Error(r.error ?? `fallback tool "${s.fallback.tool}" failed`);
                  return r.result ?? {};
                },
              },
            ]
          : [],
      },
    );
    state.steps[s.id] = {
      status: outcome.status === 'ok' ? 'done' : outcome.status === 'needs_human' ? 'needs_human' : 'failed',
      attempts: outcome.attempts ?? 1,
      ...(outcome.status === 'ok' ? { result: outcome.result, via: outcome.via ?? s.tool } : { error: outcome.error, kind: outcome.kind }),
    };
    if (outcome.status === 'ok') values.steps[s.id] = { result: outcome.result };
    state.updatedAt = new Date().toISOString();
    await persist(workspace, state);
    onStep?.(s, state.steps[s.id]);
    if (outcome.status === 'needs_human') {
      state.status = 'needs_human';
      markRemainingSkipped(`run stopped: step "${s.id}" needs a human (${outcome.kind})`);
      state.updatedAt = new Date().toISOString();
      await persist(workspace, state);
      return state;
    }
    if (outcome.status !== 'ok' && !s.allowFailure) {
      state.status = 'failed';
      markRemainingSkipped(`run stopped: step "${s.id}" failed (${outcome.error})`);
      state.updatedAt = new Date().toISOString();
      await persist(workspace, state);
      await writeCheckpoint(workspace, { goal: `dag ${state.name}`, done: Object.entries(state.steps).filter(([, v]) => v.status === 'done').map(([id]) => id), next: `fix step "${s.id}" (${outcome.error}) then resume run ${state.runId}`, status: 'failed', notes: outcome.error }).catch(() => {});
      return state;
    }
  }
  const failed = Object.values(state.steps).some((s) => s.status === 'failed');
  state.status = failed ? 'done_with_failures' : 'done';
  state.updatedAt = new Date().toISOString();
  await persist(workspace, state);
  await writeCheckpoint(workspace, { goal: `dag ${state.name}`, done: [`all steps (${state.status})`], next: '', status: state.status === 'done' ? 'done' : 'in_progress' }).catch(() => {});
  return state;
}

/** A saved linear workflow (core/workflows.js) as a chain DAG: step N depends on N-1. */
export function linearToDag(wf) {
  const steps = (wf.steps ?? []).map((s, i) => ({
    id: `step-${i + 1}`,
    tool: s.tool,
    args: s.args ?? {},
    dependsOn: i === 0 ? [] : [`step-${i}`],
    fragile: Boolean(s.fragile),
  }));
  return { name: wf.name ?? wf.id ?? 'workflow', params: Object.fromEntries((wf.params ?? []).map((p) => [p, undefined])), steps };
}
