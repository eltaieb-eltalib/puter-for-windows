import fs from 'node:fs/promises';
import path from 'node:path';
import { norm } from '../tools/logo.js';

// Workflow memory (record/replay) and task checkpoints (resume), stored as plain JSON under <workspace>/.puter-agent/.
// A workflow is a list of tool calls with {{parameters}}. It never stores typed text from GUI steps, secrets, or approvals.

const DIR = '.puter-agent';
export const SECRET_KEY = /pass(word|wd)?|token|secret|api[-_ ]?key|cookie|credential|authorization|otp|pin\b|cvv|card/i;
export const GUI_TOOLS = new Set(['screen_act', 'screen_invoke', 'browser_act', 'window_manage', 'clipboard']);
const OBSERVE = new Set(['screen_observe', 'screen_find', 'screen_zoom', 'screen_capture', 'browser_snapshot', 'browser_extract', 'browser_tabs', 'tools_list', 'env_probe', 'docx_inspect', 'logo_search', 'todo_write', 'todo_read', 'ask_user', 'workflow_list', 'workflow_save', 'workflow_run', 'task_checkpoint', 'task_resume', 'read_file', 'list_files', 'search_files', 'glob', 'web_search', 'web_fetch', 'project_overview', 'find_symbol', 'file_relations', 'changed_files', 'read_zip', 'memory_read']);
const TYPED = new Set(['text', 'value', 'keys', 'key']);

export const slug = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'workflow';
const dirOf = (ws, sub) => path.join(ws, DIR, sub);

function deepMap(v, f) {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => deepMap(x, f));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepMap(x, f)]));
  return v;
}
const hasSecretKey = (v) => (v && typeof v === 'object' ? Object.entries(v).some(([k, x]) => SECRET_KEY.test(k) || hasSecretKey(x)) : false);

/** Turn a task log into steps: only successful, state-changing calls; examples replaced by {{params}}; GUI typed text never kept. */
export function stepsFromLog(log, { params = {}, isReadOnly = () => false } = {}) {
  const steps = [];
  const warnings = [];
  const auto = {};
  for (const e of log) {
    if (!e.ok || OBSERVE.has(e.name) || isReadOnly(e.name)) continue;
    if (hasSecretKey(e.args)) throw new Error(`Step ${e.name} has an argument that looks like a secret (password/token/key). Workflows never store secrets: do this step by hand or pass it as a parameter at run time.`);
    let args = e.args ?? {};
    const gui = GUI_TOOLS.has(e.name);
    if (gui) {
      args = Object.fromEntries(Object.entries(args).map(([k, v]) => {
        if (!TYPED.has(k) || typeof v !== 'string' || !v) return [k, v];
        const name = `typed_${Object.keys(auto).length + 1}`;
        auto[name] = true;
        return [k, `{{${name}}}`];
      }));
    }
    for (const [name, example] of Object.entries(params)) if (example) args = deepMap(args, (s) => s.split(String(example)).join(`{{${name}}}`));
    steps.push({ tool: e.name, args, fragile: gui });
    if (gui) warnings.push(`step ${steps.length} (${e.name}) uses screen/browser references that may differ next time: replay needs allow_fragile.`);
  }
  return { steps, warnings, typedParams: Object.keys(auto) };
}

export const paramsIn = (steps) => [...new Set(JSON.stringify(steps).match(/\{\{([A-Za-z0-9_]+)\}\}/g)?.map((m) => m.slice(2, -2)) ?? [])];
export const fill = (args, values) => deepMap(args, (s) => s.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (m, n) => (values[n] === undefined ? m : String(values[n]))));

export async function saveWorkflow(ws, wf) {
  const dir = dirOf(ws, 'workflows');
  await fs.mkdir(dir, { recursive: true });
  const id = slug(wf.name);
  const rec = { id, name: wf.name, description: wf.description ?? '', params: paramsIn(wf.steps), steps: wf.steps, savedAt: new Date().toISOString(), version: 1 };
  await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify(rec, null, 2));
  return rec;
}
export async function loadWorkflow(ws, name) {
  const id = slug(name);
  try { return JSON.parse(await fs.readFile(path.join(dirOf(ws, 'workflows'), `${id}.json`), 'utf8')); } catch { return null; }
}
/** Delete a saved workflow by name/id. Returns true when a file was removed. */
export async function deleteWorkflow(ws, name) {
  try { await fs.unlink(path.join(dirOf(ws, 'workflows'), `${slug(name)}.json`)); return true; } catch { return false; }
}
export async function listWorkflows(ws, query = '') {
  let files = [];
  try { files = (await fs.readdir(dirOf(ws, 'workflows'))).filter((f) => f.endsWith('.json')); } catch { return []; }
  const all = [];
  for (const f of files) { try { all.push(JSON.parse(await fs.readFile(path.join(dirOf(ws, 'workflows'), f), 'utf8'))); } catch { /* skip broken */ } }
  const q = norm(query).split(' ').filter((t) => t.length > 1);
  if (!q.length) return all;
  return all.map((w) => ({ w, score: q.filter((t) => norm(`${w.name} ${w.description}`).includes(t)).length })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).map((x) => x.w);
}

// ---- task checkpoint (resume) ----
const cpFile = (ws) => path.join(dirOf(ws, 'tasks'), 'current.json');
export async function writeCheckpoint(ws, data) {
  await fs.mkdir(dirOf(ws, 'tasks'), { recursive: true });
  const prev = await readCheckpoint(ws);
  const rec = { goal: data.goal ?? prev?.goal ?? '', done: data.done ?? prev?.done ?? [], next: data.next ?? '', artifacts: data.artifacts ?? prev?.artifacts ?? [], notes: data.notes ?? '', status: data.status ?? 'in_progress', updatedAt: new Date().toISOString() };
  if (hasSecretKey(rec) || /\b(password|passwd|api[_-]?key)\s*[:=]/i.test(JSON.stringify(rec))) throw new Error('A checkpoint must not contain secrets.');
  await fs.writeFile(cpFile(ws), JSON.stringify(rec, null, 2));
  return rec;
}
export async function readCheckpoint(ws) {
  try { return JSON.parse(await fs.readFile(cpFile(ws), 'utf8')); } catch { return null; }
}
