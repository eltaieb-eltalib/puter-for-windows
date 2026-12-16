// Task log & monitor (Phase 1): a queryable view over the logs that already exist.
//
// What already existed: core/audit.js (append-only redacted JSONL audit.log of
// state-changing tool calls, with tail() only), core/run-history.js (runs.jsonl,
// one record per agent run, with list()/findSimilar()) and core/ledger.js
// (in-memory evidence ledger). What was missing: a way to ASK the log —
// "show me the failed delete_file calls from today", "how many commands failed
// this week" — without reading the whole file by hand. That is this module.
// It reads, never writes: the logs stay append-only and redacted (audit.js
// already masks secrets and clips long arguments).
//
// Note: audit.log records only state-changing tools (registry.execute audits
// non-readOnly calls). Read-only calls are not in the log by design.

import fs from 'node:fs/promises';
import path from 'node:path';
import { RunHistory } from './run-history.js';

async function readJsonl(file) {
  let text = '';
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * Query the audit log. Filters: { tool, ok, since, until, text, limit }.
 * `since`/`until` are ISO dates or epoch ms. `text` matches tool name, error
 * and arguments (already redacted at write time). Newest first.
 */
export async function queryTaskLog(workspace, { tool, ok, since, until, text, limit = 50 } = {}) {
  const entries = await readJsonl(path.join(workspace, '.puter-agent', 'audit.log'));
  const sinceMs = since ? Date.parse(since) : null;
  const untilMs = until ? Date.parse(until) : null;
  const needle = text ? String(text).toLowerCase() : null;
  const out = [];
  for (const e of entries.reverse()) {
    if (tool && e.tool !== tool) continue;
    if (ok !== undefined && Boolean(e.ok) !== Boolean(ok)) continue;
    const at = Date.parse(e.at ?? '') || 0;
    if (sinceMs && at < sinceMs) continue;
    if (untilMs && at > untilMs) continue;
    if (needle && !`${e.tool ?? ''} ${e.error ?? ''} ${JSON.stringify(e.args ?? '')}`.toLowerCase().includes(needle)) continue;
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

/** Counts over the audit log: totals, per-tool ok/failed, recent errors. */
export async function summarizeTaskLog(workspace, { since } = {}) {
  const entries = await readJsonl(path.join(workspace, '.puter-agent', 'audit.log'));
  const sinceMs = since ? Date.parse(since) : null;
  const summary = { total: 0, ok: 0, failed: 0, byTool: {}, errors: [] };
  for (const e of entries) {
    const at = Date.parse(e.at ?? '') || 0;
    if (sinceMs && at < sinceMs) continue;
    summary.total++;
    const t = (summary.byTool[e.tool ?? '(unknown)'] ??= { ok: 0, failed: 0 });
    if (e.ok) {
      summary.ok++;
      t.ok++;
    } else {
      summary.failed++;
      t.failed++;
      if (summary.errors.length < 20) summary.errors.push({ at: e.at, tool: e.tool, error: String(e.error ?? '').slice(0, 200) });
    }
  }
  return summary;
}

/** Agent runs (from runs.jsonl) filtered by status and/or session. Newest first. */
export async function queryRuns(workspace, { status, sessionId, limit = 20 } = {}) {
  const history = new RunHistory(workspace);
  const runs = await history.list(Math.max(limit, 50), { sessionId });
  return runs.filter((r) => status === undefined || r.status === status).slice(0, limit);
}
