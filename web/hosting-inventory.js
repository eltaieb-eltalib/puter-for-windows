// Read-only, fixed-origin inventory for the owner's existing hosting account.
// Never accepts a URL from a request, and never returns SSH keys/commands,
// hostnames, exposed ports, credits, or arbitrary provider fields.

const API_ORIGIN = 'https://thevibehosting.com';
const SERVER_ID = /^srv_[a-z0-9]{6,40}$/;
const SUBDOMAIN = /^[a-z0-9-]{3,63}\.thevibehosting\.com$/;

function safeServer(row) {
  if (!row || typeof row !== 'object' || !SERVER_ID.test(String(row.id ?? ''))) return null;
  const rawState = String(row.state ?? '').toLowerCase();
  const allowed = new Set(['running', 'sleeping', 'starting', 'stopped', 'suspended', 'creating']);
  const disk = Number(row.usage?.disk_mb_used);
  return {
    id: String(row.id),
    subdomain: SUBDOMAIN.test(String(row.subdomain ?? '')) ? String(row.subdomain) : '',
    state: allowed.has(rawState) ? rawState : 'unknown',
    suspended: row.suspended === true || rawState === 'suspended',
    diskMbUsed: Number.isFinite(disk) && disk >= 0 ? Math.min(Math.round(disk), 10_000_000) : null,
  };
}

export async function listHostingServers({ apiKey, fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const key = String(apiKey ?? '').trim();
  if (!key) return { ok: false, state: 'unconfigured', servers: [] };
  let response;
  try {
    response = await fetchImpl(`${API_ORIGIN}/servers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { return { ok: false, state: 'unavailable', servers: [] }; }
  if (response.redirected) return { ok: false, state: 'unavailable', servers: [] };
  if (response.status === 401) return { ok: false, state: 'unauthorized', servers: [] };
  if (response.status === 402 || !response.ok) return { ok: false, state: 'unavailable', servers: [] };
  let body;
  try {
    const text = await response.text();
    if (text.length > 1_000_000) return { ok: false, state: 'unavailable', servers: [] };
    body = JSON.parse(text);
  } catch { return { ok: false, state: 'unavailable', servers: [] }; }
  if (!Array.isArray(body)) return { ok: false, state: 'unavailable', servers: [] };
  return { ok: true, state: 'ready', servers: body.map(safeServer).filter(Boolean).slice(0, 100) };
}
