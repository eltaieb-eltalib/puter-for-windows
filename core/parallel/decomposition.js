// Task Decomposition (Parallel Engine v2 — Intelligence, spec §2).
//
// Turns a user's task description into small, verifiable parallel units
// (the contract in core/parallel/contract.js) that runBatch can execute.
// The model proposes the split; this module is the gatekeeper — a unit
// only passes when it is small, fenced and verifiable:
//
//   - a non-empty task, agent_id and success_criteria (a unit with no
//     measurable success criteria is rejected, with a reason);
//   - a non-empty allowed_paths list of safe relative paths;
//   - a budget (filled with DEFAULT_UNIT_BUDGET when the model omits it);
//   - allowed_paths that do not overlap any other accepted unit;
//   - dependsOn that names only accepted units, with no dependency cycle.
//
// Rejected units are returned with their reason instead of being silently
// dropped, so the caller (or the user) can see what did not decompose.

import { validateContract, validateBatch, normalizeAllowedPath, pathsOverlap } from './contract.js';
import { topoOrder } from '../dag.js';

export const DEFAULT_UNIT_BUDGET = Object.freeze({ max_iterations: 10, max_tokens: 50000 });

const DECOMPOSE_SYSTEM = `You split a coding task into small parallel worker units. Reply with ONLY a JSON object, no prose around it:
{"units": [{"agent_id": "unit-<short-name>", "task": "<one concrete job>", "allowed_paths": ["<relative dir or file>", "..."], "success_criteria": ["<measurable check>", "..."], "budget": {"max_iterations": 10, "max_tokens": 50000}, "dependsOn": ["<agent_id>"], "verifyCommand": "<command run inside the unit worktree, or omit>"}]}
Rules:
- Each unit is ONE small job one agent can finish alone. Split a big job into more units instead of one large unit.
- allowed_paths of two units must NEVER overlap (no shared file or directory).
- success_criteria must be checkable (a file exists, a test passes, a command exits 0) — never "code is good".
- dependsOn only when one unit truly needs another's merged files first; prefer independent units.
- If the task cannot be split into independent units with non-overlapping paths, return {"units": []}.`;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseDecomposeReply(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { units: [], raw };
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return { units: [], raw };
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return { units: Array.isArray(parsed?.units) ? parsed.units : [], raw };
  } catch {
    return { units: [], raw };
  }
}

/** Dependency cycle in the accepted units (DFS). Returns the cycle path or []. */
function findCycleIds(units) {
  const byId = new Map(units.map((u) => [u.agent_id, u]));
  const state = new Map(); // 0 = unvisited, 1 = in stack, 2 = done
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      if (state.get(dep) === 1) return [...stack.slice(stack.indexOf(dep)), dep];
      if (!state.get(dep)) {
        const cycle = visit(dep);
        if (cycle.length) return cycle;
      }
    }
    stack.pop();
    state.set(id, 2);
    return [];
  };
  for (const u of units) {
    if (!state.get(u.agent_id)) {
      const cycle = visit(u.agent_id);
      if (cycle.length) return cycle;
    }
  }
  return [];
}

/**
 * Decompose a task description into parallel units.
 * Returns { units, rejected: [{ unit, reason }], order, raw, error? }.
 * order is the topological order of agent_ids (dependencies first).
 * When no provider is available, or the model call fails, or the model
 * returns no usable units, units is [] and error explains why — the
 * caller then does the task directly instead of guessing a split.
 */
export async function decomposeTask(description, { provider, model = null, settings = {}, maxTokens = 1200, signal } = {}) {
  const desc = String(description ?? '').trim();
  if (!desc) return { units: [], rejected: [], order: [], raw: '', error: 'empty task description' };
  if (!provider || typeof provider.chat !== 'function') {
    return { units: [], rejected: [], order: [], raw: '', error: 'no provider available for decomposition' };
  }
  let reply;
  try {
    reply = await provider.chat({
      model,
      messages: [
        { role: 'system', content: DECOMPOSE_SYSTEM },
        { role: 'user', content: `Split this task into parallel units:\n${desc}` },
      ],
      tools: [],
      signal,
      maxTokens,
    });
  } catch (err) {
    return { units: [], rejected: [], order: [], raw: '', error: `decomposition call failed: ${err?.message ?? err}` };
  }
  const { units: candidates, raw } = parseDecomposeReply(reply?.content ?? reply?.message?.content ?? '');
  if (!candidates.length) {
    return { units: [], rejected: [], order: [], raw, error: 'model returned no units (task may not be splittable)' };
  }

  const units = [];
  const rejected = [];
  const seenIds = new Set();
  const acceptedPaths = []; // [{ agent_id, paths: [normalised] }]
  for (const candidate of candidates) {
    const label = isPlainObject(candidate) && typeof candidate.agent_id === 'string' ? candidate.agent_id : '(no agent_id)';
    const unit = isPlainObject(candidate) ? { ...candidate } : {};
    // Budget: fill the default when the model omits it or gives a bad shape.
    if (!isPlainObject(unit.budget) || !Number.isInteger(unit.budget.max_iterations) || !Number.isInteger(unit.budget.max_tokens)) {
      unit.budget = { ...DEFAULT_UNIT_BUDGET };
    }
    const check = validateContract(unit);
    if (!check.ok) {
      rejected.push({ unit: candidate, reason: check.errors.join('; ') });
      continue;
    }
    if (seenIds.has(unit.agent_id)) {
      rejected.push({ unit: candidate, reason: `duplicate agent_id "${unit.agent_id}"` });
      continue;
    }
    const normPaths = (unit.allowed_paths ?? []).map(normalizeAllowedPath).filter(Boolean);
    const clash = acceptedPaths.find((a) => a.paths.some((p) => normPaths.some((q) => pathsOverlap(p, q))));
    if (clash) {
      rejected.push({ unit: candidate, reason: `allowed_paths overlap with unit "${clash.agent_id}"` });
      continue;
    }
    seenIds.add(unit.agent_id);
    acceptedPaths.push({ agent_id: unit.agent_id, paths: normPaths });
    units.push(unit);
  }

  // dependsOn must name accepted units only. Fixpoint: rejecting one
  // unit can orphan a unit that depended on it, which is rejected too.
  let kept = units;
  let changed = true;
  while (changed) {
    changed = false;
    const ids = new Set(kept.map((u) => u.agent_id));
    const next = [];
    for (const unit of kept) {
      const badDep = (unit.dependsOn ?? []).find((d) => d === unit.agent_id || !ids.has(d));
      if (badDep) {
        rejected.push({ unit, reason: `dependsOn "${badDep}" is not an accepted unit` });
        changed = true;
        continue;
      }
      next.push(unit);
    }
    kept = next;
  }

  // Cycles: reject the units in the cycle, keep the rest.
  const cycle = findCycleIds(kept);
  let finalUnits = kept;
  if (cycle.length) {
    const inCycle = new Set(cycle);
    finalUnits = kept.filter((u) => {
      if (!inCycle.has(u.agent_id)) return true;
      rejected.push({ unit: u, reason: `dependency cycle involving: ${cycle.join(', ')}` });
      return false;
    });
  }

  // Final gate: the same validation runBatch applies.
  const batchCheck = validateBatch(finalUnits);
  if (!batchCheck.ok) {
    return { units: [], rejected: [...rejected, ...finalUnits.map((u) => ({ unit: u, reason: batchCheck.errors.join('; ') }))], order: [], raw, error: `decomposed batch failed validation: ${batchCheck.errors.join('; ')}` };
  }

  let order = finalUnits.map((u) => u.agent_id);
  try {
    order = topoOrder(finalUnits.map((u) => ({ ...u, id: u.agent_id, dependsOn: u.dependsOn ?? [] }))).map((u) => u.agent_id);
  } catch {
    order = finalUnits.map((u) => u.agent_id);
  }
  return { units: finalUnits, rejected, order, raw };
}
