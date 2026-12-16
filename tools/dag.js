import { ToolError } from '../utils/errors.js';
import { requireApproval } from './helpers.js';
import { loadWorkflow, paramsIn, fill } from '../core/workflows.js';
import { runDag, validateDag, loadDagRun, listDagRuns, linearToDag } from '../core/dag.js';
import { wrapUntrusted } from '../computer/untrusted.js';

// DAG workflow tools (Phase 1). dag_run executes a workflow as a DAG — steps
// run in dependency order, each with its own retry policy and optional
// fallback tool; per-step state is persisted, so dag_resume continues exactly
// where a run stopped. A saved linear workflow (workflow_save) runs as a
// chain DAG (step N depends on N-1); pass `steps` for a real DAG with
// dependsOn. Human gates are inherited: risky steps still ask one by one
// through the normal approvals, and a CAPTCHA/OTP step stops the run with
// status 'needs_human' instead of being retried.

function showRun(state) {
  const lines = Object.entries(state.steps).map(([id, s]) => `  ${id}: ${s.status}${s.via && s.via !== id ? ` (via ${s.via})` : ''}${s.error ? ` — ${String(s.error).slice(0, 120)}` : ''}`);
  return `run ${state.runId} (${state.name}): ${state.status}\n${lines.join('\n')}`;
}

const runTool = {
  name: 'dag_run',
  description: 'Run a workflow as a DAG: steps execute in dependency order, each with retry + optional fallback tool, per-step state saved so a failed run resumes with dag_resume. Give `name` for a saved workflow (runs as a chain) or `steps` for a DAG: [{id, tool, args, dependsOn:[ids], retry:{retries}, fallback:{tool, args}, allowFailure}]. Args may use {{params}} and {{steps.<id>.result.<field>}}. Shows the plan and asks first; a CAPTCHA/OTP/payment step stops the run as needs_human instead of retrying.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Saved workflow name (workflow_list).' },
      params: { type: 'object', description: 'Parameter values for {{...}} placeholders.' },
      steps: { type: 'array', description: 'Inline DAG steps (alternative to name).' },
      dry_run: { type: 'boolean' },
    },
  },
  async execute({ name, params = {}, steps, dry_run = false }, ctx) {
    let def;
    if (steps) {
      def = { name: name ?? 'inline-dag', steps };
    } else {
      if (!name) throw new ToolError('dag_run needs a saved workflow `name` or inline `steps`.');
      const wf = await loadWorkflow(ctx.guard.root, name);
      if (!wf) throw new ToolError(`No workflow named "${name}". Use workflow_list.`);
      const missing = paramsIn(wf.steps).filter((p) => params[p] === undefined);
      if (missing.length) throw new ToolError(`Missing parameter(s): ${missing.join(', ')}. Ask the user for them (never invent file names).`);
      def = linearToDag(wf);
      def.steps = def.steps.map((s) => ({ ...s, args: fill(s.args, params) }));
      params = {};
    }
    const validation = validateDag(def);
    if (!validation.ok) throw new ToolError(`Invalid workflow: ${validation.issues.join('; ')}`);
    const show = def.steps.map((s) => `${s.id}: ${s.tool} ${JSON.stringify(s.args).slice(0, 120)}${(s.dependsOn ?? []).length ? ` [after ${(s.dependsOn ?? []).join(', ')}]` : ''}${s.fallback ? ` [fallback: ${s.fallback.tool}]` : ''}`);
    if (dry_run) return { plan: wrapUntrusted(show.join('\n'), `dag ${def.name}`), steps: def.steps.length, summary: `dry run: ${def.steps.length} steps` };
    await requireApproval(ctx, 'workflowRun', `Run DAG workflow "${def.name}" (${def.steps.length} steps):\n${show.slice(0, 12).map((l) => `    ${l}`).join('\n')}${def.steps.length > 12 ? '\n    ...' : ''}`);
    const state = await runDag({ workspace: ctx.guard.root, def, params, registry: ctx.registry, ctx });
    return { runId: state.runId, status: state.status, steps: state.steps, summary: showRun(state) };
  },
};

const resumeTool = {
  name: 'dag_resume',
  description: 'Resume a DAG run that stopped (failed or needs_human): steps already done are skipped, the rest run again. Use the runId from dag_run / dag_status.',
  parameters: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
  async execute({ runId }, ctx) {
    const prev = await loadDagRun(ctx.guard.root, runId);
    if (!prev) throw new ToolError(`No DAG run "${runId}". Use dag_status to list runs.`);
    if (prev.status === 'done') return { runId, status: 'done', summary: `run ${runId} already finished.` };
    const def = { name: prev.name, steps: prev.definition?.steps ?? null };
    if (!def.steps) {
      throw new ToolError(`Run "${runId}" was saved without its workflow definition; re-run it with dag_run instead.`);
    }
    await requireApproval(ctx, 'workflowRun', `Resume DAG run ${runId} ("${prev.name}", status ${prev.status}):\n${Object.entries(prev.steps).filter(([, s]) => s.status !== 'done').map(([id, s]) => `    ${id}: ${s.status}${s.error ? ` — ${String(s.error).slice(0, 100)}` : ''}`).join('\n')}`);
    const state = await runDag({ workspace: ctx.guard.root, def, params: prev.params ?? {}, registry: ctx.registry, ctx, resumeRunId: runId });
    return { runId: state.runId, status: state.status, steps: state.steps, summary: showRun(state) };
  },
};

const statusTool = {
  name: 'dag_status',
  description: 'Show DAG runs (newest first), or one run by runId: per-step status, errors, and what is left to do.',
  readOnly: true,
  parameters: { type: 'object', properties: { runId: { type: 'string' } } },
  async execute({ runId }, ctx) {
    if (runId) {
      const state = await loadDagRun(ctx.guard.root, runId);
      if (!state) throw new ToolError(`No DAG run "${runId}".`);
      return { run: state, summary: showRun(state) };
    }
    const runs = await listDagRuns(ctx.guard.root);
    const lines = runs.slice(0, 20).map((r) => `${r.runId}: ${r.name} — ${r.status} (${Object.values(r.steps ?? {}).filter((s) => s.status === 'done').length}/${Object.keys(r.steps ?? {}).length} steps)`);
    return { count: runs.length, runs: wrapUntrusted(lines.join('\n') || '(none)', 'dag runs'), summary: `${runs.length} DAG run(s)` };
  },
};

export const dagTools = [runTool, resumeTool, statusTool];
