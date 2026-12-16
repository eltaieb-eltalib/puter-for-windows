// Recovery engine (Phase 1): error classification -> retry -> alternative
// adapter fallback -> human gate.
//
// What already existed: utils/errors.js (classifyError: auth/payment/rate-limit/
// timeout/network/server/bad-request, with `retryable`) and utils/retry.js
// (withRetry, exponential backoff, never retries auth/payment/abort). What was
// missing: the layer that decides WHAT TO DO with a failure — retry it, try a
// different adapter, or stop and ask the human. That is this module.
//
// Kinds that go to the human (never retried, never bypassed):
//   captcha - a human check appeared (CAPTCHA / "verify you are human").
//   otp     - a one-time code / 2FA prompt. The agent never asks for, reads or
//             types a code on its own; the user supplies it.
//   payment - the provider wants money (402 / out of credit).
//   auth    - credentials failed; the user must re-authenticate.
// Everything else is 'retry' (transient, via withRetry), 'fail' (permanent:
// bad request, unknown tool, validation) or 'abort' (cancelled).
//
// recover(fn, { retries, fallbacks }) is the single entry point: it runs fn,
// retries transient failures, then tries each fallback adapter in order
// (e.g. headless browser -> visible browser with CDP), and only then gives up
// — returning a plain { status, ... } result instead of throwing, so a DAG step
// or the agent loop can decide what happens next.

import { AgentError, ErrorKind, classifyError } from '../utils/errors.js';
import { withRetry } from '../utils/retry.js';

const CAPTCHA_RE = /captcha|verify you are (a )?human|are you a robot|human verification|cf-challenge|i(?:'| a)m not a robot|challenge\.cloudflare/i;
const OTP_RE = /\botp\b|one[- ]time (code|password)|verification code|enter the code|2fa|two[- ]factor|authenticator code/i;

/**
 * Classify a failure into { kind, action, reason }.
 * action: 'retry' | 'fallback' | 'human' | 'fail' | 'abort'.
 */
export function classifyFailure(err) {
  const msg = String(err?.message ?? err ?? '');
  if (CAPTCHA_RE.test(msg)) {
    return { kind: 'captcha', action: 'human', reason: 'A human check (CAPTCHA / "verify you are human") appeared. The agent must not solve or bypass it: ask the user to solve it in the visible browser, then continue.' };
  }
  if (OTP_RE.test(msg)) {
    return { kind: 'otp', action: 'human', reason: 'A one-time code / 2FA prompt appeared. The agent never reads or types codes on its own: ask the user for the code, then continue.' };
  }
  const classified = err instanceof AgentError ? err : classifyError(err);
  switch (classified.kind) {
    case ErrorKind.AUTH:
      return { kind: 'auth', action: 'human', reason: 'Authentication failed. The user must re-authenticate (new token / sign in again); retrying will not help.' };
    case ErrorKind.PAYMENT:
      return { kind: 'payment', action: 'human', reason: 'The provider reports insufficient credits or quota. Retrying will not help: wait, add credits, or switch model.' };
    case ErrorKind.ABORTED:
      return { kind: 'aborted', action: 'abort', reason: 'Cancelled.' };
    case ErrorKind.RATE_LIMIT:
    case ErrorKind.TIMEOUT:
    case ErrorKind.NETWORK:
    case ErrorKind.SERVER:
      return { kind: classified.kind, action: 'retry', reason: classified.message };
    default:
      return { kind: classified.kind ?? ErrorKind.UNKNOWN, action: 'fail', reason: classified.message };
  }
}

/** True when this failure must go to the human instead of being retried or worked around. */
export function needsHuman(err) {
  return classifyFailure(err).action === 'human';
}

/**
 * Run `fn` (fn(attempt) -> value, throwing on failure) with recovery:
 *   1. retry transient failures with backoff (utils/retry.js),
 *   2. try each fallback adapter in order (fallbacks: [{ name, fn }]),
 *   3. return a plain result — never throws for an expected failure.
 * Returns:
 *   { status: 'ok', result, via?: fallbackName, attempts }
 *   { status: 'needs_human', kind, reason, error, attempts }
 *   { status: 'failed', kind, reason, error, attempts }
 * Aborts (cancelled) rethrow instead of returning, so a stop request is never swallowed.
 */
export async function recover(fn, { retries = 2, baseDelayMs = 500, maxDelayMs = 8000, fallbacks = [], signal, onRetry } = {}) {
  let attempts = 0;
  try {
    const result = await withRetry(
      async (attempt) => {
        attempts = attempt + 1;
        return fn(attempt);
      },
      { retries, baseDelayMs, maxDelayMs, signal, onRetry },
    );
    return { status: 'ok', result, attempts };
  } catch (err) {
    const classification = classifyFailure(err);
    if (classification.action === 'abort') throw err;
    if (classification.action === 'human') {
      return { status: 'needs_human', kind: classification.kind, reason: classification.reason, error: String(err?.message ?? err), attempts };
    }
    let lastError = err;
    for (const fb of fallbacks) {
      try {
        const result = await fb.fn();
        return { status: 'ok', result, via: fb.name, attempts };
      } catch (fbErr) {
        lastError = fbErr;
      }
    }
    const failed = classifyFailure(lastError);
    return { status: 'failed', kind: failed.kind, reason: failed.reason, error: String(lastError?.message ?? lastError), attempts };
  }
}
