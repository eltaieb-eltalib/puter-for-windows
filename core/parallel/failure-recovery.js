// Failure Recovery (Parallel Engine v2 — Intelligence, spec §2).
//
// When a step fails, do not just retry it verbatim and do not give up
// at once. Three attempts, each with a different context:
//
//   1. initial     — the step as first run, full context.
//   2. compact     — the same step, but the context is compacted: a short
//                    summary of what was done plus the error only. Large
//                    prior output is spilled to disk with
//                    core/context-manager.js spillLargeResult (never re-sent
//                    in full), so the retry is cheap and the model sees the
//                    failure instead of the noise.
//   3. alternative — one different path: a different tool/method (the
//                    caller's alternative instruction), then stop.
//
// Failures that must go to the human (CAPTCHA, one-time code, auth,
// payment — core/recovery.js classifyFailure) are never retried: the
// result is 'needs_human' at once. Aborts rethrow, so a stop request is
// never swallowed. Every attempt is logged, and a final failure carries
// a clear report instead of a bare error.

import { classifyFailure } from '../recovery.js';
import { spillLargeResult, summarizeToolOutput } from '../context-manager.js';

export const RECOVERY_DEFAULTS = Object.freeze({
  enabled: true,
  compactChars: 2000,
  spillCapChars: 4000,
  alternativeHint: 'Try a different approach: use the simplest tool or method that can satisfy the success criteria, do not repeat the exact command or method that just failed, and make the smallest change that could work.',
});

const ERROR_TAIL_CHARS = 1000;
const tail = (s) => {
  const t = String(s ?? '').trim();
  return t.length > ERROR_TAIL_CHARS ? `…${t.slice(-ERROR_TAIL_CHARS)}` : t;
};

/**
 * Build the compact context for a retry: what was done (summarised) +
 * the error only. `steps` is an array of { name, args, content } tool
 * results or plain strings; large content is spilled to
 * <workspace>/.puter-agent/tool-outputs/ and replaced by an excerpt with
 * a pointer, so the retry never re-sends big outputs.
 * Returns a short string (or '' when there is nothing to summarise).
 */
export async function compactFailureContext({ steps = [], error = null, workspace = null, tag = 'recovery', capChars = RECOVERY_DEFAULTS.compactChars } = {}) {
  const parts = [];
  for (const step of steps ?? []) {
    if (typeof step === 'string') {
      parts.push(step.slice(0, 500));
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    const summary = summarizeToolOutput(step.name, step.args, step.content ?? '', 500);
    parts.push(summary);
  }
  let done = parts.filter(Boolean).join('\n');
  if (done.length > capChars && workspace) {
    const spilled = await spillLargeResult(done, { workspace, tag, seq: Date.now() % 100000, capChars });
    done = spilled.content;
  } else if (done.length > capChars) {
    done = `${done.slice(0, capChars)}\n…[truncated]`;
  }
  const lines = [];
  if (done) lines.push(`What was done before the failure (compact):\n${done}`);
  if (error) lines.push(`Last error:\n${tail(error)}`);
  return lines.join('\n\n');
}

/**
 * Run a step with failure recovery.
 *
 *   run(attempt) — attempt: { n, kind: 'initial'|'compact'|'alternative', context }
 *     context is null for 'initial', the compact string for 'compact', and
 *     the alternative instruction for 'alternative'. run may throw, or
 *     return a value; use isFailure(result) to treat a returned value as
 *     a failure (e.g. stopReason === 'error').
 *   buildCompact({ error, history }) — returns the compact context string
 *     for attempt 2. Default: compactFailureContext over history + error.
 *   alternative — a string instruction, or a function ({ error }) => string,
 *     for attempt 3. Omit it to stop after the compact retry.
 *   history — steps passed to the default compact builder.
 *   onAttempt({ n, kind, error? }) — called after every attempt.
 *
 * Returns { status: 'ok'|'failed'|'needs_human', result?, error?, kind?,
 *   reason?, attempts: [{ n, kind, error? }] }. Never throws for a handled
 * failure; aborts rethrow.
 */
export async function recoverStep({ run, buildCompact = null, alternative = null, history = [], workspace = null, isFailure = null, onAttempt = null, signal } = {}) {
  const attempts = [];
  const log = async (entry) => {
    attempts.push(entry);
    try {
      await onAttempt?.(entry);
    } catch {
      /* a listener must never break recovery */
    }
  };

  let lastError = null;
  let lastResult = null;

  // Attempt 1 — initial, full context.
  try {
    const result = await run({ n: 1, kind: 'initial', context: null });
    if (typeof isFailure === 'function' && isFailure(result)) {
      lastError = new Error(result?.error ?? 'step reported failure');
      lastError.result = result;
    } else {
      await log({ n: 1, kind: 'initial' });
      return { status: 'ok', result, attempts };
    }
  } catch (err) {
    lastError = err;
  }
  lastResult = lastError?.result ?? null;
  const first = classifyFailure(lastError);
  await log({ n: 1, kind: 'initial', error: String(lastError?.message ?? lastError) });
  if (first.action === 'human') {
    return { status: 'needs_human', kind: first.kind, reason: first.reason, error: String(lastError?.message ?? lastError), attempts };
  }
  if (first.action === 'abort') throw lastError;

  // Attempt 2 — compact context: summary of what was done + the error only.
  const compact = buildCompact
    ? await buildCompact({ error: lastError, history })
    : await compactFailureContext({ steps: history, error: lastError, workspace });
  try {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const result = await run({ n: 2, kind: 'compact', context: compact });
    if (typeof isFailure === 'function' && isFailure(result)) {
      lastError = new Error(result?.error ?? 'step reported failure');
      lastError.result = result;
    } else {
      await log({ n: 2, kind: 'compact' });
      return { status: 'ok', result, attempts };
    }
  } catch (err) {
    lastError = err;
  }
  lastResult = lastError?.result ?? null;
  await log({ n: 2, kind: 'compact', error: String(lastError?.message ?? lastError) });
  const second = classifyFailure(lastError);
  if (second.action === 'human') {
    return { status: 'needs_human', kind: second.kind, reason: second.reason, error: String(lastError?.message ?? lastError), attempts };
  }
  if (second.action === 'abort') throw lastError;

  // Attempt 3 — one alternative path, then stop.
  const altInstruction = typeof alternative === 'function' ? await alternative({ error: lastError }) : alternative;
  if (!altInstruction) {
    return { status: 'failed', error: String(lastError?.message ?? lastError), reason: `failed twice (initial + compact retry); no alternative path configured`, result: lastResult, attempts };
  }
  try {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const result = await run({ n: 3, kind: 'alternative', context: String(altInstruction) });
    if (typeof isFailure === 'function' && isFailure(result)) {
      lastError = new Error(result?.error ?? 'step reported failure');
      lastError.result = result;
    } else {
      await log({ n: 3, kind: 'alternative' });
      return { status: 'ok', result, attempts };
    }
  } catch (err) {
    lastError = err;
  }
  lastResult = lastError?.result ?? null;
  await log({ n: 3, kind: 'alternative', error: String(lastError?.message ?? lastError) });
  return {
    status: 'failed',
    error: String(lastError?.message ?? lastError),
    reason: `failed 3 times (initial, compact retry, alternative path); last error: ${tail(lastError)}`,
    result: lastResult,
    attempts,
  };
}
