import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const server = createServer((req, res) => {
  console.log('RECEIVED Authorization:', JSON.stringify(req.headers.authorization ?? null));
  res.writeHead(401, { 'content-type': 'text/plain' }).end('nope');
  server.close();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// Replace the target URL with the local test server for this check.
const child = spawn('node', ['mcp-github-copilot.mjs'], {
  shell: false,
  windowsHide: true,
  env: { ...process.env, GH_MCP_TOKEN: 'TESTTOKEN123', MCP_TEST_URL: `http://127.0.0.1:${port}/mcp` }
});
let err = '';
child.stderr.on('data', (d) => (err += d));
child.on('exit', (code) => { console.log('bridge exit', code); if (err) console.log('bridge stderr:\n' + err); process.exit(0); });
setTimeout(() => { console.log('timeout'); child.kill(); process.exit(1); }, 30000);
