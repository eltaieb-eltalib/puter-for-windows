import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = Object.freeze({
  site_smoke_v1: { kind: 'site_smoke_v1', title: 'Synthetic static-site smoke fixture', input: { title: 'Puter demo', message: 'synthetic fixture only' } },
});
const MAX_ARTIFACT_BYTES = 64 * 1024;
const MAX_STATE_BYTES = 1024 * 1024;
const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function safeId(value) {
  const s = String(value ?? '');
  if (!ID_RE.test(s)) throw new Error('invalid_id');
  return s;
}

export class ExecutionFixtureCoordinator {
  constructor({ workspace, workerPath = path.join(HERE, 'execution-fixture-worker.js'), now = () => Date.now(), autoRun = false, reserveWorker = null, releaseWorker = null, reconcileWorker = null } = {}) {
    if (!workspace) throw new Error('workspace_required');
    this.workspace = path.resolve(workspace);
    this.stateDir = path.join(this.workspace, '.puter-agent', 'execution-fixtures');
    this.stateFile = path.join(this.stateDir, 'state.json');
    this.artifactDir = path.join(this.stateDir, 'member-files');
    this.workerPath = workerPath;
    this.now = now;
    this.autoRun = autoRun;
    this.reserveWorker = reserveWorker;
    this.releaseWorker = releaseWorker;
    this.reconcileWorker = reconcileWorker;
    this.child = null;
    this.state = { version: 1, jobs: [], processedResults: [] };
    this._load();
    this._recoverRunning();
    this._reconcileAssignments();
    this._save();
    if (this.autoRun) this.dispatch();
  }

  _load() {
    try {
      const stat = fs.statSync(this.stateFile);
      if (stat.size > MAX_STATE_BYTES) throw new Error('state_too_large');
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (data?.version === 1 && Array.isArray(data.jobs) && Array.isArray(data.processedResults)) this.state = data;
    } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
  }

  _save() {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    const data = JSON.stringify(this.state);
    if (Buffer.byteLength(data) > MAX_STATE_BYTES) throw new Error('state_too_large');
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  _recoverRunning() {
    for (const job of this.state.jobs) {
      if (job.state === 'running') {
        // The fixture builder is deterministic and idempotent. A crash leaves
        // the job queued for retry, not falsely completed.
        job.state = 'queued';
        job.recoveredAt = this.now();
        job.recoveryCount = (job.recoveryCount ?? 0) + 1;
        job.workerProcessId = null;
      }
    }
  }

  _reconcileAssignments() {
    if (!this.reconcileWorker) return;
    for (const job of this.state.jobs.filter((j) => j.fixtureId === 'site_smoke_v1' && j.schedulerJobId)) {
      const scheduler = this.reconcileWorker(job.schedulerJobId);
      if (scheduler?.state === 'completed' && job.state !== 'completed') {
        const target = path.join(this.artifactDir, job.memberWorkspaceId, 'index.html');
        try {
          const stat = fs.statSync(target);
          if (stat.size <= MAX_ARTIFACT_BYTES && scheduler.job.resultId) {
            job.state = 'completed'; job.resultId = scheduler.job.resultId; job.artifactName = 'index.html'; job.artifactBytes = stat.size; job.artifactPath = target; job.completedAt = scheduler.job.completedAt; job.checkpoint = 'recovered-completed-scheduler-and-artifact'; job.workspaceId = null;
            if (!this.state.processedResults.includes(job.resultId)) this.state.processedResults.push(job.resultId);
          }
        } catch { /* missing artifact means leave safe retry state */ }
      } else if (scheduler?.state === 'queued' && job.state === 'queued') {
        job.workerId = null; job.schedulerJobId = null; job.schedulerFixtureJobId = null;
      }
    }
  }

  listJobs() { return this.state.jobs.map((j) => structuredClone(j)); }

  enqueue({ fixtureId = 'site_smoke_v1', memberId = 'synthetic-member-a', idempotencyKey } = {}) {
    const fixture = FIXTURES[fixtureId];
    if (!fixture) return { ok: false, error: 'fixture_not_allowed' };
    const member = safeId(memberId);
    const dedupeKey = safeId(idempotencyKey ?? `request-${crypto.randomUUID()}`);
    const existing = this.state.jobs.find((j) => j.idempotencyKey === dedupeKey);
    if (existing) return { ok: true, duplicate: true, job: structuredClone(existing) };
    const job = {
      id: `fixture-${crypto.randomUUID().slice(0, 12)}`,
      idempotencyKey: dedupeKey,
      schedulerFixtureJobId: null,
      fixtureId,
      kind: fixture.kind,
      memberId: member,
      state: 'queued',
      workerId: 'local-fixture-worker',
      schedulerJobId: null,
      workspaceId: `job-${crypto.randomUUID().slice(0, 12)}`,
      memberWorkspaceId: `member-${member}`,
      createdAt: this.now(),
      resultId: null,
      artifactName: null,
      artifactBytes: 0,
      error: null,
    };
    this.state.jobs.push(job);
    this._save(); // durable enqueue before any worker process can receive it
    if (this.autoRun) this.dispatch();
    return { ok: true, duplicate: false, job: structuredClone(job) };
  }

  dispatch() {
    if (this.child || this.state.jobs.length === 0) return false;
    const running = this.state.jobs.find((j) => j.state === 'running');
    if (running) return false;
    const job = this.state.jobs.find((j) => j.state === 'queued');
    if (!job) return false;
    const fixture = FIXTURES[job.fixtureId];
    if (!fixture) { job.state = 'failed'; job.error = 'fixture_not_allowed'; this._save(); return false; }
    let reservation = null;
    if (this.reserveWorker) {
      reservation = this.reserveWorker(job);
      if (!reservation?.ok) { job.waitingReason = reservation?.error ?? 'no_demo_worker_available'; this._save(); return false; }
      job.schedulerJobId = reservation.jobId; job.schedulerFixtureJobId = reservation.schedulerFixtureJobId ?? reservation.jobId; job.workerId = reservation.workerId;
    }
    job.state = 'running';
    job.startedAt = this.now();
    this._save();
    const child = fork(this.workerPath, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json' });
    this.child = child;
    job.workerProcessId = child.pid;
    this._save();
    const onMessage = (message) => this.acceptWorkerResult(job.id, message);
    child.on('message', onMessage);
    child.once('error', (error) => this._workerFailure(job.id, String(error?.message ?? error).slice(0, 200)));
    child.once('exit', (code) => {
      if (this.child === child) this.child = null;
      const live = this.state.jobs.find((j) => j.id === job.id);
      if (live?.state === 'running') this._workerFailure(job.id, `worker_exit_${code}`);
      this.dispatch();
    });
    child.send({ type: 'build_fixture', jobId: job.id, resultId: `result-${job.id}`, fixtureId: fixture.kind, input: fixture.input });
    return true;
  }

  acceptWorkerResult(jobId, message) {
    const id = String(jobId ?? '');
    if (message?.type === 'fixture_result' && typeof message.resultId === 'string' && this.state.processedResults.includes(message.resultId)) return { accepted: false, duplicate: true };
    const job = this.state.jobs.find((j) => j.id === id);
    if (!job || job.state !== 'running') return { accepted: false, reason: 'job_not_running' };
    if (!message || message.type !== 'fixture_result' || message.jobId !== job.id) return { accepted: false, reason: 'invalid_result' };
    const resultId = safeId(message.resultId);
    if (this.state.processedResults.includes(resultId) || job.resultId === resultId) return { accepted: false, duplicate: true };
    if (message.ok !== true || message.fixtureId !== job.fixtureId) {
      job.state = 'failed'; job.error = 'fixture_failed'; job.completedAt = this.now(); this._save();
      return { accepted: true, ok: false };
    }
    const artifact = message.artifact;
    if (!artifact || artifact.name !== 'index.html' || typeof artifact.content !== 'string') return { accepted: false, reason: 'artifact_not_allowed' };
    const bytes = Buffer.byteLength(artifact.content, 'utf8');
    if (bytes > MAX_ARTIFACT_BYTES) return { accepted: false, reason: 'artifact_too_large' };
    const memberDir = path.join(this.artifactDir, job.memberWorkspaceId);
    const resolvedBase = path.resolve(this.artifactDir) + path.sep;
    const resolvedMember = path.resolve(memberDir);
    if (!resolvedMember.startsWith(resolvedBase)) return { accepted: false, reason: 'path_rejected' };
    fs.mkdirSync(memberDir, { recursive: true, mode: 0o700 });
    const target = path.join(memberDir, artifact.name);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, artifact.content, { mode: 0o600 });
    fs.renameSync(tmp, target);
    if (this.releaseWorker && job.schedulerJobId) {
      const released = this.releaseWorker(job.schedulerFixtureJobId ?? job.schedulerJobId, resultId, bytes);
      if (!released?.ok) return { accepted: false, reason: 'scheduler_completion_rejected' };
    }
    job.state = 'completed';
    job.resultId = resultId;
    job.artifactName = artifact.name;
    job.artifactBytes = bytes;
    job.artifactPath = target;
    job.completedAt = this.now();
    job.checkpoint = 'artifact_saved_to_synthetic_member_workspace';
    job.workspaceId = null; // temporary job workspace released, member files persist
    this.state.processedResults.push(resultId);
    if (this.state.processedResults.length > 256) this.state.processedResults.splice(0, this.state.processedResults.length - 256);
    this._save();
    return { accepted: true, ok: true, job: structuredClone(job) };
  }

  _workerFailure(jobId, error) {
    const job = this.state.jobs.find((j) => j.id === jobId);
    if (job?.state === 'running') { job.state = 'queued'; job.error = error; job.workerProcessId = null; this._save(); }
  }

  close() {
    if (this.child) { this.child.removeAllListeners('exit'); this.child.kill(); this.child = null; }
  }
}

export const MAX_FIXTURE_ARTIFACT_BYTES = MAX_ARTIFACT_BYTES;
export const allowedFixtureIds = Object.keys(FIXTURES);
