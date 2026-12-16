import { queryTaskLog, summarizeTaskLog, queryRuns } from '../core/task-log.js';

// Task log monitor (Phase 1): a queryable view over the audit log and run
// history that already exist. Read-only; the logs stay append-only and
// redacted (audit.js masks secrets at write time).

const logTool = {
  name: 'task_log',
  description: 'Query the task log (the redacted audit log of state-changing tool calls): filter by tool, success/failure, date range or text, and get per-tool counts plus recent errors. Use it to check what a task did, what failed, and what to retry. Read-only calls are not logged.',
  readOnly: true,
  parameters: {
    type: 'object',
    properties: {
      tool: { type: 'string', description: 'Only entries for this tool.' },
      ok: { type: 'boolean', description: 'true = only successes, false = only failures.' },
      since: { type: 'string', description: 'ISO date; only entries at/after this.' },
      until: { type: 'string', description: 'ISO date; only entries at/before this.' },
      text: { type: 'string', description: 'Substring matched against tool, error and arguments.' },
      limit: { type: 'integer', description: 'Max entries (default 20).' },
      summary: { type: 'boolean', description: 'true = counts per tool + recent errors instead of entries.' },
    },
  },
  async execute({ tool, ok, since, until, text, limit = 20, summary = false }, ctx) {
    if (summary) {
      const s = await summarizeTaskLog(ctx.guard.root, { since });
      return { ...s, summary: `${s.total} logged call(s): ${s.ok} ok, ${s.failed} failed` };
    }
    const entries = await queryTaskLog(ctx.guard.root, { tool, ok, since, until, text, limit });
    return {
      count: entries.length,
      entries,
      summary: `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}${tool ? ` for ${tool}` : ''}${ok === false ? ' (failures only)' : ''}`,
    };
  },
};

const runsTool = {
  name: 'task_runs',
  description: 'List past agent runs (newest first), optionally filtered by status (done/failed/...) or session. Use it to see whether a request was done before and how it ended.',
  readOnly: true,
  parameters: {
    type: 'object',
    properties: {
      status: { type: 'string' },
      sessionId: { type: 'string' },
      limit: { type: 'integer', description: 'Max runs (default 10).' },
    },
  },
  async execute({ status, sessionId, limit = 10 }, ctx) {
    const runs = await queryRuns(ctx.guard.root, { status, sessionId, limit });
    const lines = runs.map((r) => `${r.at ?? ''} ${r.status ?? ''} — ${String(r.goal ?? '').slice(0, 100)} (${r.steps ?? '?'} steps, ${r.ms ?? '?'} ms)`);
    return { count: runs.length, runs, summary: lines.join('\n') || '(no runs)' };
  },
};

export const taskLogTools = [logTool, runsTool];
