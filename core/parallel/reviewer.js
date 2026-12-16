// Independent Code Reviewer (Parallel Engine v2 — Intelligence, spec §2).
//
// Runs AFTER a unit's tests pass and BEFORE its merge. A merge blocked
// here keeps its worktree, so the user can inspect the problem.
//
// Two layers:
//   1. Rules (free, no model call, always run when enabled): out-of-scope
//      files, leaked secrets, missing tests for new source files, dead
//      (never-referenced) top-level code in the changed files.
//   2. Model review (opt-in via settings.reviewer.modelReview): a second
//      model reads the changed files and adds findings. Model findings are
//      capped at "warning" unless they are a secret or an out-of-scope
//      file — a model false positive must never block a merge on its own.
//
// Verdict: 'block' when any critical finding exists, 'warn' when only
// warnings, 'pass' otherwise. The report is saved with the merge result
// (state.units[id].review), so the merge decision is auditable.

import fs from 'node:fs/promises';
import path from 'node:path';
import { isWithinAllowed } from './aggregator.js';

const MAX_FILES_SCAN = 200;
const MAX_FILE_BYTES = 200_000;
const MAX_MODEL_CHARS = 8000;

/** High-confidence secret patterns. The generic assignment pattern only
 *  fires on long values that do not look like a placeholder/test value. */
const SECRET_PATTERNS = [
  { kind: 'secret', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, detail: 'private key material' },
  { kind: 'secret', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, detail: 'GitHub personal access token' },
  { kind: 'secret', re: /github_pat_[A-Za-z0-9_]{10,}/, detail: 'GitHub fine-grained token' },
  { kind: 'secret', re: /\bsk-[A-Za-z0-9]{20,}/, detail: 'API key (sk-…)' },
  { kind: 'secret', re: /\bAKIA[0-9A-Z]{16}\b/, detail: 'AWS access key id' },
  { kind: 'secret', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, detail: 'Slack token' },
];

const PLACEHOLDER_VALUE = /test|example|fake|xxx|placeholder|changeme|dummy|sample|your[_-]?key|todo/i;

function genericSecretHit(content) {
  const re = /(api[_-]?key|secret|password|passwd|auth[_-]?token|access[_-]?token)\s*[:=]\s*['"]([^'"]+)['"]/gi;
  let m;
  while ((m = re.exec(content)) !== null) {
    const value = m[2] ?? '';
    if (value.length >= 16 && !PLACEHOLDER_VALUE.test(value)) {
      return `hardcoded ${m[1].toLowerCase()} (value ${value.length} chars)`;
    }
  }
  return null;
}

const SECRET_FILENAMES = /(^|\/)\.env(\.|$)|(^|\/)[^/]*\.(pem|key)$|(^|\/)id_rsa([^/]*)$/i;

const isTestFile = (rel) => /(^|\/)(tests?|__tests__)\//.test(rel) || /\.test\.[cm]?js$/.test(rel) || /\.spec\.[cm]?js$/.test(rel);
const isSourceFile = (rel) => /\.[cm]?js$/.test(rel) && !isTestFile(rel);

async function readIfSmall(abs, maxBytes = MAX_FILE_BYTES) {
  try {
    const stat = await fs.stat(abs);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return await fs.readFile(abs, 'utf8');
  } catch {
    return null;
  }
}

/** Walk the unit's allowed paths inside the worktree (bounded), returning relative .js paths. */
async function listJsUnder(root, allowedPaths) {
  const out = [];
  const skip = new Set(['node_modules', '.git', '.puter-agent']);
  async function walk(dir, rel) {
    if (out.length >= MAX_FILES_SCAN) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES_SCAN) return;
      if (skip.has(e.name)) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), childRel);
      else if (e.isFile() && /\.[cm]?js$/.test(e.name)) out.push(childRel);
    }
  }
  for (const ap of allowedPaths ?? []) {
    await walk(path.join(root, ap), ap);
  }
  return out;
}

const TOP_LEVEL_DEF = /^(?:export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/m;

/** Top-level definitions in one file: [{ name, line, exported }]. */
function topLevelDefs(content) {
  const defs = [];
  for (const [i, line] of String(content ?? '').split('\n').entries()) {
    const m = TOP_LEVEL_DEF.exec(line);
    if (!m) continue;
    const name = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (!name) continue;
    defs.push({ name, line: i + 1, exported: /^\s*export\b/.test(line) });
  }
  return defs;
}

function countRefs(corpus, name, ownFile, ownLine) {
  // Count occurrences of the name outside its own definition line.
  const re = new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`);
  let count = 0;
  for (const { rel, content } of corpus) {
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (rel === ownFile && i + 1 === ownLine) continue;
      if (re.test(lines[i])) count++;
    }
  }
  return count;
}

/**
 * Optional model pass: the reviewer model reads the changed files and
 * returns findings as JSON. Returns [] on any failure — the rule layer
 * is the authority; a failed model call never blocks a merge.
 */
export async function reviewWithModel({ provider, model, reviewerModel, worktreePath, changedFiles, maxChars = MAX_MODEL_CHARS, signal } = {}) {
  const reviewer = reviewerModel ?? model ?? null;
  if (!provider || typeof provider.chat !== 'function' || !reviewer || !(changedFiles ?? []).length) return [];
  const chunks = [];
  let total = 0;
  for (const rel of changedFiles) {
    if (total >= maxChars) break;
    const content = await readIfSmall(path.join(worktreePath, rel));
    if (content === null) continue;
    const piece = `--- ${rel} ---\n${content.slice(0, maxChars - total)}`;
    chunks.push(piece);
    total += piece.length;
  }
  if (!chunks.length) return [];
  let reply;
  try {
    reply = await provider.chat({
      model: reviewer,
      messages: [
        { role: 'system', content: 'You are an independent code reviewer. Read the changed files and reply with ONLY a JSON object: {"findings": [{"severity": "critical" | "warning" | "info", "kind": "secret" | "out-of-scope" | "dead-code" | "missing-test" | "other", "file": "<path>", "detail": "<one sentence>"}]}. Only report real problems you can point at in the code; an empty findings array means the change is clean. Never flag test fixtures or placeholder values as secrets.' },
        { role: 'user', content: chunks.join('\n') },
      ],
      tools: [],
      signal,
      maxTokens: 800,
    });
  } catch {
    return [];
  }
  const text = String(reply?.content ?? reply?.message?.content ?? '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    const list = Array.isArray(parsed?.findings) ? parsed.findings : [];
    return list
      .filter((f) => f && typeof f.detail === 'string' && f.detail.trim())
      .map((f) => {
        // A model false positive must never block a merge on its own:
        // 'critical' from the model becomes 'warning' unless it is a
        // secret or an out-of-scope file (the two checkable kinds).
        const critical = f.severity === 'critical' && ['secret', 'out-of-scope'].includes(f.kind);
        return {
          severity: critical ? 'critical' : f.severity === 'info' ? 'info' : 'warning',
          kind: ['secret', 'out-of-scope', 'dead-code', 'missing-test', 'other'].includes(f.kind) ? f.kind : 'other',
          file: typeof f.file === 'string' ? f.file : null,
          detail: f.detail.trim().slice(0, 500),
          source: 'model',
        };
      });
  } catch {
    return [];
  }
}

/**
 * Review one unit's changed files.
 * Returns { verdict: 'pass'|'warn'|'block', findings: [...] }.
 * findings: { severity: 'critical'|'warning'|'info', kind, file, detail, source: 'rules'|'model' }.
 */
export async function reviewChanges({ workspace, worktreePath, changedFiles = [], deletedFiles = [], allowedPaths = [], provider = null, model = null, settings = {}, modelReview = null } = {}) {
  const findings = [];
  const allFiles = [...(changedFiles ?? []), ...(deletedFiles ?? [])];

  // 1. Out-of-scope files (critical — the scope check in verifyUnit already
  //    fails these, but the review records them for the audit trail).
  for (const rel of allFiles) {
    if (!isWithinAllowed(allowedPaths, rel)) {
      findings.push({ severity: 'critical', kind: 'out-of-scope', file: rel, detail: `file is outside allowed_paths (${(allowedPaths ?? []).join(', ')})`, source: 'rules' });
    }
  }

  // 2. Secrets in changed file contents + secret filenames.
  for (const rel of changedFiles ?? []) {
    if (SECRET_FILENAMES.test(rel)) {
      findings.push({ severity: 'critical', kind: 'secret', file: rel, detail: 'secret/key file must never be merged', source: 'rules' });
      continue;
    }
    const content = await readIfSmall(path.join(worktreePath, rel));
    if (content === null) continue;
    for (const { re, detail } of SECRET_PATTERNS) {
      if (re.test(content)) {
        findings.push({ severity: 'critical', kind: 'secret', file: rel, detail, source: 'rules' });
        break;
      }
    }
    const generic = genericSecretHit(content);
    if (generic) {
      findings.push({ severity: 'critical', kind: 'secret', file: rel, detail: generic, source: 'rules' });
    }
  }

  // 3. Missing tests for NEW source files (a new .js file with no test file).
  for (const rel of changedFiles ?? []) {
    if (!isSourceFile(rel)) continue;
    const inMain = workspace ? await fs.access(path.join(workspace, rel)).then(() => true, () => false) : true;
    if (inMain) continue; // modified, not new
    const base = rel.replace(/\.[cm]?js$/, '');
    const testChecks = await Promise.all([
      fs.access(path.join(worktreePath, `${base}.test.js`)).then(() => true, () => false),
      fs.access(path.join(worktreePath, `${base}.test.mjs`)).then(() => true, () => false),
      fs.access(path.join(worktreePath, `tests/${path.basename(base)}.test.js`)).then(() => true, () => false),
    ]);
    if (!testChecks.some(Boolean)) {
      findings.push({ severity: 'warning', kind: 'missing-test', file: rel, detail: 'new source file has no matching test file', source: 'rules' });
    }
  }

  // 4. Dead code: non-exported top-level definitions in changed .js files
  //    that nothing else in the unit's scope references. Exported names are
  //    skipped — they may be used outside the changed files.
  const jsFiles = await listJsUnder(worktreePath, allowedPaths);
  const corpus = [];
  for (const rel of jsFiles) {
    const content = await readIfSmall(path.join(worktreePath, rel));
    if (content !== null) corpus.push({ rel, content });
  }
  for (const rel of changedFiles ?? []) {
    if (!isSourceFile(rel)) continue;
    const entry = corpus.find((c) => c.rel === rel);
    if (!entry) continue;
    for (const def of topLevelDefs(entry.content)) {
      if (def.exported) continue;
      if (countRefs(corpus, def.name, rel, def.line) === 0) {
        findings.push({ severity: 'warning', kind: 'dead-code', file: rel, detail: `top-level "${def.name}" (line ${def.line}) is never referenced in the unit's scope`, source: 'rules' });
      }
    }
  }

  // 5. Optional model pass.
  const wantModel = modelReview ?? settings.reviewer?.modelReview ?? false;
  if (wantModel) {
    const modelFindings = await reviewWithModel({
      provider,
      model,
      reviewerModel: settings.reviewer?.reviewerModel ?? settings.advisor?.reviewerModel ?? null,
      worktreePath,
      changedFiles,
    });
    findings.push(...modelFindings);
  }

  const verdict = findings.some((f) => f.severity === 'critical') ? 'block' : findings.some((f) => f.severity === 'warning') ? 'warn' : 'pass';
  return { verdict, findings };
}
