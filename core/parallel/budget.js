// Agent Budget Manager (Phase 0 — Parallel Engine v1).
//
// One hard budget per parallel unit: a step ceiling (runAgentLoop iterations)
// and a token ceiling (prompt + completion). The coordinator calls tick()
// after every loop step; once exceeded, the agent stops immediately with a
// `budget_exceeded` failure and no automatic retry — see
// docs/parallel-execution-spec.md §4.7/§4.8.
//
// Token counting reuses usageTotals() from core/agent-loop.js, so provider
// usage shapes (OpenAI / Anthropic / Gemini) are normalised the same way as
// the main loop counts them.

import { usageTotals } from '../agent-loop.js';

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

function assertBudgetShape({ maxIterations, maxTokens }) {
  if (!isPositiveInt(maxIterations)) {
    throw new Error(`invalid budget: maxIterations must be a positive integer, got ${JSON.stringify(maxIterations)}`);
  }
  if (!isPositiveInt(maxTokens)) {
    throw new Error(`invalid budget: maxTokens must be a positive integer, got ${JSON.stringify(maxTokens)}`);
  }
}

/** Accept a contract budget, a direct spec, or a whole unit contract. */
export function resolveBudgetSpec(spec) {
  if (spec && typeof spec === 'object') {
    if (spec.budget && typeof spec.budget === 'object') {
      return {
        maxIterations: spec.budget.max_iterations ?? spec.budget.maxIterations,
        maxTokens: spec.budget.max_tokens ?? spec.budget.maxTokens,
      };
    }
    return {
      maxIterations: spec.max_iterations ?? spec.maxIterations,
      maxTokens: spec.max_tokens ?? spec.maxTokens,
    };
  }
  return { maxIterations: undefined, maxTokens: undefined };
}

export class AgentBudget {
  constructor(spec) {
    const { maxIterations, maxTokens } = resolveBudgetSpec(spec);
    assertBudgetShape({ maxIterations, maxTokens });
    this.maxIterations = maxIterations;
    this.maxTokens = maxTokens;
    this.iterations = 0;
    this.tokens = 0;
  }

  /**
   * Record one loop step. `tokens` may be a plain token count or a provider
   * usage object ({prompt_tokens/completion_tokens, ...} — normalised with
   * usageTotals). Counts one iteration even when no token figure is given.
   * Returns this, for `budget.tick(...).exceeded` chains.
   */
  tick({ tokens } = {}) {
    this.iterations += 1;
    if (typeof tokens === 'number') {
      this.tokens += Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
    } else if (tokens && typeof tokens === 'object') {
      this.tokens += usageTotals(tokens).totalTokens;
    }
    return this;
  }

  /** True once either ceiling is passed (strictly over, so the Nth allowed step still runs). */
  get exceeded() {
    return this.iterations > this.maxIterations || this.tokens > this.maxTokens;
  }

  /** Null while inside budget; otherwise 'max_iterations' or 'max_tokens' (iterations win ties). */
  get reason() {
    if (this.iterations > this.maxIterations) return 'max_iterations';
    if (this.tokens > this.maxTokens) return 'max_tokens';
    return null;
  }

  get usage() {
    return {
      iterations: this.iterations,
      tokens: this.tokens,
      maxIterations: this.maxIterations,
      maxTokens: this.maxTokens,
    };
  }

  get remaining() {
    return {
      iterations: Math.max(0, this.maxIterations - this.iterations),
      tokens: Math.max(0, this.maxTokens - this.tokens),
    };
  }
}

/** Build a budget from a contract's budget block (or a direct spec); throws a clear error on bad values. */
export function createBudget(spec) {
  return new AgentBudget(spec);
}
