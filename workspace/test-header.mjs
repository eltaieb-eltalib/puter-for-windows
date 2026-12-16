import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const server = createServer((req, res) => {
  console.log('RECEIVED Authorization:', JSON.stringify(req.headers.authorization ?? null));
  res.writeHead(401, { 'content-type': 'text/plain' }).end('nope');
  server.close();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const token = 'TESTTOKEN123';
const args = ['-y', 'mcp-remote', `http://127.0.0.1:${port}/mcp`, '--header', `Authorization: Bearer ${token}`];

// mode a: shell:true (what puter does on Windows for npx)
const child = spawn('npx', args, { shell: true, windowsHide: true, env: process.env });
child.on('exit', (code) => { console.log('child exit', code); process.exit(0); });
setTimeout(() => { console.log('timeout'); child.kill(); process.exit(1); }, 25000);
