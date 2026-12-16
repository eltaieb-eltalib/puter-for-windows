// Separate benign fixture worker process. No shell, eval, user script or path input.
const ACCEPTED_FIXTURE = 'site_smoke_v1';

process.on('message', (message) => {
  if (!message || message.type !== 'build_fixture' || message.fixtureId !== ACCEPTED_FIXTURE || typeof message.jobId !== 'string' || typeof message.resultId !== 'string') {
    process.send?.({ type: 'worker_error', jobId: String(message?.jobId ?? ''), reason: 'fixture_not_allowed' });
    return;
  }
  const title = String(message.input?.title ?? 'Demo').replace(/[<>]/g, '').slice(0, 80);
  const note = String(message.input?.message ?? 'synthetic').replace(/[<>]/g, '').slice(0, 120);
  const content = `<!doctype html><meta charset="utf-8"><title>${title}</title><main><h1>${title}</h1><p>${note}</p><p>Local fixture build passed.</p></main>`;
  process.send?.({ type: 'fixture_result', ok: true, fixtureId: ACCEPTED_FIXTURE, jobId: message.jobId, resultId: message.resultId, artifact: { name: 'index.html', content } }, () => process.disconnect());
});
