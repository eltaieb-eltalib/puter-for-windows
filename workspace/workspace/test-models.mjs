import fs from 'node:fs';

const env = fs.readFileSync('F:\\puter agent for windows\\.env', 'utf8');
const key = env.match(/^AGENTROUTER_API_KEY\s*=\s*(.+)$/m)[1].trim().replace(/^['"]|['"]$/g, '');

const candidates = [
  'gpt-5.6-sol',
  'gpt-6-astra',
  'gpt-6.1-sol',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-free',
  'deepseek-chat',
  'deepseek-v3.2',
];

for (const model of candidates) {
  try {
    const r = await fetch('https://agentrouter.org/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
      }),
    });
    const t = await r.text();
    let verdict = '';
    try {
      const j = JSON.parse(t);
      if (j.error) verdict = 'ERR: ' + (j.error.message || JSON.stringify(j.error)).slice(0, 120);
      else verdict = 'OK  choices=' + (j.choices ? j.choices.length : 0);
    } catch {
      verdict = 'raw: ' + t.slice(0, 120);
    }
    console.log(`${r.status}  ${model.padEnd(28)} ${verdict}`);
  } catch (e) {
    console.log(`FAIL ${model.padEnd(28)} ${e.message}`);
  }
}
