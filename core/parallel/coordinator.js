// Parallel Execution Coordinator (Parallel Engine v1, spec §4.3/§4.5/§4.6/§4.7).
//
//   spawn -> run -> report -> test -> merge/retry -> aggregate
//
// Execution is parallel (up to maxParallel jobs, respecting dependsOn);
// merging is ALWAYS sequential, in topological order (dependency chains
// enforce it: a unit only starts after its dependencies are merged, so a
// merge can never overtake a dependency).
//
// Design decisions (recorded, not in the spec text):
//   - Worktrees are created up front, all from the batch-start HEAD. A
//     dependent unit therefore does NOT see its dependency's merged files
//     inside its own worktree (merges are file copies, uncommitted, so a
//     later worktree cut from HEAD would not contain them either). dependsOn
//     gates START order and MERGE order, which is what v1 promises.
//   - Retry accounting (spec §4.7 gives two numbers): a TEST failure is
//     retried at most once (2 attempts total); a retryable WORKER crash
//     (classifyFailure -> 'retry') may use a 3rd attempt. A unit that
//     accumulates 3 failed attempts stops the whole batch, as does
//     "more than half the units failed".
//   - Budget: maxTotalSteps = budget.maxIterations (hard ceiling inside
//     runAgentLoop); the TOKEN ceiling is enforced by aborting the loop
//     when AgentBudget.exceeded flips (the loop's `maxTokens` parameter is
//     a per-call output cap, not a total — the budget abort is the real
//     total-token guard).
//   - Merge approval: Permissions.confirm('mergeBatch', ...) when a
//     permissions object is passed (the batch_run tool always passes
//     ctx.permissions). Without one (tests, scripts) the merge is ungated.
//   - Worktrees are removed after a successful merge or a final failure
//     (spec §4.4). A BLOCKED unit keeps its worktree so the user can
//     inspect the conflict or the out-of-scope files.
//   - Batch token totals live in the batch state/report. They are NOT
//     added to the Agent's sessionUsage: runBatch runs detached from the
//     Agent instance (the tool returns immediately), so there is no
//     sessionUsage to add to — spec §4.8's session accounting is a
//     follow-up, not wired in v1.

import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import { validateBatch, normalizeReport, normalizeAllowedPath } from './contract.js';
import { createWorktree, removeWorktree, getWorktree, isGitRepo } from './worktree.js';
import { createBudget } from './budget.js';
import { startJob, getJob, cancelJob, readJobOutput } from './jobs.js';
import { topoOrder } from '../dag.js';
import { runAgentLoop } from '../agent-loop.js';
import { buildSystemPrompt } from '../context.js';
import { PathGuard } from '../../security/path-guard.js';
import { classifyFailure } from '../recovery.js';
import { verifyUnit, mergeUnit, aggregateResults, listDirtyFiles } from './aggregator.js';
import { reviewPlan, notesForUnit } from './advisor.js';
import { reviewChanges } from './reviewer.js';
import { decideEscalation } from './escalation.js';
import { recoverStep, compactFailureContext, RECOVERY_DEFAULTS } from './failure-recovery.js';

export const BATCH_DIR = '.puter-agent/batches';
export const MAX_ATTEMPTS = 3; // total worker invocations per unit (spec §4.7 stop rule)
export const TEST_RETRY_ATTEMPTS = 2; // test-failure retries: initial + 1 (spec §4.7)
const POLL_MS = 200;
const TERMINAL_UNIT = new Set(['done', 'failed', 'blocked']);
const ACTIVE_UNIT = new Set(['pending', 'running', 'testing', 'merging']);

export function newBatchId() {
  return `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

const batchFile = (workspace, id) => path.join(workspace, BATCH_DIR, `${id}.json`);

async function persistBatch(workspace, state) {
  const dir = path.join(workspace, BATCH_DIR);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${state.batch_id}.tmp-${process.pid}`);
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmp, batchFile(workspace, state.batch_id));
  return state;
}

/**
 * Create the initial batch state SYNCHRONOUSLY (write-then-rename).
 * runBatch calls this as its very first step, before any await, so the
 * state file exists from the moment runBatch() is invoked — batch_status
 * never races a batch that batch_run already returned the id for.
 */
export function initBatchState(workspace, batchId, goal, units) {
  const now = () => new Date().toISOString();
  const state = {
    batch_id: batchId,
    goal: goal ?? null,
    status: 'pending',
    units: {},
    order: [],
    createdAt: now(),
    updatedAt: now(),
    finishedAt: null,
    totalTokens: 0,
    advisorReview: null,
    result: null,
    error: null,
  };
  for (const unit of units ?? []) {
    if (!unit?.agent_id) continue;
    state.units[unit.agent_id] = {
      agent_id: unit.agent_id,
      status: 'pending',
      attempts: 0,
      failures: 0,
      model: null,
      escalations: 0,
      escalationLog: [],
      jobId: null,
      worktree: null,
      report: null,
      changedFiles: [],
      mergedFiles: [],
      mergeId: null,
      tokens: 0,
      error: null,
      lastFailure: null,
      worktreeRemoved: false,
    };
  }
  const dir = path.join(workspace, BATCH_DIR);
  fss.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${batchId}.tmp-${process.pid}`);
  fss.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fss.renameSync(tmp, batchFile(workspace, batchId));
  return state;
}

/** Last saved state for a batch, or null. */
export async function getBatch(workspace, batchId) {
  if (typeof batchId !== 'string' || !batchId || batchId.includes('/') || batchId.includes('\\') || batchId.includes('..')) return null;
  try {
    return JSON.parse(await fs.readFile(batchFile(workspace, batchId), 'utf8'));
  } catch {
    return null;
  }
}

/** All batches, newest first. Broken state files are skipped. */
export async function listBatches(workspace) {
  let files = [];
  try {
    files = (await fs.readdir(path.join(workspace, BATCH_DIR))).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const batches = [];
  for (const f of files) {
    try {
      batches.push(JSON.parse(await fs.readFile(path.join(workspace, BATCH_DIR, f), 'utf8')));
    } catch {
      /* skip broken */
    }
  }
  return batches.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

// ---- Batch events (SSE) -------------------------------------------------
// The web server subscribes once and re-broadcasts to /events; onEvent is
// the same stream for programmatic callers. Events: batch_started,
// unit_done, unit_failed, batch_done.
const batchListeners = new Set();
export function subscribeBatchEvents(fn) {
  batchListeners.add(fn);
  return () => {
    batchListeners.delete(fn);
  };
}
function emitBatchEvent(ev) {
  for (const fn of [...batchListeners]) {
    try {
      fn(ev);
    } catch {
      /* a listener must never break a batch */
    }
  }
}

// Live batches in this process: id -> { controller }. Lets batch_cancel stop
// a running batch; after a restart the map is empty and cancelBatch marks
// the persisted state directly.
const liveBatches = new Map();

// ---- Worker unit ---------------------------------------------------------

const EXCLUDED_TOOLS = new Set(['task', 'batch_run', 'batch_status', 'batch_cancel']);
const WRITE_TOOLS = new Set(['create_file', 'edit_file', 'multi_edit', 'delete_file', 'move_file', 'create_directory']);
const PATH_ARG_KEYS = ['path', 'from', 'to', 'cwd', 'file'];

/** The tools a worker may use: everything except nesting (task, batch_*, job_*). */
function restrictedToolList(registry) {
  return registry.list().filter((t) => !EXCLUDED_TOOLS.has(t.name) && !t.name.startsWith('batch_') && !t.name.startsWith('job_'));
}

/**
 * Refuse a write whose path arguments leave allowed_paths. Returns an error
 * string or null. Shell commands (run_*) are only checked on their `cwd`
 * argument: what a shell string writes cannot be policed here — the verify
 * step (git status in the worktree) is the backstop that rejects
 * out-of-scope changes before any merge.
 */
function checkWriteAgainstAllowed(name, args, allowedPaths, guard) {
  if (!WRITE_TOOLS.has(name) && !name.startsWith('run_')) return null;
  for (const key of PATH_ARG_KEYS) {
    const v = args?.[key];
    if (typeof v !== 'string' || !v) continue;
    let resolved;
    try {
      resolved = guard.resolve(v);
    } catch (err) {
      return `refused ${name}: invalid path "${v}" (${err?.message ?? err})`;
    }
    if (!resolved.inside) return `refused ${name}: path "${v}" is outside the worktree`;
    const rel = path.relative(guard.root, resolved.real).replace(/\\/g, '/');
    const ok = (allowedPaths ?? []).some((ap) => {
      const n = normalizeAllowedPath(ap);
      return n !== null && (rel === n || rel.startsWith(`${n}/`));
    });
    if (!ok) {
      return `refused ${name}: "${v}" is outside your allowed_paths (${(allowedPaths ?? []).join(', ')}). Work only inside allowed_paths; if the task needs another file, report it as blocked instead of working around this.`;
    }
  }
  return null;
}

/** A registry view over `registry` with nesting tools removed and writes fenced to allowed_paths. */
function restrictedRegistry(registry, allowedPaths, guard) {
  const allowed = restrictedToolList(registry);
  const names = new Set(allowed.map((t) => t.name));
  return {
    list: () => allowed,
    definitions: ({ readOnly = false, include = null } = {}) => allowed
      .filter((t) => (!readOnly || t.readOnly) && (!include || include.includes(t.name)))
      .map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
    isParallelSafe: (name) => registry.isParallelSafe(name),
    // Terminal tools (126): delegate like isParallelSafe, so a worker unit
    // that calls a terminal tool still ends on its summary.
    isTerminal: (name) => registry.isTerminal(name),
    has: (name) => names.has(name),
    get: (name) => allowed.find((t) => t.name === name),
    async execute(name, args, ctx) {
      if (!names.has(name)) return { ok: false, error: `Unknown tool "${name}" for a worker unit (nesting tools are not available).` };
      const refused = checkWriteAgainstAllowed(name, args, allowedPaths, guard);
      if (refused) return { ok: false, error: refused };
      return registry.execute(name, args, ctx);
    },
  };
}

/**
 * Run ONE unit in its worktree: runAgentLoop with the worktree as the
 * PathGuard root, a restricted tool set, the unit contract in the system
 * prompt, and an AgentBudget watched on every step.
 * Returns { content, stopReason, steps, usage, budgetExceeded, budgetReason, error? }.
 */
export async function runWorkerUnit({ workspace, worktree, unit, provider, registry, settings = {}, model, signal, previousFailure = null, permissions = null } = {}) {
  const worktreePath = typeof worktree === 'string' ? worktree : worktree.path;
  const budget = createBudget(unit.budget);
  const guard = new PathGuard(worktreePath);
  const restricted = restrictedRegistry(registry, unit.allowed_paths ?? [], guard);
  const workerModel = model ?? settings.models?.subagent ?? settings.model;

  const contractText = JSON.stringify(
    {
      agent_id: unit.agent_id,
      task: unit.task,
      allowed_paths: unit.allowed_paths,
      success_criteria: unit.success_criteria,
      budget: unit.budget,
      ...(unit.verifyCommand ? { verifyCommand: unit.verifyCommand } : {}),
    },
    null,
    2,
  );
  const advisorNotes = Array.isArray(unit.advisorNotes) && unit.advisorNotes.length
    ? `\n\n# Second-model review notes (address these, or say in your report why not)\n${unit.advisorNotes.map((n) => `- ${n}`).join('\n')}`
    : '';
  const system = `${buildSystemPrompt({ workspace: worktreePath, mode: 'build' })}\n\n# Your unit contract (you are a parallel worker unit — one small job, in isolation)\n${contractText}${advisorNotes}\n\nRules for this unit:\n- Work ONLY inside allowed_paths (relative to the worktree root above). Never create, edit, delete or run anything outside them. A refused write is final: do not work around it.\n- Do not start sub-agents and do not start other batches: there is no task tool and no batch tool here.\n- Finish by replying with ONLY a JSON report in this exact shape, no prose around it:\n{"status": "completed" | "failed" | "blocked", "changed_files": ["<relative path>", ...], "tests": {"ran": 0, "passed": 0, "failed": 0}, "blockers": ["..."]}\n- If you cannot complete the task, report status "failed" (or "blocked" when you are waiting on something outside your scope) with the reason in blockers — never claim success without evidence.${previousFailure ? `\n\n# Previous attempt failed — fix this and try again\n${previousFailure}` : ''}`;

  // The budget aborts the loop: runAgentLoop checks signal.aborted every step.
  const workerSignal = new AbortController();
  if (signal) {
    if (signal.aborted) workerSignal.abort();
    else signal.addEventListener('abort', () => workerSignal.abort(), { once: true });
  }
  const emit = (ev) => {
    if (ev?.type === 'usage') {
      budget.tick({ tokens: ev.totalTokens ?? 0 });
      if (budget.exceeded) workerSignal.abort();
    }
  };
  const subCtx = {
    guard,
    // No permissions object (tests, scripts): file tools ask through
    // requireApproval, so give them an auto-allow stub instead of null —
    // a null would crash every write with a TypeError. Production always
    // passes the real ctx.permissions, so prompts still work there.
    permissions: permissions ?? { confirm: async () => true, needsApproval: () => false, granted: new Set(), denied: new Set() },
    settings,
    provider,
    model: workerModel,
    registry: restricted,
    changes: [],
    taskLog: [],
    signal: workerSignal.signal,
    mode: 'build',
    depth: 1,
  };
  // v2 Intelligence — Failure Recovery. One runAgentLoop call per attempt,
  // all sharing this unit's budget (the budget abort still guards the
  // total). Attempt 1 runs as-is; attempt 2 retries with a compacted
  // context (summary of what was done + the error only, large output
  // spilled to disk); attempt 3 tries one different approach. A
  // needs_human failure (captcha/code/auth/payment) stops at once.
  const recoveryCfg = settings.parallel?.recovery ?? settings.recovery ?? {};
  const recoveryEnabled = recoveryCfg.enabled !== false;
  let lastContent = '';
  const runOnce = async (attempt) => {
    const extra = attempt.kind === 'compact'
      ? `\n\n# Previous attempt failed — retry with compact context (do NOT re-do the work below, fix the error)\n${attempt.context ?? ''}`
      : attempt.kind === 'alternative'
        ? `\n\n# Previous attempts failed — try a different approach\n${attempt.context ?? ''}`
        : '';
    const out = await runAgentLoop({
      provider,
      model: workerModel,
      messages: [
        { role: 'system', content: `${system}${extra}` },
        { role: 'user', content: unit.task },
      ],
      registry: restricted,
      ctx: subCtx,
      maxSteps: budget.maxIterations,
      // Sub-agents keep their step budget as a hard ceiling (no auto-continue):
      // the same rule tools/task.js uses (MAX_SUB_STEPS).
      maxTotalSteps: budget.maxIterations,
      protocol: settings.tools?.protocol ?? 'auto',
      maxTokens: budget.maxTokens,
      retry: settings.retry,
      maxResultChars: settings.limits?.maxToolResultChars,
      toolNames: null,
      context: settings.optimization ?? {},
      verify: false,
      signal: workerSignal.signal,
      emit,
    });
    lastContent = out?.content ?? '';
    return out;
  };
  let res;
  let recovery = null;
  try {
    if (recoveryEnabled) {
      const outcome = await recoverStep({
        run: runOnce,
        buildCompact: ({ error }) => compactFailureContext({
          steps: lastContent ? [{ name: 'agent-loop', args: {}, content: lastContent }] : [],
          error,
          workspace: worktreePath,
          tag: `recovery-${unit.agent_id}`,
        }),
        alternative: recoveryCfg.alternativeHint ?? RECOVERY_DEFAULTS.alternativeHint,
        isFailure: (r) => r?.stopReason === 'error' || Boolean(r?.error),
        signal: workerSignal.signal,
      });
      recovery = { status: outcome.status, reason: outcome.reason ?? null, attempts: outcome.attempts };
      if (outcome.status !== 'ok') {
        return { content: '', stopReason: 'error', steps: 0, usage: budget.usage, error: outcome.error ?? outcome.reason ?? 'step failed', budgetExceeded: budget.exceeded, budgetReason: budget.reason, recovery };
      }
      res = outcome.result;
    } else {
      res = await runOnce({ n: 1, kind: 'initial', context: null });
    }
  } catch (err) {
    if (err?.name === 'AbortError' || workerSignal.signal.aborted) {
      return { content: '', stopReason: 'aborted', steps: 0, usage: budget.usage, budgetExceeded: budget.exceeded, budgetReason: budget.reason, recovery };
    }
    return { content: '', stopReason: 'error', steps: 0, usage: budget.usage, error: String(err?.message ?? err), budgetExceeded: budget.exceeded, budgetReason: budget.reason, recovery };
  }
  return {
    content: res.content ?? '',
    stopReason: res.stopReason,
    steps: res.steps ?? 0,
    usage: res.usage ?? budget.usage,
    budgetExceeded: budget.exceeded,
    budgetReason: budget.reason,
    recovery,
  };
}

// ---- Batch ---------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run a batch of units. Returns the final aggregate report (see
 * aggregateResults). The batch runs to completion in the background when
 * the caller does not await it (batch_run tool); its durable state is in
 * <workspace>/.puter-agent/batches/<batch_id>.json the whole time.
 */
export async function runBatch({ workspace, units, goal = null, provider, registry, settings = {}, model, permissions = null, maxParallel = 3, onEvent, batchId = null } = {}) {
  const id = batchId ?? newBatchId();
  const fire = (ev) => {
    emitBatchEvent(ev);
    try {
      onEvent?.(ev);
    } catch {
      /* an event listener must never break a batch */
    }
  };
  const now = () => new Date().toISOString();
  // Synchronous first step: the state file exists before runBatch() returns,
  // so batch_status can never race the id batch_run just handed out.
  const state = initBatchState(workspace, id, goal, units);
  // Register live BEFORE the first await: a cancel arriving while worktrees
  // are still being created must find this batch and abort it. Before this
  // fix the live entry was set only after setup, so a cancel in that window
  // took the not-live path (marked the disk state blocked) while runBatch
  // kept going as a zombie — launching units and overwriting the cancelled
  // state, and racing any later cleanup of the workspace (ENOTEMPTY).
  const controller = new AbortController();
  liveBatches.set(id, { controller, workspace });
  const failBatchEarly = async (error) => {
    liveBatches.delete(id);
    state.status = 'failed';
    state.error = error;
    state.finishedAt = now();
    await persistBatch(workspace, state).catch(() => {});
    fire({ type: 'batch_done', batch_id: id, status: 'failed', error });
    return state;
  };

  if (!provider || !registry) {
    return failBatchEarly('runBatch needs a provider and a tool registry');
  }
  const validation = validateBatch(units);
  if (!validation.ok) {
    return failBatchEarly(`Invalid batch: ${validation.errors.join('; ')}`);
  }
  if (!(await isGitRepo(workspace).catch(() => false))) {
    return failBatchEarly(`${workspace} is not a git repository — parallel batches need git worktrees`);
  }

  // v2 Intelligence — Second Model Advisor (opt-in via settings.parallel.advisor.enabled
  // or settings.advisor.enabled). Runs BEFORE any worktree is created: no step
  // executes before the review completes. A blocking objection fails the batch
  // here; non-blocking notes are attached to the matching units' contracts.
  const advisorCfg = settings.parallel?.advisor ?? settings.advisor ?? {};
  if (advisorCfg.enabled) {
    const review = await reviewPlan({ plan: { goal, units }, provider, model, settings: { advisor: advisorCfg, models: settings.models } });
    state.advisorReview = review;
    fire({ type: 'advisor_review', batch_id: id, review });
    if (review.reviewed && !review.approved) {
      return failBatchEarly(`Advisor blocked the batch: ${review.blocking.map((o) => o.detail).join('; ')}`);
    }
    if (review.reviewed) {
      for (const unit of units) {
        const notes = notesForUnit(review, unit.agent_id);
        if (notes.length) unit.advisorNotes = notes;
      }
    }
    state.updatedAt = now();
    await persistBatch(workspace, state);
  }

  const parallel = Math.max(1, Math.floor(Number(maxParallel) || 3));
  const topoUnits = topoOrder(units.map((u) => ({ ...u, id: u.agent_id, dependsOn: u.dependsOn ?? [] })));
  state.order = topoUnits.map((u) => u.agent_id);
  state.status = 'running';
  await persistBatch(workspace, state);
  fire({ type: 'batch_started', batch_id: id, goal, units: units.map((u) => u.agent_id) });

  // Baseline for the merge-conflict rule: files dirty in the main workspace
  // before any unit ran. A target file that becomes dirty AFTER this point
  // (someone else editing the main workspace mid-batch) blocks its merge.
  let baseline = { dirty: [] };
  try {
    baseline = { dirty: await listDirtyFiles(workspace) };
  } catch {
    baseline = { dirty: [] };
  }

  // Worktrees up front, all from the batch-start HEAD (see header note).
  for (const unit of topoUnits) {
    const st = state.units[unit.agent_id];
    try {
      st.worktree = await createWorktree(workspace, unit.agent_id);
    } catch (err) {
      // A leftover worktree from a crashed batch is reusable; anything else
      // fails the unit (its dependents will be blocked by the scheduler).
      if (/already exists/.test(String(err?.message ?? ''))) {
        const existing = await getWorktree(workspace, unit.agent_id).catch(() => null);
        if (existing) {
          st.worktree = { name: unit.agent_id, path: existing.path, branch: existing.branch, head: existing.head };
        }
      }
      if (!st.worktree) {
        st.status = 'failed';
        st.error = `worktree failed: ${err?.message ?? err}`;
        st.failures += 1;
      }
    }
    state.updatedAt = now();
    await persistBatch(workspace, state);
    // A cancel during setup stops here: the scheduler loop below settles
    // the not-yet-created units as blocked and removes the worktrees.
    if (controller.signal.aborted) break;
  }

  let stopReason = null;
  // Consecutive polls where a running unit's job file is gone: the state
  // file exists from the moment startJob returns (persistSync), so a job
  // that stays missing is lost (workspace deleted, disk failure) — fail
  // the unit instead of polling forever.
  const lostPolls = new Map();

  const removeUnitWorktree = async (st) => {
    if (!st.worktree || st.worktreeRemoved) return;
    try {
      await removeWorktree(workspace, st.agent_id);
      st.worktreeRemoved = true;
    } catch {
      /* a missing worktree is already clean enough */
    }
  };

  const failUnit = async (st, error) => {
    st.status = 'failed';
    st.error = error;
    await removeUnitWorktree(st);
    fire({ type: 'unit_failed', batch_id: id, agent_id: st.agent_id, error });
    state.updatedAt = now();
    await persistBatch(workspace, state);
    // Stop conditions (spec §4.7).
    const failedCount = Object.values(state.units).filter((u) => u.status === 'failed').length;
    if (st.failures >= MAX_ATTEMPTS) stopReason = `unit "${st.agent_id}" failed ${st.failures} times`;
    else if (failedCount > units.length / 2) stopReason = `more than half the units failed (${failedCount}/${units.length})`;
  };

  // v2 Intelligence — Automatic Model Escalation. Called on a retryable
  // failure, after st.failures was incremented. Applies the decision:
  // escalate (switch st.model for the next attempt, log it), giveUp
  // (caller fails the unit with the reason), or retry (same model).
  const maybeEscalate = (st) => {
    const cfg = settings.parallel?.escalation ?? settings.escalation ?? {};
    const decision = decideEscalation({
      failures: st.failures,
      currentModel: st.model ?? model,
      config: cfg,
      escalationsUsed: st.escalations ?? 0,
      tokensUsed: st.tokens ?? 0,
    });
    if (decision.action === 'escalate') {
      st.escalations = (st.escalations ?? 0) + 1;
      (st.escalationLog ??= []).push({ from: decision.from ?? null, to: decision.model, reason: decision.reason, at: now() });
      st.model = decision.model;
      fire({ type: 'unit_escalated', batch_id: id, agent_id: st.agent_id, from: decision.from, to: decision.model, reason: decision.reason });
    }
    return decision;
  };

  const launchUnit = (unit) => {
    const st = state.units[unit.agent_id];
    st.status = 'running';
    st.attempts += 1;
    const retryContext = st.lastFailure ? `Previous attempt failed: ${st.lastFailure}` : null;
    const jobId = startJob(workspace, {
      kind: 'parallel-unit',
      label: `unit ${unit.agent_id} (${id})`,
      run: async ({ signal, onProgress }) => {
        onProgress?.(`unit ${unit.agent_id} started (attempt ${st.attempts})`);
        return runWorkerUnit({
          workspace,
          worktree: st.worktree,
          unit,
          provider,
          registry,
          settings,
          model: st.model ?? model,
          permissions,
          signal,
          previousFailure: retryContext,
        });
      },
    });
    st.jobId = jobId;
    state.updatedAt = now();
    return persistBatch(workspace, state);
  };

  // Settle one finished job: report -> test -> merge/retry. Returns true
  // when the unit reached a terminal state (or was re-queued for retry).
  const settleUnit = async (unit) => {
    const st = state.units[unit.agent_id];
    const job = await getJob(workspace, st.jobId);
    if (!job || !['done', 'failed', 'cancelled'].includes(job.status)) return false;
    const out = await readJobOutput(workspace, st.jobId).catch(() => null);
    const outcome = out?.result ?? null;
    const usageTokens = Number(outcome?.usage?.totalTokens ?? 0) || 0;
    st.tokens = (st.tokens ?? 0) + usageTokens;
    state.totalTokens += usageTokens;
    if (outcome?.recovery) st.recovery = outcome.recovery;

    if (job.status === 'cancelled' || outcome?.stopReason === 'aborted') {
      // Cancelled by the user — or aborted by the budget guard, which the
      // budget flag distinguishes from a plain cancel.
      if (outcome?.budgetExceeded) {
        st.failures += 1;
        st.lastFailure = `budget_exceeded: ${outcome.budgetReason ?? 'budget exceeded'}`;
        await failUnit(st, st.lastFailure);
        return true;
      }
      st.status = 'blocked';
      st.error = 'cancelled by user';
      await removeUnitWorktree(st);
      fire({ type: 'unit_failed', batch_id: id, agent_id: unit.agent_id, error: 'cancelled by user' });
      state.updatedAt = now();
      await persistBatch(workspace, state);
      return true;
    }

    if (job.status === 'failed' || outcome?.stopReason === 'error' || outcome?.error) {
      const errText = outcome?.error ?? job.error ?? 'worker failed';
      if (outcome?.budgetExceeded) {
        st.failures += 1;
        st.lastFailure = `budget_exceeded: ${outcome.budgetReason ?? 'budget exceeded'}`;
        await failUnit(st, st.lastFailure);
        return true;
      }
      const classification = classifyFailure(new Error(errText));
      st.failures += 1;
      st.lastFailure = errText;
      if (classification.action === 'retry' && st.attempts < MAX_ATTEMPTS) {
        const decision = maybeEscalate(st);
        if (decision.action === 'giveUp') {
          await failUnit(st, `escalation stopped the unit: ${decision.reason}`);
          return true;
        }
        st.status = 'pending';
        state.updatedAt = now();
        await persistBatch(workspace, state);
        return true;
      }
      await failUnit(st, `${classification.kind ?? 'failed'}: ${errText}`);
      return true;
    }

    if (outcome?.budgetExceeded) {
      st.failures += 1;
      st.lastFailure = `budget_exceeded: ${outcome.budgetReason ?? 'budget exceeded'}`;
      await failUnit(st, st.lastFailure);
      return true;
    }

    const report = normalizeReport(unit.agent_id, outcome?.content ?? '');
    st.report = report;
    if (report.status !== 'completed') {
      st.failures += 1;
      st.lastFailure = report.blockers.join('; ') || `worker reported ${report.status}`;
      if (st.attempts < TEST_RETRY_ATTEMPTS) {
        const decision = maybeEscalate(st);
        if (decision.action === 'giveUp') {
          await failUnit(st, `escalation stopped the unit: ${decision.reason}`);
          return true;
        }
        st.status = 'pending';
        state.updatedAt = now();
        await persistBatch(workspace, state);
        return true;
      }
      await failUnit(st, st.lastFailure);
      return true;
    }

    // test (inside the worktree) then merge (sequential by construction:
    // settleUnit runs inside the single scheduler loop).
    st.status = 'testing';
    state.status = 'testing';
    state.updatedAt = now();
    await persistBatch(workspace, state);
    const verification = await verifyUnit({ workspace, worktreePath: st.worktree.path, unit });
    st.changedFiles = verification.changedFiles;
    st.testResult = verification.testResult ?? null;
    if (!verification.ok) {
      st.failures += 1;
      st.lastFailure = verification.errors.join('; ');
      if (st.attempts < TEST_RETRY_ATTEMPTS) {
        const decision = maybeEscalate(st);
        if (decision.action === 'giveUp') {
          await failUnit(st, `escalation stopped the unit: ${decision.reason}`);
          return true;
        }
        st.status = 'pending';
        state.status = 'running';
        state.updatedAt = now();
        await persistBatch(workspace, state);
        return true;
      }
      await failUnit(st, `verification failed: ${st.lastFailure}`);
      return true;
    }

    st.status = 'merging';
    state.status = 'merging';
    state.updatedAt = now();
    await persistBatch(workspace, state);
    // v2 Intelligence — Independent Code Reviewer (rule layer on by
    // default; model layer only when settings.parallel.reviewer.modelReview).
    // Runs after the tests pass, before the merge. A 'block' verdict
    // blocks the unit (worktree kept for inspection); a 'warn' is
    // recorded and the merge proceeds.
    const reviewerCfg = settings.parallel?.reviewer ?? settings.reviewer ?? {};
    if (reviewerCfg.enabled !== false) {
      const review = await reviewChanges({
        workspace,
        worktreePath: st.worktree.path,
        changedFiles: verification.changedFiles,
        deletedFiles: verification.deletedFiles,
        allowedPaths: unit.allowed_paths,
        provider,
        model,
        settings: { reviewer: reviewerCfg, advisor: settings.parallel?.advisor ?? settings.advisor ?? {} },
      });
      st.review = review;
      state.updatedAt = now();
      await persistBatch(workspace, state);
      fire({ type: 'unit_review', batch_id: id, agent_id: unit.agent_id, review });
      if (review.verdict === 'block') {
        st.status = 'blocked';
        st.error = `code review blocked the merge: ${review.findings.filter((f) => f.severity === 'critical').map((f) => `${f.file}: ${f.detail}`).join('; ')}`;
        state.status = 'running';
        state.updatedAt = now();
        await persistBatch(workspace, state);
        fire({ type: 'unit_failed', batch_id: id, agent_id: unit.agent_id, error: st.error });
        return true;
      }
    }
    if (permissions) {
      const allowed = await permissions.confirm(
        'mergeBatch',
        `Merge unit "${unit.agent_id}" into the main workspace? (${verification.changedFiles.length} file(s): ${verification.changedFiles.slice(0, 5).join(', ')}${verification.changedFiles.length > 5 ? ', …' : ''})`,
      );
      if (!allowed) {
        st.status = 'blocked';
        st.error = 'merge approval denied by user';
        state.status = 'running';
        state.updatedAt = now();
        await persistBatch(workspace, state);
        fire({ type: 'unit_failed', batch_id: id, agent_id: unit.agent_id, error: st.error });
        return true;
      }
    }
    const merged = await mergeUnit({
      workspace,
      worktreePath: st.worktree.path,
      unit,
      changedFiles: verification.changedFiles,
      deletedFiles: verification.deletedFiles,
      baseline,
    });
    if (merged.blocked) {
      st.status = 'blocked';
      st.error = `merge conflict in the main workspace: ${(merged.conflicts ?? []).join(', ')}${merged.error ? ` (${merged.error})` : ''}`;
      st.conflicts = merged.conflicts ?? [];
      state.status = 'running';
      state.updatedAt = now();
      await persistBatch(workspace, state);
      fire({ type: 'unit_failed', batch_id: id, agent_id: unit.agent_id, error: st.error });
      return true;
    }
    st.status = 'done';
    st.mergedFiles = merged.mergedFiles;
    st.mergeId = merged.mergeId;
    state.status = 'running';
    state.updatedAt = now();
    await persistBatch(workspace, state);
    fire({ type: 'unit_done', batch_id: id, agent_id: unit.agent_id, files: merged.mergedFiles });
    await removeUnitWorktree(st);
    await persistBatch(workspace, state);
    return true;
  };

  try {
    for (;;) {
      if (controller.signal.aborted && !stopReason) stopReason = 'cancelled by user';

      // 1. Settle finished jobs.
      for (const unit of topoUnits) {
        const st = state.units[unit.agent_id];
        if (st.status !== 'running') continue;
        const job = await getJob(workspace, st.jobId);
        if (!job) {
          const n = (lostPolls.get(unit.agent_id) ?? 0) + 1;
          lostPolls.set(unit.agent_id, n);
          if (n >= 3) {
            st.failures += 1;
            st.lastFailure = 'job state lost (job file missing)';
            await failUnit(st, st.lastFailure);
          }
          continue;
        }
        lostPolls.delete(unit.agent_id);
        try {
          await settleUnit(unit);
        } catch (err) {
          st.failures += 1;
          st.lastFailure = String(err?.message ?? err);
          await failUnit(st, `coordinator error while settling: ${st.lastFailure}`);
        }
        if (stopReason) break;
      }

      // 2. Block units whose dependencies failed or were blocked.
      for (const unit of topoUnits) {
        const st = state.units[unit.agent_id];
        if (st.status !== 'pending') continue;
        const badDep = (unit.dependsOn ?? []).find((d) => ['failed', 'blocked'].includes(state.units[d]?.status));
        if (badDep) {
          st.status = 'blocked';
          st.error = `dependency "${badDep}" ${state.units[badDep].status}`;
          await removeUnitWorktree(st);
          state.updatedAt = now();
          await persistBatch(workspace, state);
        }
      }

      // 3. Launch eligible units up to the parallelism ceiling.
      if (!stopReason) {
        let running = Object.values(state.units).filter((u) => u.status === 'running').length;
        for (const unit of topoUnits) {
          if (running >= parallel) break;
          const st = state.units[unit.agent_id];
          if (st.status !== 'pending' || !st.worktree) continue;
          if (!(unit.dependsOn ?? []).every((d) => state.units[d]?.status === 'done')) continue;
          await launchUnit(unit);
          running += 1;
        }
      }

      // 4. Termination: nothing left to run, settle or launch.
      const active = Object.values(state.units).filter((u) => ACTIVE_UNIT.has(u.status));
      if (!active.length) break;
      if (stopReason) {
        // Cancel what is still running and wait for it to settle; the loop
        // above settles cancelled jobs as blocked.
        for (const unit of topoUnits) {
          const st = state.units[unit.agent_id];
          if (st.status === 'running' && st.jobId) {
            await cancelJob(workspace, st.jobId).catch(() => {});
          }
        }
        if (!Object.values(state.units).some((u) => u.status === 'running')) {
          for (const unit of topoUnits) {
            const st = state.units[unit.agent_id];
            if (st.status === 'pending') {
              st.status = 'blocked';
              st.error = `batch stopped: ${stopReason}`;
              await removeUnitWorktree(st);
            }
          }
          break;
        }
      }
      await sleep(POLL_MS);
    }
  } finally {
    liveBatches.delete(id);
  }

  // Anything still pending (loop broke early) is blocked, not left hanging.
  for (const unit of topoUnits) {
    const st = state.units[unit.agent_id];
    if (st.status === 'pending') {
      st.status = 'blocked';
      st.error = stopReason ? `batch stopped: ${stopReason}` : 'batch ended before this unit started';
      await removeUnitWorktree(st);
    }
  }

  const results = {};
  for (const unit of units) {
    const st = state.units[unit.agent_id];
    results[unit.agent_id] = {
      status: st.status,
      tokens: st.tokens ?? 0,
      mergedFiles: st.mergedFiles ?? [],
      error: st.error,
      report: st.report ?? null,
      review: st.review ?? null,
      recovery: st.recovery ?? null,
    };
  }
  const agg = aggregateResults(units, results, { model });
  state.result = agg;
  // A user cancel is 'blocked' (stopped, not failed); a stop-condition
  // trip (repeated failures, >half failed) is 'failed'.
  state.status = stopReason ? (stopReason === 'cancelled by user' ? 'blocked' : 'failed') : agg.status;
  if (stopReason) state.error = stopReason;
  state.finishedAt = now();
  state.updatedAt = now();
  await persistBatch(workspace, state);
  fire({ type: 'batch_done', batch_id: id, status: state.status, ...agg });
  return { batch_id: id, ...agg };
}

/**
 * Cancel a whole batch, or one unit of it. A live batch is aborted (its
 * scheduler settles the running jobs as blocked and finalises the state);
 * a batch that is not live in this process is marked directly on disk.
 * Returns the batch state, or null when the batch does not exist.
 */
export async function cancelBatch(workspace, batchId, { unitId = null } = {}) {
  const state = await getBatch(workspace, batchId);
  if (!state) return null;
  const live = liveBatches.get(batchId);

  if (unitId) {
    const st = state.units?.[unitId];
    if (!st) return { ...state, error: `no unit "${unitId}" in batch "${batchId}"` };
    if (st.status === 'running' && st.jobId) {
      await cancelJob(workspace, st.jobId).catch(() => {});
    } else if (st.status === 'pending') {
      st.status = 'blocked';
      st.error = 'cancelled by user';
      try {
        await removeWorktree(workspace, unitId);
        st.worktreeRemoved = true;
      } catch {
        /* already gone */
      }
      await persistBatch(workspace, state);
    }
    // A running unit is settled as blocked by the live scheduler loop.
    return state;
  }

  if (live) live.controller.abort();
  for (const st of Object.values(state.units ?? {})) {
    if (st.status === 'running' && st.jobId) {
      await cancelJob(workspace, st.jobId).catch(() => {});
    }
  }
  if (!live) {
    for (const st of Object.values(state.units ?? {})) {
      if (ACTIVE_UNIT.has(st.status)) {
        st.status = 'blocked';
        st.error = 'cancelled by user';
        if (st.worktree && !st.worktreeRemoved) {
          try {
            await removeWorktree(workspace, st.agent_id);
            st.worktreeRemoved = true;
          } catch {
            /* already gone */
          }
        }
      }
    }
    state.status = 'blocked';
    state.error = 'cancelled by user';
    state.finishedAt = new Date().toISOString();
    state.updatedAt = state.finishedAt;
    await persistBatch(workspace, state);
  }
  return state;
}
