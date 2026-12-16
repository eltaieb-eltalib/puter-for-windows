// Execution contract for one parallel unit (Phase 0 — Parallel Engine v1).
//
// A unit is the smallest piece of work a (weak) sub-agent is given: one task,
// a fenced set of relative paths it may touch, measurable success criteria,
// and a hard token/iteration budget. See docs/parallel-execution-spec.md §3.
//
// This module only validates contracts and normalises agent reports. It never
// runs anything, touches git, or spawns agents.

/** Agent ids double as worktree/branch names, so they must be path-safe. */
export const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

/**
 * Normalise one allowed_paths entry for comparison: forward slashes, no
 * leading `./`, no trailing slash, no empty segments. Returns null when the
 * entry is not a safe relative path (absolute, or escapes with `..`).
 */
export function normalizeAllowedPath(p) {
  if (typeof p !== 'string') return null;
  let out = p.trim().replace(/\\/g, '/');
  while (out.startsWith('./')) out = out.slice(2);
  while (out.endsWith('/') && out.length > 1) out = out.slice(0, -1);
  if (out === '' || out === '.' || out.startsWith('/') || /^[A-Za-z]:\//.test(out)) return null;
  const segments = out.split('/');
  if (segments.some((s) => s === '' || s === '..' || s === '.' || s.includes('\0'))) return null;
  return segments.join('/');
}

/** True when path `a` covers path `b` (equal, or `a` is a parent directory of `b`). */
export function pathCovers(a, b) {
  return a === b || b.startsWith(`${a}/`);
}

/** True when two normalised allowed paths overlap (one covers the other). */
export function pathsOverlap(a, b) {
  return pathCovers(a, b) || pathCovers(b, a);
}

function checkBudgetShape(budget, errors, where) {
  if (!isPlainObject(budget)) {
    errors.push(`${where}: budget must be an object {max_iterations, max_tokens}`);
    return;
  }
  if (!isPositiveInt(budget.max_iterations)) {
    errors.push(`${where}: budget.max_iterations must be a positive integer`);
  }
  if (!isPositiveInt(budget.max_tokens)) {
    errors.push(`${where}: budget.max_tokens must be a positive integer`);
  }
}

/**
 * Validate one unit contract.
 * Required: agent_id (safe unique string), task (non-empty text),
 * allowed_paths (non-empty array of safe relative paths),
 * success_criteria (non-empty array of non-empty strings),
 * budget {max_iterations, max_tokens} (positive integers).
 * Optional: dependsOn [agent_id], verifyCommand (string, run inside the worktree).
 * Extra fields (e.g. `worktree`, `report_format` from the spec example) are
 * accepted and ignored — they are filled in by the coordinator, not the author.
 */
export function validateContract(unit) {
  const errors = [];
  if (!isPlainObject(unit)) return { ok: false, errors: ['unit must be an object'] };

  if (!isNonEmptyString(unit.agent_id)) {
    errors.push('agent_id is required and must be a non-empty string');
  } else if (!AGENT_ID_RE.test(unit.agent_id)) {
    errors.push(
      `agent_id "${unit.agent_id}" must match ${AGENT_ID_RE} (letters, digits, _ and -, no slashes or dots)`,
    );
  }
  if (!isNonEmptyString(unit.task)) errors.push('task is required and must be a non-empty string');

  if (!Array.isArray(unit.allowed_paths) || unit.allowed_paths.length === 0) {
    errors.push('allowed_paths is required and must be a non-empty array');
  } else {
    for (const p of unit.allowed_paths) {
      if (normalizeAllowedPath(p) === null) {
        errors.push(`allowed_paths entry ${JSON.stringify(p)} must be a safe relative path (no absolute paths, no "..")`);
      }
    }
  }

  if (!Array.isArray(unit.success_criteria) || unit.success_criteria.length === 0) {
    errors.push('success_criteria is required and must be a non-empty array');
  } else {
    for (const c of unit.success_criteria) {
      if (!isNonEmptyString(c)) errors.push('success_criteria entries must be non-empty strings');
    }
  }

  checkBudgetShape(unit.budget, errors, unit.agent_id ?? 'unit');

  if (unit.dependsOn !== undefined) {
    if (!Array.isArray(unit.dependsOn)) {
      errors.push('dependsOn must be an array of agent_id strings');
    } else {
      for (const d of unit.dependsOn) {
        if (!isNonEmptyString(d)) errors.push('dependsOn entries must be non-empty strings');
      }
    }
  }
  if (unit.verifyCommand !== undefined && !isNonEmptyString(unit.verifyCommand)) {
    errors.push('verifyCommand must be a non-empty string when present');
  }
  return { ok: errors.length === 0, errors };
}

function findCycle(ids, edges) {
  // Kahn's algorithm: returns the ids left over when a cycle blocks progress.
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, []]));
  for (const [from, to] of edges) {
    outgoing.get(from).push(to);
    indegree.set(to, indegree.get(to) + 1);
  }
  const queue = ids.filter((id) => indegree.get(id) === 0);
  const seen = new Set();
  while (queue.length > 0) {
    const id = queue.shift();
    seen.add(id);
    for (const next of outgoing.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  return ids.filter((id) => !seen.has(id));
}

/**
 * Validate a whole batch: every unit valid, agent_ids unique, dependsOn
 * pointing at units in the batch, no dependency cycles, and no two units'
 * allowed_paths overlapping (one file must never sit in two units' scope).
 */
export function validateBatch(units) {
  const errors = [];
  if (!Array.isArray(units) || units.length === 0) {
    return { ok: false, errors: ['units must be a non-empty array'] };
  }

  const ids = [];
  const seen = new Map();
  units.forEach((unit, i) => {
    const label = isPlainObject(unit) && isNonEmptyString(unit.agent_id) ? unit.agent_id : `units[${i}]`;
    const r = validateContract(unit);
    for (const e of r.errors) errors.push(`${label}: ${e}`);
    if (isPlainObject(unit) && typeof unit.agent_id === 'string') {
      if (seen.has(unit.agent_id)) {
        errors.push(`duplicate agent_id "${unit.agent_id}" (units[${seen.get(unit.agent_id)}] and units[${i}])`);
      } else {
        seen.set(unit.agent_id, i);
        ids.push(unit.agent_id);
      }
    }
  });
  if (errors.length > 0) return { ok: false, errors };

  // dependsOn: must exist, must not be self.
  const edges = [];
  for (const unit of units) {
    for (const dep of unit.dependsOn ?? []) {
      if (!seen.has(dep)) {
        errors.push(`${unit.agent_id}: dependsOn "${dep}" does not match any unit in the batch`);
      } else if (dep === unit.agent_id) {
        errors.push(`${unit.agent_id}: dependsOn must not list itself`);
      } else {
        edges.push([dep, unit.agent_id]);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const cyclic = findCycle(ids, edges);
  if (cyclic.length > 0) {
    errors.push(`dependency cycle involving: ${cyclic.join(', ')}`);
  }

  // allowed_paths must not overlap between two units.
  const scopes = units.map((u) => ({
    id: u.agent_id,
    paths: u.allowed_paths.map((p) => normalizeAllowedPath(p)),
  }));
  for (let i = 0; i < scopes.length; i++) {
    for (let j = i + 1; j < scopes.length; j++) {
      for (const a of scopes[i].paths) {
        for (const b of scopes[j].paths) {
          if (pathsOverlap(a, b)) {
            errors.push(
              `allowed_paths overlap between "${scopes[i].id}" (${a}) and "${scopes[j].id}" (${b}): one file must not fall in two units' scope`,
            );
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

const VALID_STATUSES = new Set(['completed', 'failed', 'blocked']);
const FILE_RE = /[\w./~-]+(?:\/[\w.~+-]+)*\.[A-Za-z0-9]{1,10}\b/g;

function parseTests(raw) {
  const tests = { ran: 0, passed: 0, failed: 0 };
  if (!isPlainObject(raw)) return tests;
  const num = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  tests.passed = num(raw.passed);
  tests.failed = num(raw.failed);
  tests.ran = num(raw.ran);
  if (tests.ran === 0 && (tests.passed > 0 || tests.failed > 0)) {
    tests.ran = tests.passed + tests.failed;
  }
  return tests;
}

function testsFromText(text) {
  const tests = { ran: 0, passed: 0, failed: 0 };
  const grab = (re) => {
    const m = text.match(re);
    return m ? parseInt(m[1], 10) : 0;
  };
  tests.passed = grab(/(\d+)\s*passed\b/i);
  tests.failed = grab(/(\d+)\s*failed\b/i);
  tests.ran = grab(/(\d+)\s*(?:tests?\s*)?ran\b/i) || grab(/ran\s*(?:\D*?)(\d+)\s*tests?/i);
  if (tests.ran === 0 && (tests.passed > 0 || tests.failed > 0)) {
    tests.ran = tests.passed + tests.failed;
  }
  return tests;
}

function filesFromText(text) {
  const found = new Set();
  for (const m of text.matchAll(FILE_RE)) {
    const f = m[0].replace(/^\.\//, '');
    if (!f.includes('..')) found.add(f);
  }
  return [...found];
}

function inferStatus(text) {
  // "0 failed" / "no failures" is a success signal, not a failure one.
  const cleaned = text
    .replace(/\b0\s+failed\b/gi, '')
    .replace(/\bno\s+failures?\b/gi, '');
  if (/\b(failed|failure|error|blocked|blocker|could not|unable to)\b/i.test(cleaned)) {
    return /\bblocked\b/i.test(cleaned) && !/\bfailed\b/i.test(cleaned) ? 'blocked' : 'failed';
  }
  if (/\b(completed|complete|done|success|successful|passed|all tests pass)\b/i.test(cleaned)) return 'completed';
  return null;
}

/** Human-readable text of a structured report (status-like fields only). */
function reportText(obj) {
  const parts = [];
  for (const key of ['summary', 'message', 'text', 'content', 'note', 'error', 'status']) {
    if (typeof obj[key] === 'string' && obj[key]) parts.push(obj[key]);
  }
  return parts.join(' ');
}

/**
 * Normalise a sub-agent report into the contract shape:
 * { agent_id, status, changed_files, tests: {ran, passed, failed}, blockers }.
 *
 * Accepts a structured object, a JSON string, or free text. From free text it
 * extracts what it can (status keywords, test counts, file-like paths) and
 * puts the rest in `blockers`. When the text cannot be understood at all the
 * status is `blocked` and the whole text becomes a blocker.
 */
export function normalizeReport(agent_id, raw) {
  const base = { agent_id, status: 'blocked', changed_files: [], tests: { ran: 0, passed: 0, failed: 0 }, blockers: [] };

  let obj = null;
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        obj = null;
      }
    }
  } else if (isPlainObject(raw)) {
    obj = raw;
  } else if (raw !== undefined && raw !== null) {
    text = String(raw);
  }

  if (obj && isPlainObject(obj)) {
    if (typeof obj.agent_id === 'string' && obj.agent_id) base.agent_id = obj.agent_id;
    if (typeof obj.status === 'string' && VALID_STATUSES.has(obj.status)) base.status = obj.status;
    if (Array.isArray(obj.changed_files)) {
      base.changed_files = [...new Set(obj.changed_files.filter((f) => typeof f === 'string' && f))];
    }
    base.tests = parseTests(obj.tests);
    if (Array.isArray(obj.blockers)) {
      base.blockers = obj.blockers.filter((b) => typeof b === 'string' && b).map((b) => b.trim());
    }
    // A structured report without a valid status: infer from its human-readable
    // fields only (never from the whole JSON — keys like tests.failed would
    // read as a failure). Otherwise it is blocked (unverifiable claim).
    if (!VALID_STATUSES.has(obj.status)) {
      const hint = inferStatus(reportText(obj));
      base.status = hint ?? 'blocked';
      if (base.status === 'blocked') base.blockers.push('report had no usable status field');
    }
    return base;
  }

  // Free text (or an unparsable JSON-looking string).
  const trimmed = text.trim();
  if (!trimmed) {
    base.blockers = ['empty report'];
    return base;
  }
  const inferred = inferStatus(trimmed);
  base.status = inferred ?? 'blocked';
  base.changed_files = filesFromText(trimmed);
  base.tests = testsFromText(trimmed);
  if (base.status === 'blocked') {
    base.blockers = [trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}…` : trimmed];
  }
  return base;
}
