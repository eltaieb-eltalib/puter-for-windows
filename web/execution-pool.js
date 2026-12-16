import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Demo-only control plane. These records are deliberately in-memory and use
// synthetic workspaces. This module cannot contact worker URLs or execute code.
const JOB_KINDS = Object.freeze({
  python_test: { label: 'اختبار Python', needs: ['python'], minRamGb: 1 },
  web_preview: { label: 'معاينة موقع', needs: ['node'], minRamGb: 2 },
  android_build: { label: 'بناء Android تجريبي', needs: ['java', 'android-sdk'], minRamGb: 2 },
});
const demoWorkers = () => [
  { id: 'demo-worker-01', name: 'worker-demo-01', state: 'awake', capacityRamGb: 8, usedRamGb: 2.1, capabilities: ['python', 'node'], activeJobId: null, idleSince: Date.now() - 8 * 60_000, lastHealthAt: Date.now() - 12_000, supportsSleep: true, isDemo: true },
  { id: 'demo-worker-02', name: 'worker-demo-02', state: 'awake', capacityRamGb: 8, usedRamGb: 5.4, capabilities: ['python', 'node', 'java', 'android-sdk'], activeJobId: 'demo-job-running', idleSince: null, lastHealthAt: Date.now() - 9_000, supportsSleep: true, isDemo: true },
  { id: 'demo-worker-03', name: 'worker-demo-03', state: 'sleeping', capacityRamGb: 8, usedRamGb: 0, capabilities: ['python', 'node', 'java', 'android-sdk'], activeJobId: null, idleSince: Date.now() - 31 * 60_000, lastHealthAt: Date.now() - 31 * 60_000, supportsSleep: true, isDemo: true },
];

export class ExecutionPoolDemo {
  constructor({ now = () => Date.now(), workers = demoWorkers(), statePath = null } = {}) {
    this.now = now;
    this.statePath = statePath;
    this.workers = workers.map((w) => ({ ...w, capabilities: [...w.capabilities] }));
    this.jobs = [{ id: 'demo-job-running', memberId: 'synthetic-member-a', kind: 'android_build', label: JOB_KINDS.android_build.label, state: 'running', workerId: 'demo-worker-02', workspaceId: 'synthetic-workspace-a', memberWorkspaceId: 'synthetic-member-files-a', createdAt: this.now() - 4 * 60_000, checkpoint: 'build-started' }];
    this.events = [];
    this._load();
    this._recoverPersistedFixtures();
    this._save();
  }

  _load() {
    if (!this.statePath) return;
    try {
      const st = fs.statSync(this.statePath);
      if (st.size > 1024 * 1024) throw new Error('scheduler_state_too_large');
      const d = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (d?.version === 1 && Array.isArray(d.workers) && Array.isArray(d.jobs) && Array.isArray(d.events)) {
        this.workers = d.workers; this.jobs = d.jobs; this.events = d.events;
      }
    } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
  }

  _recoverPersistedFixtures() {
    for (const job of this.jobs.filter((j) => j.kind === 'site_smoke_v1' && j.state === 'running')) {
      const worker = this.workers.find((w) => w.id === job.workerId);
      if (worker?.activeJobId === job.id) { worker.activeJobId = null; worker.usedRamGb = Math.max(0, worker.usedRamGb - 1); worker.idleSince = this.now(); }
      job.state = 'queued'; job.workerId = null; job.startedAt = null; job.reconciledAt = this.now(); job.checkpoint = 'requeued-after-process-restart';
      this.events.push({ at: this.now(), type: 'fixed_fixture_reconciled', jobId: job.id });
    }
  }

  _save() {
    if (!this.statePath) return;
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const data = JSON.stringify({ version: 1, workers: this.workers, jobs: this.jobs, events: this.events.slice(-500) });
    if (Buffer.byteLength(data) > 1024 * 1024) throw new Error('scheduler_state_too_large');
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o600 }); fs.renameSync(tmp, this.statePath);
  }


  workerStatus(worker) {
    if (worker.state === 'offline') return 'offline';
    if (worker.state === 'sleeping' || worker.state === 'waking') return worker.state;
    if (worker.activeJobId) return 'busy';
    return 'available';
  }

  snapshot() {
    return {
      workers: this.workers.map((w) => ({ ...w, status: this.workerStatus(w), capabilities: [...w.capabilities] })),
      jobs: this.jobs.map((j) => ({ ...j })),
      chatHost: { id: 'chat-host', state: 'awake', includedInIdlePolicy: false },
      idleMinutes: 30,
      demoOnly: true,
      events: this.events.slice(-30),
    };
  }

  addDemoWorker({ name, capacityRamGb, capabilities }) {
    const safeName = String(name ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    const ram = Number(capacityRamGb);
    const allowed = ['python', 'node', 'java', 'android-sdk'];
    const caps = [...new Set((Array.isArray(capabilities) ? capabilities : []).filter((c) => allowed.includes(c)))];
    if (!safeName || !Number.isFinite(ram) || ram < 1 || ram > 16 || !caps.length) return { ok: false, error: 'invalid_demo_worker' };
    if (this.workers.some((w) => w.name === safeName)) return { ok: false, error: 'duplicate_demo_worker' };
    const worker = { id: `demo-${randomUUID().slice(0, 8)}`, name: safeName, state: 'awake', capacityRamGb: ram, usedRamGb: 0, capabilities: caps, activeJobId: null, idleSince: this.now(), lastHealthAt: this.now(), supportsSleep: true, isDemo: true };
    this.workers.push(worker);
    this.events.push({ at: this.now(), type: 'demo_worker_added', workerId: worker.id });
    this.dispatch();
    this._save();
    return { ok: true, worker: { ...worker } };
  }

  editDemoWorker(id, { name, capacityRamGb, capabilities }) {
    const worker = this.workers.find((w) => w.id === id && w.isDemo);
    if (!worker) return { ok: false, error: 'demo_worker_not_found' };
    const safeName = String(name ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    const ram = Number(capacityRamGb);
    const allowed = ['python', 'node', 'java', 'android-sdk'];
    const caps = [...new Set((Array.isArray(capabilities) ? capabilities : []).filter((c) => allowed.includes(c)))];
    if (!safeName || !Number.isFinite(ram) || ram < 1 || ram > 16 || !caps.length) return { ok: false, error: 'invalid_demo_worker' };
    if (this.workers.some((w) => w.id !== id && w.name === safeName)) return { ok: false, error: 'duplicate_demo_worker' };
    if (ram < worker.usedRamGb) return { ok: false, error: 'capacity_below_current_use' };
    worker.name = safeName;
    worker.capacityRamGb = ram;
    worker.capabilities = caps;
    worker.updatedAt = this.now();
    this.events.push({ at: this.now(), type: 'demo_worker_edited', workerId: worker.id });
    this.dispatch();
    this._save();
    return { ok: true, worker: { ...worker, capabilities: [...worker.capabilities] } };
  }

  removeDemoWorker(id) {
    const index = this.workers.findIndex((w) => w.id === id && w.isDemo);
    if (index < 0) return { ok: false, error: 'demo_worker_not_found' };
    const worker = this.workers[index];
    if (worker.activeJobId) {
      worker.drainRequested = true;
      this.events.push({ at: this.now(), type: 'demo_worker_drain_requested', workerId: id, jobId: worker.activeJobId });
      this._save();
      return { ok: true, deferred: true, worker: { ...worker, capabilities: [...worker.capabilities] } };
    }
    this.workers.splice(index, 1);
    this.events.push({ at: this.now(), type: 'demo_worker_removed_from_registry', workerId: id, hostingInstanceDeleted: false });
    this.dispatch();
    this._save();
    return { ok: true, deferred: false };
  }

  queueFixedFixture({ memberId = 'synthetic-member-a', id = null } = {}) {
    const fixedId = id ? String(id) : `fixture-sched-${randomUUID().slice(0,8)}`;
    const prior = this.jobs.find((j) => j.id === fixedId && j.kind === 'site_smoke_v1');
    if (prior) return { ok: true, duplicate: true, job: { ...prior } };
    const job = { id: fixedId, memberId, kind: 'site_smoke_v1', label: 'اختبار صفحة ثابتة آمن', requiredCapabilities: ['node'], minimumRamGb: 1, state: 'queued', workerId: null, workspaceId: `synthetic-fixture-workspace-${randomUUID().slice(0,8)}`, memberWorkspaceId: `synthetic-member-files-${memberId}`, createdAt: this.now(), checkpoint: null };
    this.jobs.push(job); this.events.push({ at:this.now(), type:'fixed_fixture_queued', jobId:job.id }); this._save();
    return { ok:true, job:{...job} };
  }

  reserveFixedFixture(jobId) {
    const job=this.jobs.find(j=>j.id===jobId && j.kind==='site_smoke_v1');
    if (job?.state === 'running') { const worker=this.workers.find(w=>w.id===job.workerId && w.activeJobId===job.id); if(worker) return {ok:true,duplicate:true,worker:{...worker},job:{...job}}; return {ok:false,error:'fixture_assignment_stale'}; }
    if(!job || job.state!=='queued') return {ok:false,error:'fixture_not_queued'};
    const spec={needs:['node'],minRamGb:1};
    const candidates=this.workers.filter(w=>w.isDemo && !w.drainRequested && w.supportsSleep && w.state!=='offline' && spec.needs.every(c=>w.capabilities.includes(c)) && w.usedRamGb+spec.minRamGb<=w.capacityRamGb && !w.activeJobId);
    const chosen=candidates.filter(w=>w.state==='awake').sort((a,b)=>a.usedRamGb-b.usedRamGb)[0] ?? candidates.find(w=>w.state==='sleeping');
    if(!chosen) return {ok:false,error:'no_demo_worker_available'};
    if(chosen.state==='sleeping'){chosen.state='waking'; this.events.push({at:this.now(),type:'wake_requested',workerId:chosen.id}); chosen.state='awake';}
    chosen.activeJobId=job.id; chosen.usedRamGb+=spec.minRamGb; chosen.idleSince=null;
    job.state='running'; job.workerId=chosen.id; job.startedAt=this.now(); job.checkpoint='fixed_fixture_running';
    this.events.push({at:this.now(),type:'fixed_fixture_assigned',jobId:job.id,workerId:chosen.id}); this._save();
    return {ok:true,worker:{...chosen},job:{...job}};
  }

  finishFixedFixture(jobId, resultId, artifactBytes = 0) {
    const job=this.jobs.find(j=>j.id===jobId && j.kind==='site_smoke_v1');
    if(job?.state==='completed' && job.resultId===resultId) return {ok:true,duplicate:true,job:{...job}};
    if(!job || job.state!=='running') return {ok:false,error:'fixture_not_running'};
    const worker=this.workers.find(w=>w.id===job.workerId); if(worker){worker.activeJobId=null; worker.usedRamGb=Math.max(0,worker.usedRamGb-1); worker.idleSince=this.now(); if(worker.drainRequested)this.workers=this.workers.filter(w=>w.id!==worker.id);}
    job.state='completed'; job.resultId=resultId; job.artifactBytes=artifactBytes; job.completedAt=this.now(); job.workspaceId=null; job.checkpoint='fixture_result_saved';
    this.events.push({at:this.now(),type:'fixed_fixture_completed',jobId,workerId:job.workerId}); this._save(); return {ok:true,job:{...job}};
  }

  reconcileFixedFixture(jobId) {
    const job = this.jobs.find((j) => j.id === jobId && j.kind === 'site_smoke_v1');
    if (!job) return { state: 'missing' };
    if (job.state === 'completed') return { state: 'completed', job: { ...job } };
    if (job.state === 'running') {
      const worker = this.workers.find((w) => w.id === job.workerId);
      if (worker && worker.activeJobId === job.id) { worker.activeJobId = null; worker.usedRamGb = Math.max(0, worker.usedRamGb - 1); worker.idleSince = this.now(); }
      job.state = 'queued'; job.workerId = null; job.startedAt = null; job.reconciledAt = this.now(); job.checkpoint = 'requeued-after-coordinator-restart';
      this.events.push({ at: this.now(), type: 'fixed_fixture_reconciled', jobId }); this._save();
    }
    return { state: job.state, job: { ...job } };
  }

  queueDemoJob({ kind, memberId = 'synthetic-member-a' } = {}) {
    const spec = JOB_KINDS[kind];
    if (!spec) return { ok: false, error: 'unsupported_demo_job' };
    const job = {
      id: `demo-job-${randomUUID().slice(0, 8)}`,
      memberId: String(memberId).startsWith('synthetic-') ? memberId : 'synthetic-member-a',
      kind,
      label: spec.label,
      requiredCapabilities: [...spec.needs],
      minimumRamGb: spec.minRamGb,
      state: 'queued',
      workerId: null,
      workspaceId: `synthetic-workspace-${randomUUID().slice(0, 8)}`,
      memberWorkspaceId: `synthetic-member-files-${String(memberId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 24) || 'a'}`,
      createdAt: this.now(),
      checkpoint: null,
    };
    this.jobs.push(job);
    this.events.push({ at: this.now(), type: 'queued', jobId: job.id });
    this.dispatch();
    this._save();
    return { ok: true, job: { ...job } };
  }

  dispatch() {
    for (const job of this.jobs.filter((j) => j.state === 'queued')) {
      const spec = JOB_KINDS[job.kind];
      if (!spec) continue;
      const eligible = this.workers.filter((w) =>
        w.isDemo && w.supportsSleep && !w.drainRequested && w.state !== 'offline' &&
        spec.needs.every((cap) => w.capabilities.includes(cap)) &&
        w.capacityRamGb >= spec.minRamGb &&
        w.usedRamGb + spec.minRamGb <= w.capacityRamGb &&
        !w.activeJobId
      );
      const awake = eligible.filter((w) => w.state === 'awake').sort((a, b) => a.usedRamGb - b.usedRamGb)[0];
      const chosen = awake ?? eligible.find((w) => w.state === 'sleeping');
      if (!chosen) continue;
      if (chosen.state === 'sleeping') {
        chosen.state = 'waking';
        this.events.push({ at: this.now(), type: 'wake_requested', workerId: chosen.id });
        // Simulation only: indicate the result of a supported host wake.
        chosen.state = 'awake';
        this.events.push({ at: this.now(), type: 'woke', workerId: chosen.id });
      }
      chosen.activeJobId = job.id;
      chosen.idleSince = null;
      chosen.usedRamGb += spec.minRamGb;
      job.workerId = chosen.id;
      job.state = 'running';
      job.startedAt = this.now();
      job.checkpoint = 'started';
      this.events.push({ at: this.now(), type: 'assigned', workerId: chosen.id, jobId: job.id });
    }
    this._save();
    return this.snapshot();
  }

  finishDemoJob(jobId) {
    const job = this.jobs.find((j) => j.id === jobId && j.state === 'running');
    if (!job) return { ok: false, error: 'demo_job_not_running' };
    const worker = this.workers.find((w) => w.id === job.workerId);
    if (worker) {
      worker.activeJobId = null;
      worker.usedRamGb = Math.max(0, worker.usedRamGb - JOB_KINDS[job.kind].minRamGb);
      worker.idleSince = this.now();
      if (worker.drainRequested) {
        this.workers = this.workers.filter((w) => w.id !== worker.id);
        this.events.push({ at: this.now(), type: 'demo_worker_removed_from_registry', workerId: worker.id, hostingInstanceDeleted: false });
      }
    }
    job.state = 'completed';
    job.completedAt = this.now();
    job.checkpoint = 'result-saved-to-synthetic-member-workspace';
    job.workspaceId = null; // release temporary workspace; durable member workspace remains separate
    this.events.push({ at: this.now(), type: 'completed', jobId });
    this.dispatch();
    this._save();
    return { ok: true, job: { ...job } };
  }

  sweepIdle() {
    const cutoff = this.now() - 30 * 60_000;
    for (const worker of this.workers) {
      if (!worker.isDemo || !worker.supportsSleep || worker.state !== 'awake') continue;
      if (worker.activeJobId) continue; // never interrupt in-flight work
      if (worker.idleSince != null && worker.idleSince <= cutoff) {
        worker.state = 'sleeping';
        worker.usedRamGb = 0;
        worker.lastHealthAt = this.now();
        this.events.push({ at: this.now(), type: 'slept_after_idle', workerId: worker.id });
      }
    }
    this._save();
    return this.snapshot();
  }
}

export const executionJobKinds = Object.keys(JOB_KINDS);
export const executionJobSpec = (kind) => JOB_KINDS[kind] ?? null;
