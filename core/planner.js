// Local request analysis: decides HOW MUCH structure a request needs, in plain JavaScript,
// without spending a model call. The result shapes a tiny "task frame" sent with the request:
//   simple   -> act directly, no plan (saves tokens and steps on trivial work)
//   moderate -> brief plan only if needed
//   complex  -> todo_write plan first, verify, then summarise
// It also gives the loop a soft step budget: when the budget is used up the model receives one
// short "checkpoint" note (re-check the plan / converge) instead of an extra reasoning call.

import { normalizeArabic, routeRequest } from './router.js';

// Tool groups, by family. Single source of truth: core/agent.js imports this (it also
// drives which tools are OFFERED to the model), and selectTools below reuses the same
// groups so a suggestion can never name a tool the registry does not know.
export const TOOL_GROUPS = {
  files: ['read_file', 'list_files', 'search_files', 'create_file', 'edit_file', 'delete_file', 'move_file', 'create_directory', 'glob', 'multi_edit', 'read_many'],
  terminal: ['run_command', 'run_node', 'run_python'],
  system: ['open_path', 'list_drives'],
  delegate: ['task'],
  web: ['web_search', 'web_fetch', 'media_search', 'download_song'],
  memory: ['memory_read', 'memory_write', 'memory_forget'],
  verify: ['verify_deliverables'],
  task: ['todo_write', 'ask_user'],
  resume: ['todo_read'],
  image: ['image_describe'],
  media: ['send_media'],
  computer: ['screen_observe', 'screen_find', 'screen_zoom', 'screen_capture', 'screen_act', 'screen_invoke', 'window_manage', 'clipboard'],
  vm: ['vm_manage', 'vm_guest', 'vm_open_spss', 'vm_type_verified'],
  browser: ['browser_open', 'browser_snapshot', 'browser_extract', 'browser_act', 'browser_tabs', 'browser_close'],
  docs: ['docx_make_report', 'docx_inspect', 'docx_create', 'docx_format', 'docx_format_document', 'docx_build_analysis_chapter', 'docx_cover', 'docx_toc', 'docx_export', 'logo_search', 'logo_download'],
  saas: ['saas_scaffold'],
  discovery: ['tools_list', 'env_probe'],
  workflow: ['workflow_save', 'workflow_list', 'workflow_run', 'dag_run', 'dag_resume', 'dag_status', 'task_checkpoint', 'task_resume', 'batch_run', 'batch_status', 'batch_cancel', 'job_start', 'job_status', 'job_result', 'job_list', 'job_cancel'],
  monitor: ['task_log', 'task_runs'],
  project: ['project_overview', 'find_symbol', 'file_relations', 'changed_files', 'read_zip'],
  github: ['github_repo_info', 'github_issue_create', 'github_issue_comment', 'github_pr_read', 'github_pr_create', 'github_pr_status', 'github_pr_update'],
  plugins: ['plugin_list', 'plugin_install', 'plugin_uninstall', 'plugin_enable'],
};

const AR = '\\u0600-\\u06FF';
const ar = (src) => new RegExp(`(?<![${AR}])(?:${src})(?![${AR}])`);
const en = (src) => new RegExp(`\\b(?:${src})\\b`, 'i');

const CHANGE = [
  en('create|build|make|write|fix|implement|refactor|delete|install|edit|add|update|rename|move|debug|migrate|port|optimi[sz]e|improve|convert|integrate'),
  ar('انشئ|اعمل|اصنع|ابني|برمج|اكتب|اصلح|صلح|عدل|احذف|ثبت|حدث|طور|ضيف|اضف|انقل|غير|حسن|حول'),
];
const RUN = [en('run|execute|test|start|launch|compile'), ar('شغل|نفذ|اختبر|جرب')];
const QUESTION = [en('what|why|how|where|which|explain|does|is there|show me'), ar('ما|ماذا|لماذا|كيف|اين|وين|اشرح|هل|وضح')];
const BROAD = [
  en('entire|whole|all files|every|across|architecture|codebase|project-wide|full|complete|end-to-end|system'),
  ar('كامل|كل|جميع|المشروع|بنية|شامل|النظام'),
];
const STEPS_WORDS = [en('then|after that|and also|finally|step'), ar('ثم|بعد ذلك|بعدها|واخيرا|وايضا|خطوة')];

const any = (patterns, text) => patterns.some((re) => re.test(text));

/** Count list items / numbered lines: a long checklist means a multi-step task. */
function countItems(text) {
  return String(text).split(/\r?\n/).filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+/.test(l)).length;
}

/**
 * Analyse a request. Pure function: same input -> same output.
 * Returns { kind, complexity, goal, signals, needsPlan, softBudget }.
 */
export function analyzeRequest(text, { mode = 'build', maxSteps = 60, budgets: custom = {} } = {}) {
  const raw = String(text ?? '').trim();
  const t = normalizeArabic(raw);
  const signals = [];
  const words = t.split(/\s+/).filter(Boolean).length;
  const items = countItems(raw);
  const files = (raw.match(/[\w./-]+\.[a-z]{1,5}\b/gi) ?? []).length;

  const research = routeRequest(raw).research;
  const change = mode !== 'plan' && any(CHANGE, t);
  const run = mode !== 'plan' && any(RUN, t);
  const question = any(QUESTION, t) || /[?؟]\s*$/.test(raw);

  let kind = 'chat';
  if (change) kind = 'change';
  else if (run) kind = 'run';
  else if (research) kind = 'research';
  else if (question) kind = 'question';

  let score = 0;
  if (words > 40) (score += 1), signals.push('long request');
  if (words > 150) score += 1;
  if (items >= 3) (score += 2), signals.push(`${items} listed items`);
  if (files >= 3) (score += 1), signals.push(`${files} files named`);
  if (any(BROAD, t)) (score += 1), signals.push('broad scope');
  if (any(STEPS_WORDS, t)) (score += 1), signals.push('sequenced steps');
  if (change && run) score += 1;
  if (kind === 'chat' || (kind === 'question' && words < 25)) score = Math.min(score, 0);

  const complexity = score >= 3 ? 'complex' : score >= 1 ? 'moderate' : 'simple';
  const firstSentence = raw.split(/(?<=[.!?؟])\s|\n/)[0] ?? raw;
  const goal = firstSentence.length > 160 ? `${firstSentence.slice(0, 159)}…` : firstSentence;
  const budgets = { simple: 8, moderate: 20, complex: Math.max(30, Math.round(maxSteps * 0.75)), ...custom };
  return {
    kind,
    complexity,
    goal,
    signals,
    needsPlan: complexity === 'complex' && kind !== 'chat',
    softBudget: Math.min(maxSteps, budgets[complexity]),
  };
}

const FRAME = {
  simple: 'simple: act directly with the fewest tool calls; no plan, no todo list.',
  moderate: 'moderate: inspect only what you need, then act; a todo list only if there are 3+ distinct steps.',
  complex: 'complex: first todo_write a short plan (3-7 steps), execute one step at a time, adapt the plan when results change it, verify, then summarise.',
};

/** One short line appended to the user message (NOT the system prompt, which stays cache-stable). */
export function taskFrame(analysis, catalog) {
  if (!analysis || analysis.kind === 'chat') return '';
  const base = `\n\n[task frame: ${analysis.kind}, ${FRAME[analysis.complexity]}]`;
  if (!catalog) return base;
  const { tools } = selectTools(analysis, catalog);
  if (!tools.length) return base;
  const shown = tools.slice(0, 8);
  const more = tools.length > shown.length ? ` +${tools.length - shown.length} more` : '';
  return `${base}\n[suggested tools: ${shown.join(', ')}${more}]`;
}

/**
 * Suggest tools for a request, from the planner analysis and the live tool catalog.
 * Advisory only: nothing is filtered from what the model is offered.
 * `catalog` is a registry (with .list()) or an array of tool objects ({ name, readOnly }).
 * Returns { tools: [names...], groups: [{ group, tools, reason }] } — only tools that
 * actually exist in the catalog, picked by group (TOOL_GROUPS) and readOnly flag.
 */
export function selectTools(analysis, catalog) {
  const empty = { tools: [], groups: [] };
  if (!analysis || analysis.kind === 'chat') return empty;
  const list = Array.isArray(catalog) ? catalog : typeof catalog?.list === 'function' ? catalog.list() : [];
  const byName = new Map(list.filter((t) => t?.name).map((t) => [t.name, t]));
  const pick = (names, { readOnlyOnly = false } = {}) =>
    [...new Set(names)].filter((n) => byName.has(n) && (!readOnlyOnly || byName.get(n).readOnly));
  const groups = [];
  const add = (group, names, reason) => {
    if (names.length) groups.push({ group, tools: names, reason });
  };
  const kind = analysis.kind;
  if (kind === 'question' || kind === 'research') {
    // Read-only + web only: a question changes nothing.
    add('read', pick([...TOOL_GROUPS.files, ...TOOL_GROUPS.project, ...TOOL_GROUPS.discovery], { readOnlyOnly: true }), 'read-only tools only: nothing is changed');
    add('web', pick(TOOL_GROUPS.web, { readOnlyOnly: true }), 'web search/fetch for current or external facts');
    add('memory', pick(TOOL_GROUPS.memory, { readOnlyOnly: true }), 'recall saved notes');
  } else if (kind === 'change') {
    add('files', pick(TOOL_GROUPS.files), 'read, edit and create files');
    add('verify', pick(TOOL_GROUPS.terminal), 'run checks/tests to verify the change');
    add('project', pick(TOOL_GROUPS.project, { readOnlyOnly: true }), 'locate symbols and related files');
  } else if (kind === 'run') {
    add('run', pick(TOOL_GROUPS.terminal), 'run commands, tests or builds');
    add('read', pick(TOOL_GROUPS.files, { readOnlyOnly: true }), 'read files for context first');
  }
  if (analysis.complexity === 'complex') {
    // Complex work gets a plan and a reusable workflow, whatever the kind.
    add('plan', pick(['todo_write']), 'complex task: track the steps with a todo list');
    add('workflow', pick(['workflow_list']), 'complex task: reuse or save the workflow');
  }
  return { tools: [...new Set(groups.flatMap((g) => g.tools))], groups };
}

/** Note sent once when the soft budget is spent: a self-check instead of an extra model call. */
export function checkpointNote(steps, analysis) {
  return `Checkpoint: ${steps} steps used (expected ~${analysis.softBudget} for a ${analysis.complexity} task). Re-check: is the goal ("${analysis.goal}") reached? If yes, stop and summarise. If not, state in one line what is still missing and take the most direct step. Do not repeat earlier calls.`;
}
