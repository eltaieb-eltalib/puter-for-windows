import fs from 'node:fs';

const env = fs.readFileSync('F:\\puter agent for windows\\.env', 'utf8');
const key = env.match(/^AGENTROUTER_API_KEY\s*=\s*(.+)$/m)[1].trim().replace(/^['"]|['"]$/g, '');

const H = {
  Authorization: 'Bearer ' + key,
  'Content-Type': 'application/json',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

// 1) try the models endpoint with a browser UA
for (const url of ['https://agentrouter.org/v1/models']) {
  try {
    const r = await fetch(url, { headers: H });
    const t = await r.text();
    console.log('MODELS', r.status, t.slice(0, 1500));
  } catch (e) {
    console.log('MODELS ERR', e.message);
  }
}

// 2) probe chat completions per model with browser UA
const candidates = [
  'gpt-5.6-sol',
  'gpt-6-astra',
  'gpt-6.1-sol',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-free',
  'deepseek-chat',
  'deepseek-reasoner',
];

for (const model of candidates) {
  try {
    const r = await fetch('https://agentrouter.org/v1/chat/completions', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
    });
    const t = await r.text();
    let v = '';
    try {
      const j = JSON.parse(t);
      v = j.error ? 'ERR: ' + String(j.error.message || JSON.stringify(j.error)).slice(0, 130) : 'OK choices=' + (j.choices?.length ?? 0);
    } catch {
      v = 'raw: ' + t.slice(0, 130);
    }
    console.log(String(r.status).padEnd(4), model.padEnd(26), v);
  } catch (e) {
    console.log('FAIL', model.padEnd(26), e.message);
  }
}
