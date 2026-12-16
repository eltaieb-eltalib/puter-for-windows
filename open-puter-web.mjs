#!/usr/bin/env node
// Opens the puter web chat UI.
// - If nothing listens on 127.0.0.1:8787: runs `npm start -- --web` in F:\puter agent for windows,
//   reads the printed URL (with its access token), caches it and opens it in the browser.
// - If it is already running: opens the cached URL instead of starting a second copy.
// Flags: --test  (start, capture the URL, then kill everything and exit; no browser)
// Hot reload: press r in this window to restart the server and reopen the fresh URL
// (like Flutter's hot reload). Press q to quit.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROJECT = 'F:\\puter agent for windows';
const HOST = '127.0.0.1';
const PORT = 8787;
const CACHE = join(homedir(), '.puter-web-url.txt');
const TEST = process.argv.includes('--test');

function openBrowser(url) {
  spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function portBusy() {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port: PORT });
    const done = (v) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    setTimeout(() => done(false), 1500);
  });
}

function cachedUrl() {
  try { return readFileSync(CACHE, 'utf8').trim(); } catch { return ''; }
}

function killTree(pid) {
  spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
}

async function main() {
  if (await portBusy()) {
    // Already running: reuse the cached link if it has a token, else just open the root.
    // An already-authorized browser (cookie) opens the UI directly.
    const url = cachedUrl() || `http://${HOST}:${PORT}/`;
    console.log('puter web is already running: ' + url);
    if (!cachedUrl()) console.log('(if the page asks for a token: close the old instance, run this file again, and it will get a fresh link)');
    if (!TEST) openBrowser(url);
    return;
  }

  let child = null;
  let opened = false;

  const startServer = () => {
    opened = false;
    child = spawn('cmd', ['/c', 'npm start -- --web'], {
      cwd: PROJECT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('exit', (code) => {
      if (TEST && opened) return; // killTree already ended it
      if (reloading) return; // the exit of the old instance during a reload
      console.log('\nputer web stopped (exit ' + code + ').');
      process.exit(code ?? 0);
    });
  };

  let reloading = false;
  const reload = () => {
    if (reloading || !child) return;
    reloading = true;
    console.log('\n[r] reloading puter web...');
    const old = child;
    let restarted = false;
    const restart = () => {
      if (restarted) return;
      restarted = true;
      reloading = false;
      startServer();
    };
    old.once('exit', restart);
    killTree(old.pid);
    // Safety net: taskkill may end the process without an 'exit' event.
    setTimeout(restart, 3000);
  };

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (key) => {
      if (key === 'r' || key === 'R') reload();
      else if (key === 'q' || key === 'Q' || key === '\u0003') { killTree(child?.pid); process.exit(0); }
    });
    console.log('(press r to hot-reload, q to quit)');
  }
  const scan = (buf) => {
    const text = buf.toString();
    process.stdout.write(text);
    if (opened) return;
    const m = text.match(/http:\/\/[^\s]+[?&]token=[A-Za-z0-9]+/);
    if (!m) return;
    opened = true;
    const url = m[0];
    try { writeFileSync(CACHE, url + '\n'); } catch { /* cache is best-effort */ }
    console.log('\nOpening in browser: ' + url);
    if (TEST) {
      killTree(child.pid);
      setTimeout(() => process.exit(0), 1500);
      return;
    }
    openBrowser(url);
  };

  startServer();

  setTimeout(() => {
    if (!opened) console.log('\nNo URL appeared after 90s. Is puter signed in? Check the output above.');
  }, 90000);
}

main();
