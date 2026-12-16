// Token + cost monitor. Prices are USD per 1M tokens.
//
// Only prices that are confirmed are built in:
//   SubQ (subq.ai — https://subq.ai/ and https://subq.ai/introducing-subq-savant,
//   checked 2026-12-07): $0.10 input / $0.50 output / $0.01 cached input per 1M tokens,
//   the same for every SubQ model (subq-savant-*, subq-snap-*).
// Any other model: the estimate is null ("unknown") unless the user provides
// <workspace>/config/pricing.json: { "<model>": { "input": n, "output": n, "cached": n } }
// (USD per 1M tokens). Never invent a price.

import fs from 'node:fs';
import path from 'node:path';

const BUILTIN_PRICING = [
  {
    match: (model) => model.startsWith('subq-'),
    price: { input: 0.1, output: 0.5, cached: 0.01 },
    source: 'subq.ai (checked 2026-12-07)',
  },
];

// User pricing, cached per workspace root (re-read only when the root changes).
let userPricingCache = { root: null, pricing: null };

export function loadUserPricing(workspaceRoot) {
  if (userPricingCache.root === workspaceRoot) return userPricingCache.pricing;
  let pricing = {};
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(workspaceRoot, 'config', 'pricing.json'), 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [model, p] of Object.entries(raw)) {
        if (!p || typeof p !== 'object') continue;
        const input = Number(p.input);
        const output = Number(p.output);
        const cached = Number(p.cached ?? p.input);
        if (Number.isFinite(input) && Number.isFinite(output) && Number.isFinite(cached)) {
          pricing[model] = { input, output, cached };
        }
      }
    }
  } catch {
    pricing = {};
  }
  userPricingCache = { root: workspaceRoot, pricing };
  return pricing;
}

/** Price for a model, or null when no confirmed price exists. User pricing wins. */
export function priceFor(model, workspaceRoot) {
  const name = String(model ?? '');
  if (!name) return null;
  const user = workspaceRoot ? loadUserPricing(workspaceRoot)[name] : null;
  if (user) return { ...user, source: 'config/pricing.json' };
  for (const entry of BUILTIN_PRICING) {
    if (entry.match(name)) return { ...entry.price, source: entry.source };
  }
  return null;
}

/**
 * Cost estimate for one usage block { promptTokens, completionTokens, cachedTokens }.
 * Cached prompt tokens are billed at the cached rate, the rest of the prompt at input.
 * Returns { priced, usd, inputUsd, cachedUsd, outputUsd, model, source } — usd is null
 * when the price is unknown.
 */
export function estimateCost(model, usage = {}, workspaceRoot) {
  const price = priceFor(model, workspaceRoot);
  if (!price) return { priced: false, usd: null, model: String(model ?? '') };
  const prompt = Number(usage.promptTokens) || 0;
  const completion = Number(usage.completionTokens) || 0;
  const cached = Math.min(Number(usage.cachedTokens) || 0, prompt);
  const inputUsd = ((prompt - cached) * price.input) / 1e6;
  const cachedUsd = (cached * price.cached) / 1e6;
  const outputUsd = (completion * price.output) / 1e6;
  return {
    priced: true,
    usd: inputUsd + cachedUsd + outputUsd,
    inputUsd,
    cachedUsd,
    outputUsd,
    model: String(model ?? ''),
    source: price.source,
  };
}

export function formatUsd(usd) {
  return usd === null || usd === undefined ? null : `$${Number(usd).toFixed(4)}`;
}

/**
 * Optional budget thresholds from settings. Accepts both spellings:
 * settings.costWarnTokens / settings.costWarnUsd and settings.cost.{warnTokens,warnUsd}.
 * Unset (or <= 0) means no warning for that dimension.
 */
export function costThresholds(settings = {}) {
  const warnTokens = settings.costWarnTokens ?? settings.cost?.warnTokens ?? null;
  const warnUsd = settings.costWarnUsd ?? settings.cost?.warnUsd ?? null;
  return {
    warnTokens: Number(warnTokens) > 0 ? Number(warnTokens) : null,
    warnUsd: Number(warnUsd) > 0 ? Number(warnUsd) : null,
  };
}

/**
 * Which budget thresholds the session has crossed. Returns [] when none are set or
 * crossed. Each entry: { kind: 'tokens' | 'usd', threshold, value }.
 * Crossing a threshold never stops a run — the caller only warns.
 */
export function checkBudget(sessionUsage = {}, model, settings = {}, workspaceRoot) {
  const { warnTokens, warnUsd } = costThresholds(settings);
  const over = [];
  const total = Number(sessionUsage.totalTokens) || 0;
  if (warnTokens && total >= warnTokens) over.push({ kind: 'tokens', threshold: warnTokens, value: total });
  if (warnUsd) {
    const est = estimateCost(model, sessionUsage, workspaceRoot);
    if (est.priced && est.usd >= warnUsd) over.push({ kind: 'usd', threshold: warnUsd, value: est.usd });
  }
  return over;
}
