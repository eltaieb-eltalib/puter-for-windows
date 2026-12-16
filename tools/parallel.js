// Model tools for the Parallel Engine (v1): batch_run / batch_status / batch_cancel.
//
// Registration is NOT done here and NOT in tools/index.js by this file:
// export `parallelTools` and let the coordinator register them
// (registry.registerAll(parallelTools, 'tools/parallel.js')).
//
// batch_run starts the batch in the background and returns { batch_id }
// immediately — the main agent stays free to keep talking while the units
// run. The merge gate (Permissions.confirm('mergeBatch', ...)) runs inside
// the coordinator; a durable "always" rule for mergeBatch skips the prompt.

import { ToolError } from '../utils/errors.js';
import { runBatch, getBatch, cancelBatch, newBatchId } from '../core/parallel/coordinator.js';
import { decomposeTask } from '../core/parallel/decomposition.js';

const UNITS_HINT = 'units: [{ agent_id, task, allowed_paths: ["<relative dir or file>", ...], success_criteria: ["...", ...], budget: { max_iterations, max_tokens }, dependsOn?: ["<agent_id>"], verifyCommand?: "<command run inside the unit worktree>" }]. allowed_paths of two units must never overlap.';

const batchRunTool = {
  name: 'batch_run',
  description: `Run a task as parallel worker units (v1). Each unit works alone in its own git worktree, is verified, then merged in dependency order. Returns { batch_id } at once and runs in the background — follow it with batch_status. ${UNITS_HINT}`,
  parameters: {
    type: 'object',
    properties: {
      goal: { type: 'string', description: 'Short description of the whole batch (shown in the UI).' },
      units: {
        type: 'array',
        description: 'The units to run in parallel.',
        items: {
          type: 'object',
          properties: {
            agent_id: { type: 'string' },
            task: { type: 'string' },
            allowed_paths: { type: 'array', items: { type: 'string' } },
            success_criteria: { type: 'array', items: { type: 'string' } },
            budget: { type: 'object', properties: { max_iterations: { type: 'integer' }, max_tokens: { type: 'integer' } } },
            dependsOn: { type: 'array', items: { type: 'string' } },
            verifyCommand: { type: 'string' },
          },
        },
      },
    },
    required: ['goal', 'units'],
  },
  async execute({ goal, units }, ctx) {
    if (!ctx.provider || !ctx.registry) throw new ToolError('Parallel batches need a provider and a tool registry.');
    if (!Array.isArray(units) || !units.length) throw new ToolError(`batch_run needs at least one unit. ${UNITS_HINT}`);
    const batchId = newBatchId();
    const settings = ctx.settings ?? {};
    const maxParallel = Number(settings.parallel?.maxParallel ?? 3) || 3;
    // Fire-and-forget on purpose: the batch runs detached; the caller gets
    // the id now. Any failure is persisted to the batch state file (runBatch
    // never lets a rejection escape unrecorded).
    runBatch({
      workspace: ctx.guard.root,
      units,
      goal,
      provider: ctx.provider,
      registry: ctx.registry,
      settings,
      model: ctx.model,
      permissions: ctx.permissions ?? null,
      maxParallel,
      batchId,
    }).catch(() => {});
    return {
      batch_id: batchId,
      summary: `Batch ${batchId} started in the background (${units.length} unit(s), up to ${maxParallel} in parallel). Use batch_status to follow it.`,
    };
  },
};

const batchStatusTool = {
  name: 'batch_status',
  readOnly: true,
  description: 'Status of a parallel batch: the batch status and every unit (pending | running | testing | merging | done | failed | blocked), with reports, merged files and errors.',
  parameters: {
    type: 'object',
    properties: {
      batch_id: { type: 'string', description: 'The batch id returned by batch_run.' },
    },
    required: ['batch_id'],
  },
  async execute({ batch_id }, ctx) {
    const state = await getBatch(ctx.guard.root, batch_id);
    if (!state) throw new ToolError(`No batch "${batch_id}".`);
    return {
      batch_id: state.batch_id,
      status: state.status,
      goal: state.goal ?? null,
      totalTokens: state.totalTokens ?? 0,
      error: state.error ?? null,
      result: state.result ?? null,
      units: Object.values(state.units ?? {}).map((u) => ({
        agent_id: u.agent_id,
        status: u.status,
        attempts: u.attempts ?? 0,
        tokens: u.tokens ?? 0,
        changedFiles: u.changedFiles ?? [],
        mergedFiles: u.mergedFiles ?? [],
        error: u.error ?? null,
        report: u.report ?? null,
      })),
    };
  },
};

const batchCancelTool = {
  name: 'batch_cancel',
  description: 'Stop a parallel batch, or one unit of it (unit_id). Running units are aborted and their worktrees cleaned up; a blocked unit keeps its worktree for inspection.',
  parameters: {
    type: 'object',
    properties: {
      batch_id: { type: 'string', description: 'The batch id returned by batch_run.' },
      unit_id: { type: 'string', description: 'Optional: cancel only this unit.' },
    },
    required: ['batch_id'],
  },
  async execute({ batch_id, unit_id }, ctx) {
    const state = await cancelBatch(ctx.guard.root, batch_id, { unitId: unit_id ?? null });
    if (!state) throw new ToolError(`No batch "${batch_id}".`);
    if (state.error && unit_id) throw new ToolError(state.error);
    return {
      batch_id,
      cancelled: true,
      unit_id: unit_id ?? null,
      status: state.status,
      summary: unit_id
        ? `Unit "${unit_id}" of batch ${batch_id} cancelled.`
        : `Batch ${batch_id} cancelled (status now ${state.status}).`,
    };
  },
};

/** Split a task description into parallel units (v2 Intelligence). */
const batchDecomposeTool = {
  name: 'batch_decompose',
  description: 'Split a task description into small parallel worker units (v2 automatic decomposition). Returns { units, rejected, order }: units are validated contracts ready for batch_run (task, allowed_paths, success_criteria, budget, dependsOn, verifyCommand); rejected lists the proposed units that failed validation with the reason. When units is empty the task cannot be split — do it directly instead.',
  parameters: {
    type: 'object',
    properties: {
      description: { type: 'string', description: 'The task to split, in the user\'s words.' },
    },
    required: ['description'],
  },
  async execute({ description }, ctx) {
    if (!ctx.provider) throw new ToolError('Decomposition needs a provider.');
    const out = await decomposeTask(description, { provider: ctx.provider, model: ctx.model, settings: ctx.settings ?? {} });
    return {
      ...out,
      summary: out.units.length
        ? `Split into ${out.units.length} unit(s)${out.rejected.length ? `; ${out.rejected.length} proposed unit(s) rejected` : ''}. Call batch_run with {goal, units} to run them.`
        : `Could not split the task: ${out.error ?? 'no usable units'}. Do it directly instead.`,
    };
  },
};

export const parallelTools = [batchRunTool, batchStatusTool, batchCancelTool, batchDecomposeTool];
