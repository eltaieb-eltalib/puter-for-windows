import fs from 'node:fs';

const envPath = 'F:\\puter agent for windows\\.env';
let key = null;
try {
  const env = fs.readFileSync(envPath, 'utf8');
  const m = env.match(/^AGENTROUTER_API_KEY\s*=\s*(.+)$/m);
  if (m) key = m[1].trim().replace(/^['"]|['"]$/g, '');
} catch (e) {
  console.log('cannot read .env:', e.message);
}

if (!key) {
  console.log('NO AGENTROUTER_API_KEY in .env');
  process.exit(0);
}
console.log('key found, length', key.length);

const urls = [
  'https://agentrouter.org/v1/models',
  'https://agentrouter.org/api/v1/models',
];

for (const url of urls) {
  try {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + key } });
    console.log('---', url, 'status', r.status);
    const t = await r.text();
    try {
      const j = JSON.parse(t);
      const arr = j.data || j.models || j;
      const ids = (Array.isArray(arr) ? arr : []).map((x) => x.id || x.name || x.model);
      console.log('count', ids.length);
      console.log(ids.join('\n'));
    } catch {
      console.log('raw:', t.slice(0, 800));
    }
  } catch (e) {
    console.log('ERR', url, e.message);
  }
}
