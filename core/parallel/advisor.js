// Second Model Advisor (Parallel Engine v2 — Intelligence, spec §2).
//
// A second model reviews the batch plan BEFORE any unit runs. The plan
// (goal + unit contracts) is sent to a reviewer model — by default the
// provider's cheap/secondary model (providers/provider-manager.js
// cheapModelFor), or settings.advisor.reviewerModel / settings.models.advisor
// when configured — which returns short objections. The first agent then
// gets the non-blocking notes attached to its contract; a blocking
// objection stops the batch before any worktree is created.
//
// This module never runs anything: it calls provider.chat once and parses
// the reply. No step executes before the review completes when the advisor
// is enabled (the coordinator awaits reviewPlan before creating worktrees).

import { cheapModelFor } from '../../providers/provider-manager.js';

export const ADVISOR_DEFAULTS = Object.freeze({
  enabled: false,
  reviewerModel: null,
  maxTokens: 800,
});

const REVIEW_SYSTEM = `You review an execution plan for a parallel coding agent. The plan is a goal plus small worker units, each with a task, allowed_paths (the only files it may touch), success_criteria and a budget. Reply with ONLY a JSON object, no prose around it:
{"objections": [{"severity": "block" | "warn" | "note", "unit": "<agent_id or null for the whole plan>", "detail": "<one sentence>"}]}
Rules:
- "block" only when a unit cannot possibly succeed as written (overlapping allowed_paths with another unit, a task with no verifiable success_criteria, a dependency cycle, a task that needs files outside its allowed_paths).
- "warn" when the plan is risky but workable (vague success_criteria, a unit that is really two jobs, a missing verifyCommand for a code change).
- "note" for small improvements.
- An empty objections array means the plan is fine. Do not invent problems.`;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Which model reviews the plan.
 *   settings.advisor.reviewerModel > settings.models.advisor >
 *   the provider's cheap model (cheapModelFor) > the main model.
 * Returns null when nothing can be resolved (caller then skips the review).
 */
export function resolveReviewerModel({ settings = {}, model = null, provider = null } = {}) {
  return (
    settings.advisor?.reviewerModel ??
    settings.models?.advisor ??
    cheapModelFor(provider?.name) ??
    model ??
    null
  );
}

function parseReviewReply(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { objections: [], raw };
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      const list = Array.isArray(parsed?.objections) ? parsed.objections : [];
      const objections = list
        .filter((o) => isPlainObject(o) && typeof o.detail === 'string' && o.detail.trim())
        .map((o) => ({
          severity: ['block', 'warn', 'note'].includes(o.severity) ? o.severity : 'note',
          unit: typeof o.unit === 'string' && o.unit ? o.unit : null,
          detail: o.detail.trim().slice(0, 500),
        }));
      return { objections, raw };
    } catch {
      /* not JSON — fall through to plain-text notes */
    }
  }
  // Plain-text reply: each non-empty line is one note.
  const notes = raw.split(/\r?\n/).map((l) => l.replace(/^[-*\d.)\s]+/, '').trim()).filter(Boolean);
  return { objections: notes.map((detail) => ({ severity: 'note', unit: null, detail: detail.slice(0, 500) })), raw };
}

/**
 * Review a batch plan with the second model.
 * plan: { goal, units } or a plain string.
 * Returns { reviewed, approved, blocking, warnings, notes, objections,
 *   reviewerModel, raw }.
 * approved is false only when a blocking objection exists. When no
 * reviewer model can be resolved the review is skipped
 * ({ reviewed: false, approved: true }) — the plan proceeds unreviewed
 * rather than failing the batch for a missing configuration.
 */
export async function reviewPlan({ plan, provider, model = null, reviewerModel = null, settings = {}, maxTokens = ADVISOR_DEFAULTS.maxTokens, signal } = {}) {
  const reviewer = reviewerModel ?? resolveReviewerModel({ settings, model, provider });
  if (!provider || typeof provider.chat !== 'function' || !reviewer) {
    return { reviewed: false, approved: true, blocking: [], warnings: [], notes: [], objections: [], reviewerModel: reviewer ?? null, raw: '', reason: !provider ? 'no provider' : 'no reviewer model configured' };
  }
  const planText = typeof plan === 'string' ? plan : JSON.stringify(plan ?? {}, null, 2);
  let reply;
  try {
    reply = await provider.chat({
      model: reviewer,
      messages: [
        { role: 'system', content: REVIEW_SYSTEM },
        { role: 'user', content: `Review this plan:\n${planText}` },
      ],
      tools: [],
      signal,
      maxTokens,
    });
  } catch (err) {
    // A failed review must not kill the batch: report it and let the plan proceed.
    return { reviewed: false, approved: true, blocking: [], warnings: [], notes: [], objections: [], reviewerModel: reviewer, raw: '', reason: `review call failed: ${err?.message ?? err}` };
  }
  const { objections, raw } = parseReviewReply(reply?.content ?? reply?.message?.content ?? '');
  return {
    reviewed: true,
    approved: !objections.some((o) => o.severity === 'block'),
    blocking: objections.filter((o) => o.severity === 'block'),
    warnings: objections.filter((o) => o.severity === 'warn'),
    notes: objections.filter((o) => o.severity === 'note'),
    objections,
    reviewerModel: reviewer,
    raw,
  };
}

/** Notes relevant to one unit: its own objections plus plan-wide ones. */
export function notesForUnit(review, agentId) {
  if (!review?.objections?.length) return [];
  return review.objections
    .filter((o) => o.severity !== 'block' && (o.unit === null || o.unit === agentId))
    .map((o) => `[${o.severity}] ${o.detail}`);
}
