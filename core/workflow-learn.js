import { stepsFromLog, slug, SECRET_KEY } from './workflows.js';

// Workflow Learning: after a successful run, save it automatically as a reusable
// workflow — silently, with no question. The user ordered this explicitly
// (2026-12-08): the old "ask first, save only on an explicit yes" rule is REVOKED.
// A successful, verified run is auto-saved; the closing text never waits on anyone.
//
// Verification (all must hold for the draft to be saved):
//   - the run finished successfully (status 'done'); failed runs are never learned from
//   - at least 3 state-changing steps (observations and read-only steps are dropped)
//   - every step's tool exists in this session's registry
//   - every step's arguments are a plain object with no secret-looking values
//     (stepsFromLog already throws on secrets; the draft is checked again here)
//   - the run did not just replay another workflow
//   - no identical workflow (same steps) is already saved — duplicates are skipped
// Fragile GUI steps are NOT hidden: they stay in the draft, marked fragile, and listed
// in verification.warnings so the saved template shows them.

const MIN_STEPS = 3;

export function proposeFromRun(taskLog, goal, { registry = null, isReadOnly = () => false, status = 'done' } = {}) {
  const issues = [];
  const warnings = [];
  const fail = () => ({ draft: null, verification: { ok: false, issues, warnings } });

  if (status && status !== 'done') {
    issues.push(`Run did not finish successfully (status: ${status}); workflows are only learned from successful runs.`);
    return fail();
  }
  if (!Array.isArray(taskLog) || taskLog.length === 0) {
    issues.push('No task log to learn from.');
    return fail();
  }

  let built;
  try {
    built = stepsFromLog(taskLog, { isReadOnly });
  } catch (err) {
    issues.push(String(err?.message ?? err));
    return fail();
  }
  const steps = built.steps ?? [];
  warnings.push(...(built.warnings ?? []));

  if (steps.some((s) => s.tool === 'workflow_run')) {
    issues.push('This run replayed a saved workflow; learn from the original run instead.');
  }
  if (registry) {
    const unknown = [...new Set(steps.filter((s) => !registry.has(s.tool)).map((s) => s.tool))];
    for (const name of unknown) issues.push(`Step uses tool "${name}", which is not available in this session.`);
  }
  for (const [i, s] of steps.entries()) {
    if (!s.args || typeof s.args !== 'object' || Array.isArray(s.args)) {
      issues.push(`Step ${i + 1} (${s.tool}) has invalid arguments.`);
    } else if (SECRET_KEY.test(JSON.stringify(s.args))) {
      issues.push(`Step ${i + 1} (${s.tool}) looks like it contains a secret; it was not saved.`);
    }
  }
  if (steps.length < MIN_STEPS) {
    issues.push(`Only ${steps.length} state-changing step(s); a workflow needs at least ${MIN_STEPS}.`);
  }
  if (issues.length) return fail();

  const title = String(goal ?? '').split('\n')[0].trim().slice(0, 160);
  const draft = {
    name: slug(title.slice(0, 80)) || 'workflow',
    description: title,
    steps,
    warnings,
    typedParams: built.typedParams ?? [],
  };
  return { draft, verification: { ok: true, issues, warnings } };
}

/** Two step lists are the same template when every step matches (tool + args, in order). */
export function stepsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((s, i) => s.tool === b[i].tool && JSON.stringify(s.args) === JSON.stringify(b[i].args));
}

/** The already-saved workflow whose steps are identical to the draft, or null. */
export function findDuplicate(draft, existing = []) {
  if (!draft) return null;
  return (existing ?? []).find((w) => stepsEqual(draft.steps, w.steps)) ?? null;
}

/** Plain lines for /learn (no formatting codes — the UI adds its own). */
export function draftLines(draft) {
  const lines = [
    `Workflow: ${draft.name} — ${draft.description || '(no description)'}`,
    `${draft.steps.length} step(s):`,
    ...draft.steps.map((s, i) => `  ${i + 1}. ${s.tool}${s.fragile ? ' [fragile GUI step]' : ''} ${JSON.stringify(s.args).slice(0, 120)}`),
  ];
  if (draft.typedParams?.length) lines.push(`Parameters: ${draft.typedParams.join(', ')} (filled in at run time)`);
  if (draft.warnings?.length) lines.push(...draft.warnings.map((w) => `Warning: ${w}`));
  return lines;
}
