import os from 'node:os';
import { spawn } from 'node:child_process';
import { ToolError } from '../utils/errors.js';

// Tool discovery: what tools do I have, what is installed on this computer, what is missing and how could the user get it.
// Nothing is ever installed from here: missing pieces are only PROPOSED (name, why, official source) for the user to approve.

const GROUPS = [
  ['files', /^(read_file|list_files|search_files|create_file|edit_file|multi_edit|delete_file|move_file|create_directory|glob)$/],
  ['terminal', /^(run_command|run_node|run_python)$/],
  ['web', /^(web_search|web_fetch)$/],
  ['documents', /^(docx_|logo_)/],
  ['workflow', /^(workflow_|task_checkpoint|task_resume)/],
  ['screen', /^(screen_|window_manage|clipboard)/],
  ['browser', /^browser_/],
  ['mcp', /^mcp__/],
  ['project', /^(project_overview|find_symbol|file_relations|changed_files|read_zip)$/],
];

function run(cmd, args, timeout = 6000) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try { p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch { return resolve({ code: -1, out: '' }); }
    const t = setTimeout(() => p.kill(), timeout);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', () => { clearTimeout(t); resolve({ code: -1, out }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}
const win = process.platform === 'win32';
const found = async (cmd) => (await run(win ? 'where' : 'which', [cmd], 4000)).code === 0;
async function version(cmd, args = ['--version']) { const r = await run(cmd, args); return r.code === 0 ? r.out.split(/\r?\n/).find(Boolean)?.slice(0, 80) : null; }

/** What is on this computer. Pure reads. Exported so tests can inject a probe. */
export async function probeEnvironment() {
  const e = { os: `${process.platform} ${os.release()} ${os.arch()}`, node: process.version, tools: {}, notes: [] };
  const check = async (key, cmd, args) => { const ok = await found(cmd); e.tools[key] = ok ? { found: true, version: args ? await version(cmd, args) : undefined } : { found: false }; };
  await Promise.all([
    check('soffice', 'soffice', ['--version']), check('python', win ? 'python' : 'python3', ['--version']), check('tesseract', 'tesseract', ['--version']),
    check('pandoc', 'pandoc', ['--version']), check('pdftotext', 'pdftotext', ['-v']), check(win ? 'powershell' : 'pwsh', win ? 'powershell' : 'pwsh'),
    check('xdotool', 'xdotool'), check('chrome', win ? 'chrome' : 'google-chrome'), check('edge', win ? 'msedge' : 'microsoft-edge'),
  ]);
  if (e.tools.tesseract.found) {
    const langs = (await run('tesseract', ['--list-langs'])).out.split(/\r?\n/).slice(1).map((s) => s.trim()).filter(Boolean);
    e.tools.tesseract.languages = langs;
    e.tools.tesseract.arabic = langs.includes('ara');
  }
  if (e.tools.python.found) {
    const py = win ? 'python' : 'python3';
    e.tools.python.uno = (await run(py, ['-c', 'import uno'])).code === 0;
    e.tools.python.docx = (await run(py, ['-c', 'import docx'])).code === 0;
  }
  try { await import('playwright-core'); e.tools.playwrightCore = { found: true }; } catch { e.tools.playwrightCore = { found: false }; }
  if (win) {
    const word = await run('reg', ['query', 'HKCR\\Word.Application\\CurVer']);
    e.tools.wordCom = { found: word.code === 0, detail: word.code === 0 ? word.out.split(/\r?\n/).find((l) => /REG_SZ/.test(l))?.trim() : undefined };
    const major = parseInt(os.release().split('.')[0], 10);
    if (major && major < 10) e.notes.push(`Windows NT ${os.release()} (older than Windows 10): Windows OCR, modern PowerShell and Windows-MCP are not available; use tesseract, UI Automation scripts that exist on this version, and document libraries.`);
  }
  return e;
}

/** Recommendations: only what the user's task could use and that is missing. Never executed here. */
export function recommend(e, goal = '') {
  const g = String(goal).toLowerCase();
  const wantsDocs = !goal || /docx?|word|pdf|ورد|وورد|مستند|فهرس|غلاف|شعار/.test(g);
  const wantsOcr = !goal || /ocr|screen|image|شاشة|صورة|شعار|logo/.test(g);
  const wantsBrowser = !goal || /web|browser|site|internet|ابحث|موقع|متصفح|شعار|logo/.test(g);
  const out = [];
  const t = e.tools;
  if (wantsDocs && !t.soffice?.found && !t.wordCom?.found) out.push({ need: 'LibreOffice (PDF export and TOC page numbers) or Microsoft Word', why: 'docx_export needs one of them', source: 'https://www.libreoffice.org/download/', install: win ? 'Download the installer from libreoffice.org (about 350 MB).' : 'Use the system package manager: e.g. apt install libreoffice-writer', approval: 'required: installs software' });
  if (wantsDocs && t.soffice?.found && t.python && !t.python.uno && !win) out.push({ need: 'Python "uno" module for LibreOffice', why: 'update_toc needs it to fill TOC page numbers', source: 'distribution package python3-uno', install: 'apt install python3-uno', approval: 'required: installs software' });
  if (wantsOcr && !t.tesseract?.found) out.push({ need: 'Tesseract OCR with Arabic data (ara)', why: 'read text on screen and check logos', source: 'https://github.com/tesseract-ocr/tesseract', install: win ? 'Windows installer from UB Mannheim build listed on the tesseract wiki; tick Arabic.' : 'apt install tesseract-ocr tesseract-ocr-ara', approval: 'required: installs software' });
  else if (wantsOcr && t.tesseract?.found && !t.tesseract.arabic) out.push({ need: 'Tesseract Arabic language data (ara)', why: 'Arabic text on screen/in logos is unreadable without it', source: 'https://github.com/tesseract-ocr/tessdata', install: win ? 'Re-run the installer and add Arabic' : 'apt install tesseract-ocr-ara', approval: 'required: installs software' });
  if (wantsBrowser && !t.playwrightCore.found) out.push({ need: 'playwright-core (npm) for browser_* tools', why: 'browser tools drive the installed Chrome/Edge with text snapshots', source: 'https://www.npmjs.com/package/playwright-core', install: 'npm install playwright-core in the puter-agent folder (pin the version)', approval: 'required: installs software' });
  if (wantsBrowser && !t.chrome?.found && !t.edge?.found) out.push({ need: 'Google Chrome or Microsoft Edge', why: 'browser tools use an installed browser', source: 'official vendor site', install: 'install from the vendor\'s website', approval: 'required: installs software' });
  return out;
}

const probeTool = {
  name: 'env_probe',
  description: 'Look at this computer: OS, and which helpers are installed (LibreOffice, Word COM, Python/uno, Tesseract and its Arabic data, Chrome/Edge, playwright-core, PowerShell...). Read-only, nothing is installed. Returns what is missing for your goal as PROPOSALS (name, why, official source): present them to the user and wait for approval; never install silently.',
  readOnly: true,
  parameters: { type: 'object', properties: { goal: { type: 'string', description: 'What you are trying to do, to filter proposals.' } } },
  async execute({ goal = '' } = {}, ctx) {
    const probe = ctx?.probe ?? probeEnvironment;
    const e = await probe();
    const rec = recommend(e, goal);
    return { os: e.os, node: e.node, tools: e.tools, notes: e.notes, missing: rec, summary: rec.length ? `${rec.length} missing piece(s) to propose to the user` : 'nothing missing for this goal' };
  },
};

const listTool = {
  name: 'tools_list',
  description: 'List the tools you have right now, grouped (files, terminal, web, documents, screen, browser, mcp, project...), with one-line descriptions. Call it at the start of a computer task instead of assuming what exists. Optional query filters by name/description.',
  readOnly: true,
  parameters: { type: 'object', properties: { query: { type: 'string' }, group: { type: 'string' } } },
  async execute({ query = '', group = '' } = {}, ctx) {
    const reg = ctx?.registry;
    if (!reg) throw new ToolError('The tool registry is not available here.');
    const q = query.toLowerCase();
    const groups = {};
    for (const t of reg.list()) {
      const gname = GROUPS.find(([, re]) => re.test(t.name))?.[0] ?? 'other';
      if (group && gname !== group) continue;
      if (q && !`${t.name} ${t.description}`.toLowerCase().includes(q)) continue;
      (groups[gname] ??= []).push(`${t.name}: ${String(t.description).split(/(?<=[.!?])\s/)[0].slice(0, 130)}`);
    }
    const total = Object.values(groups).reduce((n, a) => n + a.length, 0);
    const missingGroups = ['screen', 'browser'].filter((k) => !reg.list().some((t) => GROUPS.find(([n]) => n === k)[1].test(t.name)));
    return { groups, total, notEnabled: missingGroups.length ? `Not enabled in this session: ${missingGroups.join(', ')} (opt-in: settings.computer.enabled / settings.browser.enabled, or PUTER_COMPUTER_USE=1 / PUTER_BROWSER=1). Ask the user to enable them if needed.` : undefined, summary: `${total} tool(s)` };
  },
};

export const discoveryTools = [listTool, probeTool];
