// Background-job tools for the model (Parallel Engine v1, spec §4.6).
//
// job_start launches a long shell command in the background and returns
// at once; the main agent stays free to keep talking. The rest poll the
// durable job state under <workspace>/.puter-agent/jobs/.
//
// Exported as `jobTools` only — registration in tools/index.js is the
// coordinator's job, not this file's.
//
// Safety, same as run_command: blocked command patterns and deny rules
// are refused, anything else needs the user's approval before it starts,
// and `cwd` must resolve inside the current workspace (PathGuard).
// Every tool checks that `job_id` is a well-formed id of this workspace's
// jobs directory — a crafted id can never reach a path outside it.

import { ToolError } from '../utils/errors.js';
import { checkCommandRules } from '../security/command-rules.js';
import { findBlockedPattern } from './terminal.js';
import { display, requireApproval, resolvePath } from './helpers.js';
import { startCommandJob, getJob, listJobs, cancelJob, readJobOutput } from '../core/parallel/jobs.js';

/** The workspace root for this call, or a ToolError when the context has none. */
function workspaceOf(ctx) {
  const root = ctx?.guard?.root;
  if (!root) throw new ToolError('No workspace is active.');
  return root;
}

/** Load a job or throw a model-readable error. The id format check inside getJob confines access to this workspace's jobs dir. */
async function loadJob(ctx, job_id) {
  const job = await getJob(workspaceOf(ctx), job_id);
  if (!job) throw new ToolError(`No job "${job_id}". Use job_list to see current jobs.`);
  return job;
}

const startTool = {
  name: 'job_start',
  description:
    'Start a long shell command as a background job and return immediately with a job_id — use this for builds, tests, servers or any command that takes a while, instead of blocking on run_command. Poll with job_status / job_result; cancel with job_cancel. The user approves the exact command first.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The full shell command line (same syntax as run_command).' },
      cwd: { type: 'string', description: 'Working dir (workspace-relative or absolute). Default: workspace.' },
      label: { type: 'string', description: 'Short human label shown in job_list (default: the command).' },
    },
    required: ['command'],
  },
  async execute({ command, cwd = '.', label }, ctx) {
    const blocked = findBlockedPattern(command);
    if (blocked) throw new ToolError(`Command refused by the safety policy (${blocked}).`);
    const rule = checkCommandRules(command, ctx.settings?.rules);
    if (rule === 'deny') throw new ToolError('Command refused: it matches a deny rule in settings.rules.denyCommands. Use another approach.');
    const dir = await resolvePath(ctx, cwd, 'run a background command in');
    if (rule !== 'allow') await requireApproval(ctx, 'runCommand', `Run background command in ${display(ctx, dir)}:\n    ${command}`);
    const job_id = startCommandJob(workspaceOf(ctx), { command, cwd: dir, label });
    return { job_id, status: 'queued', summary: `Background job ${job_id} started: ${command.slice(0, 120)}` };
  },
};

const statusTool = {
  name: 'job_status',
  description: 'Show a background job\'s current status (queued | running | done | failed | cancelled), latest progress note and exit code.',
  readOnly: true,
  parameters: {
    type: 'object',
    properties: { job_id: { type: 'string', description: 'The job_id from job_start.' } },
    required: ['job_id'],
  },
  async execute({ job_id }, ctx) {
    const job = await loadJob(ctx, job_id);
    return { job_id: job.id, status: job.status, progress: job.progress, exitCode: job.exitCode, error: job.error, label: job.label, createdAt: job.createdAt, updatedAt: job.updatedAt };
  },
};

const resultTool = {
  name: 'job_result',
  description: 'Show a background job\'s final status plus the tail of its output (stdout+stderr). Use after job_status says done/failed/cancelled, or to peek at a running job\'s output so far.',
  readOnly: true,
  parameters: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'The job_id from job_start.' },
      tailLines: { type: 'integer', description: 'How many trailing output lines to return (default 50).' },
    },
    required: ['job_id'],
  },
  async execute({ job_id, tailLines = 50 }, ctx) {
    const out = await readJobOutput(workspaceOf(ctx), job_id, { tailLines });
    if (!out) throw new ToolError(`No job "${job_id}". Use job_list to see current jobs.`);
    return out;
  },
};

const listTool = {
  name: 'job_list',
  description: 'List background jobs (newest first) with their status, label and exit code.',
  readOnly: true,
  parameters: { type: 'object', properties: {} },
  async execute(_args, ctx) {
    const jobs = await listJobs(workspaceOf(ctx));
    return {
      jobs: jobs.map((j) => ({ job_id: j.id, status: j.status, label: j.label, kind: j.kind, progress: j.progress, exitCode: j.exitCode, error: j.error, createdAt: j.createdAt })),
      summary: jobs.length ? `${jobs.length} background job(s), newest first.` : 'No background jobs yet.',
    };
  },
};

const cancelTool = {
  name: 'job_cancel',
  description: 'Cancel a queued or running background job: kills its command (whole process tree) and marks it cancelled.',
  parameters: {
    type: 'object',
    properties: { job_id: { type: 'string', description: 'The job_id from job_start.' } },
    required: ['job_id'],
  },
  async execute({ job_id }, ctx) {
    const job = await cancelJob(workspaceOf(ctx), job_id);
    if (!job) throw new ToolError(`No job "${job_id}". Use job_list to see current jobs.`);
    return { job_id: job.id, status: job.status, summary: `Job ${job.id} ${job.status}.` };
  },
};

export const jobTools = [startTool, statusTool, resultTool, listTool, cancelTool];
