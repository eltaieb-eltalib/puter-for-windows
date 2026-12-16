// Automatic Model Escalation (Parallel Engine v2 — Intelligence, spec §2).
//
// When a unit keeps failing with the same model, retry it once with a
// stronger model — but only when one is configured, only a bounded number
// of times, and never past a token/cost ceiling.
//
//   - attemptsBeforeEscalation (default 2): failures with the current model
//     before an escalation is considered.
//   - strongerModel: the model to escalate to. No escalation without it.
//   - maxEscalations (default 1): how many times a unit may escalate.
//   - maxTokens: total tokens for the unit; past it the unit gives up
//     instead of escalating (a cost ceiling, not a retry).
//
// decideEscalation is pure (no I/O): the coordinator calls it on every
// retryable failure and applies the decision. runWithEscalation is the
// same policy as a generic wrapper around any async fn(model).

export const ESCALATION_DEFAULTS = Object.freeze({
  enabled: false,
  attemptsBeforeEscalation: 2,
  strongerModel: null,
  maxEscalations: 1,
  maxTokens: null,
});

/** Resolve the escalation config from settings (parallel.* canonical, top-level fallback). */
export function resolveEscalationConfig(settings = {}) {
  return { ...ESCALATION_DEFAULTS, ...(settings.parallel?.escalation ?? settings.escalation ?? {}) };
}

/**
 * Decide what to do after a unit failure.
 *   { failures, currentModel, config, escalationsUsed, tokensUsed }
 * Returns { action: 'retry' | 'escalate' | 'giveUp', model, reason }.
 *   - 'retry': try again with the same model.
 *   - 'escalate': try again with config.strongerModel.
 *   - 'giveUp': stop the unit now (cost ceiling hit, or the stronger model
 *     already failed as many times as the policy allows).
 * Disabled config, or no stronger model, never escalates.
 */
export function decideEscalation({ failures = 0, currentModel = null, config = {}, escalationsUsed = 0, tokensUsed = 0 } = {}) {
  const cfg = { ...ESCALATION_DEFAULTS, ...config };
  if (!cfg.enabled) return { action: 'retry', model: currentModel, reason: 'escalation disabled' };
  if (cfg.maxTokens != null && Number(tokensUsed) >= Number(cfg.maxTokens)) {
    return { action: 'giveUp', model: currentModel, reason: `token ceiling reached (${tokensUsed} >= ${cfg.maxTokens})` };
  }
  if (!cfg.strongerModel) return { action: 'retry', model: currentModel, reason: 'no stronger model configured' };
  if (currentModel === cfg.strongerModel) {
    // Already on the stronger model: it gets the same number of attempts
    // as the first model before the unit gives up.
    if (failures - cfg.attemptsBeforeEscalation >= cfg.attemptsBeforeEscalation) {
      return { action: 'giveUp', model: currentModel, reason: `stronger model "${currentModel}" also failed ${cfg.attemptsBeforeEscalation} times` };
    }
    return { action: 'retry', model: currentModel, reason: `already on stronger model "${currentModel}"` };
  }
  if (Number(escalationsUsed) >= Number(cfg.maxEscalations)) {
    return { action: 'retry', model: currentModel, reason: `escalation budget exhausted (${escalationsUsed}/${cfg.maxEscalations})` };
  }
  if (Number(failures) < Number(cfg.attemptsBeforeEscalation)) {
    return { action: 'retry', model: currentModel, reason: `${failures}/${cfg.attemptsBeforeEscalation} failures before escalation` };
  }
  return {
    action: 'escalate',
    model: cfg.strongerModel,
    from: currentModel,
    reason: `failed ${failures} times with "${currentModel ?? 'default model'}", escalating to "${cfg.strongerModel}"`,
  };
}

/**
 * Run fn(model) with the escalation policy: on failure, decide whether to
 * retry with the same model, escalate to the stronger model, or give up.
 * fn must throw on failure (a returned { ok: false } is NOT a failure —
 * use isFailure to treat a result as a failure instead).
 * Returns { status: 'ok'|'failed', result, attempts: [{ model, error? }], escalations, log }.
 * Never throws for a handled failure; aborts (AbortError / signal) rethrow.
 */
export async function runWithEscalation(fn, { model = null, config = {}, isFailure = null, signal, onEscalate = null } = {}) {
  const cfg = { ...ESCALATION_DEFAULTS, ...config };
  const attempts = [];
  const log = [];
  let currentModel = model;
  let escalations = 0;
  let failures = 0;
  for (;;) {
    if (signal?.aborted) throw new Error('aborted');
    let result;
    let error = null;
    try {
      result = await fn(currentModel);
      if (typeof isFailure === 'function' && isFailure(result)) {
        error = new Error('isFailure: result reported as failure');
        error.result = result;
      }
    } catch (err) {
      error = err;
    }
    if (!error) return { status: 'ok', result, attempts, escalations, log };
    failures += 1;
    attempts.push({ model: currentModel, error: String(error?.message ?? error) });
    const decision = decideEscalation({ failures, currentModel, config: cfg, escalationsUsed: escalations });
    if (decision.action === 'escalate') {
      escalations += 1;
      log.push({ from: currentModel, to: decision.model, reason: decision.reason });
      try {
        await onEscalate?.(decision);
      } catch {
        /* a listener must never break the escalation */
      }
      currentModel = decision.model;
      continue;
    }
    if (decision.action === 'giveUp') {
      return { status: 'failed', result: error.result ?? null, attempts, escalations, log, reason: decision.reason };
    }
    // 'retry' — bounded, so this can never loop forever. Default cap:
    // attemptsBeforeEscalation tries on the first model + one try per
    // escalation + one final try on the stronger model.
    const maxTotal = Number(cfg.maxAttempts ?? cfg.attemptsBeforeEscalation + cfg.maxEscalations + 1);
    if (attempts.length >= maxTotal) {
      return { status: 'failed', result: error.result ?? null, attempts, escalations, log, reason: `gave up after ${attempts.length} attempt(s) with "${currentModel ?? 'default model'}"` };
    }
    // Otherwise loop: same model again.
  }
}
