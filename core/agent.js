import { loadComputerPrompt } from './computer-prompt.js';
import { buildSystemPrompt } from './context.js';
import { runAgentLoop } from './agent-loop.js';
import { routeRequest } from './router.js';
import { formatResult } from '../tools/registry.js';
import { loadSession, saveSession } from './session.js';
import { createSession, discardFork, forkSession, mergeSession, readSession, saveSessionState } from './sessions.js';
import { expandMentions } from './mentions.js';
import { Hooks } from './hooks.js';
import { Checkpoint, deleteCheckpoint, listCheckpoints, pruneCheckpoints, rewindTo, undoLast } from './checkpoint.js';
import { compactHistory } from './compact.js';
import { extractChecklist, checklistFrame } from './assist.js';
import { CacheManager } from './cache.js';
import { Ledger } from './ledger.js';
import { analyzeRequest, taskFrame, selectTools as selectSuggestedTools, TOOL_GROUPS } from './planner.js';
import { AuditLog } from './audit.js';
import { RunHistory } from './run-history.js';
import { ApprovalManager } from './approvals.js';
import { proposeFromRun, findDuplicate } from './workflow-learn.js';
import { maybeAutoSaveMemory } from './auto-memory.js';
import { indexNotes, recallVector, resolveVectorEmbedder, vectorSettings } from './vector-memory.js';
import { verifyRun } from './verify-engine.js';
import { saveWorkflow, listWorkflows } from './workflows.js';
import { loadUiSettings } from './ui-settings.js';
import { estimateCost, checkBudget } from './cost.js';
import { compressToolResults, contextReport } from './context-manager.js';
import { createProtocol } from './tool-protocol.js';
import { createSkillStore } from './skills.js';

const KEEP_FULL_TOOL_RESULTS = 6;
const OLD_RESULT_LIMIT = 500;

function selectTools(text, mode, settings) {
  if (settings.optimization?.dynamicTools === false) return null;
  const value = String(text ?? '').toLowerCase();
  const names = new Set([...TOOL_GROUPS.files, ...TOOL_GROUPS.task, ...TOOL_GROUPS.media]);
  // Rarely needed groups are only offered when the request points at them (each schema costs
  // tokens on every model call). The sticky tool set keeps them once they were offered.
  const needsMemory = /\b(remember|memory|memorize|forget|preference|always use|from now on)\b|تذكر|احفظ|ذاكرة|الذاكرة|انس|انسى|دائما|من الآن/.test(value);
  const needsResume = /\b(continue|resume|todo|checklist|where were we)\b|كمل|أكمل|اكمل|تابع|استمر|المهام/.test(value);
  const research = /\b(search|research|latest|news|weather|price|online|internet|web)\b|ابحث|بحث|الانترنت|الويب|احدث|آخر|اخبار|سعر|طقس/.test(value);
  const needsTerminal = /\b(run|execute|install|test|build|compile|terminal|command|npm|node|python|git|fix|edit|implement|refactor|debug|change|update|create|write)\b|شغل|نفذ|اختبر|ثبت|ابن|بناء|امر|طرفية|عدل|تعديل|اصلح|أصلح|نفذ|برمج|حدث|تحديث|اكتب|انشئ|أنشئ/.test(value);
  const needsOpen = /\b(open|launch|desktop|downloads|documents|drives?|disk|browser|system)\b|[a-z]:\\|افتح|فتح|سطح المكتب|التنزيلات|المستندات|قرص|درايف|المتصفح|النظام/.test(value);
  // Project-index tools pay off when exploring/locating code, not for every edit request.
  const needsProject = /\b(project|codebase|repo|repository|architecture|structure|overview|symbol|where is|where are|defined|definition|depend\w*|imports?|usages?|references?|callers?|zip|archive|changed since)\b|\.zip\b|مشروع|المشروع|بنية|هيكل|اين|أين|تعريف|يعتمد|الاعتماديات|ملف مضغوط|ارشيف|أرشيف/.test(value);
  const needsImage = /\b(image|picture|photo|screenshot)\b|صورة|صوره|لقطة/.test(value);
  if (research) for (const name of TOOL_GROUPS.web) names.add(name);
  if (mode !== 'plan' && needsTerminal) for (const name of TOOL_GROUPS.terminal) names.add(name);
  if (needsOpen) for (const name of TOOL_GROUPS.system) if (mode !== 'plan' || name === 'list_drives') names.add(name);
  if (needsMemory) for (const name of TOOL_GROUPS.memory) if (mode !== 'plan' || name === 'memory_read') names.add(name);
  if (needsResume) for (const name of TOOL_GROUPS.resume) names.add(name);
  if (mode !== 'plan') for (const name of TOOL_GROUPS.delegate) names.add(name);
  if (needsImage) for (const name of TOOL_GROUPS.image) names.add(name);
  const needsComputer = /\b(screen|desktop app|click|mouse|keyboard|window|computer use|gui|ocr)\b|الشاشة|الشاشه|انقر|اضغط على|الماوس|لوحة المفاتيح|نافذة|واجهة/.test(value);
  if (needsComputer) for (const name of TOOL_GROUPS.computer) if (mode !== 'plan') names.add(name);
  const needsVm = /\b(qemu|vm|virtual machine|reactos|guest os|spss|windows 7|win7)\b|الجهاز الافتراضي|جهاز افتراضي|الجهاز الإفتراضي|محاكي|ويندوز 7|ويندوز٧/.test(value);
  if (needsVm) for (const name of [...TOOL_GROUPS.vm, ...TOOL_GROUPS.computer]) if (mode !== 'plan') names.add(name);
  const needsBrowser = /\b(browser|website|web ?page|login|log in|sign in|form|fill|click|chrome|edge|tab)\b|https?:\/\/|المتصفح|موقع|صفحة|تسجيل الدخول|املأ|نموذج/.test(value);
  if (needsBrowser) for (const name of TOOL_GROUPS.browser) if (mode !== 'plan') names.add(name);
  const needsDocs = /\b(docx?|word|pdf|table of contents|toc|cover page|logo|heading)\b|\.docx?\b|ورد|وورد|مستند|فهرس|الفهرس|غلاف|الغلاف|شعار|تنسيق|نسق|نسّق|جامعة|بحث التخرج/.test(value);
  if (needsDocs || needsComputer || needsBrowser || needsVm) for (const name of [...TOOL_GROUPS.discovery, ...TOOL_GROUPS.workflow]) if (mode !== 'plan' || name === 'tools_list' || name === 'workflow_list' || name === 'task_resume') names.add(name);
  if (/\b(workflow|replay|again|repeat|same steps|resume|continue where)\b|كرر|نفس الخطوات|مرة تانية|مره تانيه|احفظ (الخطوات|سير)|سير العمل|استكمل|كمّل من/.test(value)) for (const name of TOOL_GROUPS.workflow) if (mode !== 'plan') names.add(name);
  if (needsDocs && mode !== 'plan') {
    for (const name of TOOL_GROUPS.docs) names.add(name);
    for (const name of [...TOOL_GROUPS.web, ...TOOL_GROUPS.terminal, ...TOOL_GROUPS.system]) if (mode !== 'plan' || TOOL_GROUPS.web.includes(name)) names.add(name);
  }
  // Verification is offered whenever the task can produce files: the model
  // should check its deliverables before finishing, not just claim they work.
  if (mode !== 'plan' && (needsTerminal || needsDocs)) for (const name of TOOL_GROUPS.verify) names.add(name);
  if (needsProject) for (const name of TOOL_GROUPS.project) names.add(name);
  return [...names];
}
export const MODES = ['plan', 'ask', 'auto'];

/**
 * Fallback closing summary: a visible run must never end in silence. When the
 * model produced no final text (empty reply, stuck loop, step ceiling), say
 * what happened and what was done instead — tools used, files created/edited.
 * Bilingual, one or two lines; the web UI renders it as a normal assistant
 * message (Markdown). Aborted runs are excluded: the UI already says the user
 * stopped them.
 */
export function fallbackSummary({ stopReason, steps = 0, toolsUsed = [], taskLog = [], changes = [] }) {
  const calls = taskLog?.length ?? 0;
  const tools = [...new Set(toolsUsed ?? [])];
  const files = (changes ?? []).filter((c) => c?.action !== 'deleted' && c?.action !== 'created-dir').map((c) => c.path).filter(Boolean);
  const why =
    stopReason === 'stuck'
      ? 'Stopped after the same call kept failing / توقف بعد تكرار نفس الاستدعاء الفاشل'
      : stopReason === 'max_steps'
        ? `Stopped at the safety step ceiling (${steps} steps) / توقف عند الحد الأقصى للخطوات (${steps} خطوة)`
        : stopReason === 'timeout'
          ? `Stopped at the run time limit (${steps} steps) / توقف عند الحد الزمني للتشغيل (${steps} خطوة)`
        : stopReason === 'done'
          ? 'Done / تم'
          : `Ended: ${stopReason} / انتهى: ${stopReason}`;
  if (!calls) return `${why} — no tool calls were made and nothing changed / لم يُستدعَ أي أداة ولم يتغير شيء.`;
  const toolPart = tools.length
    ? `Tools used: ${tools.slice(0, 6).join(', ')}${tools.length > 6 ? ` (+${tools.length - 6})` : ''} (${calls} call${calls === 1 ? '' : 's'})`
    : `${calls} tool call${calls === 1 ? '' : 's'}`;
  const filePart = files.length
    ? ` · Files: ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` (+${files.length - 5} more)` : ''}`
    : '';
  return `${why} — ${toolPart}${filePart}.`;
}

/**
 * Normalize a mode name. 'build' is the legacy name for 'auto' (TUI /build, /mode build,
 * --mode build and sessions saved before Ask/Auto existed all still work); anything
 * unknown falls back to 'ask', the safe middle: full tools, approval before sensitive
 * actions. Never throws — callers that must reject unknown names check first.
 */
export function normalizeMode(mode) {
  if (mode === 'build') return 'auto';
  return MODES.includes(mode) ? mode : 'ask';
}

/** Which access profile a mode runs under (null = the mode does not touch approvals). */
const MODE_ACCESS = { plan: null, ask: 'ask', auto: 'full' };

/**
 * Holds the conversation and runs one user request at a time through the agent loop.
 * Modes: "plan" = read-only (explore, research, plan); "ask" = every tool, approval
 * before sensitive actions; "auto" = every tool, executes within the granted
 * permissions (durable always/never decisions + full access level). 'build' is the
 * legacy name for 'auto'.
 */
export class Agent {
  constructor({ provider, registry, settings, guard, permissions, model, mode = 'ask', computerBackend = null }) {
    this.provider = provider;
    this.registry = registry;
    this.settings = settings;
    this.guard = guard;
    this.permissions = permissions;
    this.model = model;
    this.mode = normalizeMode(mode);
    // Optional computer backend injected by the caller (tests, the web server):
    // tool ctx carries it, so screen_* tools use it instead of detectBackend().
    this.computerBackend = computerBackend;
    this.asker = null; // set by the terminal UI: (question, options) => Promise<string|null>
    this.state = { todos: [] };
    this.messages = [];
    this.hooks = new Hooks(settings.hooks, { cwd: guard.root });
    this.cache = new CacheManager(settings.cache ?? {});
    this.audit = new AuditLog(guard.root, { enabled: settings.audit?.enabled !== false });
    this.runHistory = new RunHistory(guard.root);
    this.lastRunCost = null;
    this.lastRunRecord = null;
    this.lastRun = null; // { goal, status, taskLog, at } — the last run, for /learn
    this.lastCheckpointId = null; // id of the newest checkpoint that saved files
    this.lastChanges = []; // files the last run changed (ctx.changes)
    this.lastVerification = null; // { passed, checks, failed, total } of the last run, or null
    this.sessionId = null; // id of the active web session (set by the web server)
    this.costWarned = new Set(); // budget thresholds warned about once per session
    this.ledger = new Ledger();
    this.sessionUsage = { totalTokens: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, modelCalls: 0, toolCalls: 0, cachedToolCalls: 0, dedupedResults: 0, latencyMs: 0, tasks: 0 };
    this.lastAnalysis = null;
    this.busy = false;
    // Skills: only the name+description list enters the system prompt up front;
    // a matched skill's full SKILL.md is loaded per request (see run()).
    this.skillStore = createSkillStore({ workspace: guard.root });
    this.activeSkills = []; // skills loaded for the current request (full text)
    if (permissions && !permissions.onDecision) {
      permissions.onDecision = ({ action, description, answer, auto }) => this.audit.record({ tool: 'approval', args: { action, description }, ok: answer === 'once' || answer === 'always', answer, auto });
    }
    // Approval Manager: policy table + durable always/never decisions (re-applied here at
    // startup from <workspace>/.puter-agent/approvals.json, plus the pattern rules in
    // <workspace>/.puter-agent/permissions.json). Its recordDecision runs after
    // the audit hook (or any caller-supplied one), so decisions are both logged and persisted.
    // The manager also wires permissions.matchRule to itself, so durable rules are
    // consulted before any question is asked (see Permissions.confirm).
    this.approvals = permissions ? new ApprovalManager(guard.root, permissions) : null;
    if (permissions && this.approvals) {
      const prevDecision = permissions.onDecision;
      permissions.onDecision = (d) => {
        try { prevDecision?.(d); } catch { /* audit never blocks a decision */ }
        this.approvals.recordDecision(d);
      };
    }
    // The mode the server started with (Auto from config/settings.json) must take effect
    // immediately: previously only setMode() applied it, so a server started in Auto ran
    // with the default 'ask' profile and every run_command asked for approval.
    this.applyModePermissions();
    this.reset();
  }

  #systemMessage() {
    // One "Active skill" block: a single skill as-is, several joined under one heading.
    const active = this.activeSkills.length
      ? { name: this.activeSkills.map((s) => s.name).join(' + '), instructions: this.activeSkills.map((s) => `# ${s.name}\n${s.instructions}`).join('\n\n') }
      : null;
    return {
      role: 'system',
      content: buildSystemPrompt({
        workspace: this.guard.root, mode: this.mode, computerPrompt: loadComputerPrompt(this.settings, this.guard.root),
        skills: this.skillStore.list(), skill: active,
      }),
    };
  }

  /** Skills available to this agent (name + description + enabled only — never the full texts). */
  listSkills() {
    return this.skillStore.list().map(({ name, description, source, enabled }) => ({ name, description, source, enabled }));
  }

  /** Enable/disable a skill for this workspace (persisted in .puter-agent/skills.json). */
  setSkillEnabled(name, enabled) {
    const skill = this.skillStore.setEnabled(name, enabled);
    this.messages[0] = this.#systemMessage(); // the prompt's skill list changes
    return { name: skill.name, description: skill.description, source: skill.source, enabled: skill.enabled };
  }

  reset() {
    this.state = { todos: [] };
    this.activeSkills = [];
    this.messages = [this.#systemMessage()];
    this.ledger?.reset();
    this.lastCheckpointId = null;
    // Tools offered so far in this conversation. The set only grows, so the tool list (part of the
    // provider's cached prompt prefix) stays identical between requests once it has settled.
    this.toolSet = new Set();
  }

  setModel(model) {
    this.model = model;
  }

  /**
   * Apply the approval posture of the current mode. Ask runs under the 'ask' access
   * profile (sensitive actions prompt); Auto runs under 'full' (commands and opening
   * files run without asking, within the granted permissions). Plan does not touch
   * approvals — it is read-only anyway. Durable always/never decisions survive the
   * switch: setAccess keeps exactly the durable sets (see Permissions.setAccess),
   * and the pattern rules are consulted through matchRule on every confirm.
   * Policy 'always ask' actions (delete, move, risky computer/browser actions, …)
   * keep asking in every mode unless the user granted an "always" rule for them.
   */
  applyModePermissions() {
    const profile = MODE_ACCESS[this.mode];
    if (!profile || !this.permissions) return;
    this.permissions.setAccess(profile);
  }

  /** Switch mode without losing the conversation (the system prompt is refreshed in place). */
  setMode(mode) {
    if (![...MODES, 'build'].includes(mode)) throw new Error(`Unknown mode "${mode}". Use: ${MODES.join(', ')}`);
    this.mode = normalizeMode(mode);
    this.messages[0] = this.#systemMessage();
    this.applyModePermissions();
  }

  setAsker(fn) {
    this.asker = fn;
  }

  /** Switch workspace; the conversation restarts because the system prompt names the folder. */
  setWorkspace(dir) {
    this.guard.setWorkspace(dir);
    this.skillStore.setWorkspace(this.guard.root);
    this.hooks.setCwd(this.guard.root);
    this.audit.setWorkspace(this.guard.root);
    this.runHistory = new RunHistory(this.guard.root);
    this.lastRun = null;
    // Durable approvals belong to the workspace: reload them (the onDecision wrapper
    // installed in the constructor reads this.approvals, so it follows the new instance).
    if (this.permissions) this.approvals = new ApprovalManager(this.guard.root, this.permissions);
    this.cache.clear('all');
    this.reset();
  }

  async save() {
    return saveSession(this.guard.root, { model: this.model, mode: this.mode, todos: this.state.todos, messages: this.messages.slice(1), ledger: this.ledger.toJSON() });
  }

  /**
   * The conversation state a session needs to resume: messages (without the system
   * prompt, which is rebuilt on load), todos, the evidence ledger, token usage and
   * the newest checkpoint. No secrets: nothing here holds keys or tokens.
   */
  exportState() {
    return {
      model: this.model,
      mode: this.mode,
      todos: this.state.todos,
      messages: this.messages.slice(1),
      ledger: this.ledger.toJSON(),
      sessionUsage: { ...this.sessionUsage },
      costWarned: [...this.costWarned],
      lastCheckpointId: this.lastCheckpointId,
    };
  }

  /** Restore state exported by exportState (or the legacy session.json shape). */
  importState(data = {}) {
    if (typeof data.model === 'string' && data.model) this.model = data.model;
    if (typeof data.mode === 'string' && data.mode) {
      this.mode = normalizeMode(data.mode); // 'build' saved by older versions means 'auto'
      this.applyModePermissions();
    }
    this.state = { todos: Array.isArray(data.todos) ? data.todos : [] };
    this.messages = [this.#systemMessage(), ...(Array.isArray(data.messages) ? data.messages : [])];
    this.ledger = data.ledger ? Ledger.fromJSON(data.ledger) : new Ledger();
    if (data.sessionUsage && typeof data.sessionUsage === 'object') {
      this.sessionUsage = { ...this.sessionUsage, ...data.sessionUsage };
    }
    this.costWarned = new Set(Array.isArray(data.costWarned) ? data.costWarned : []);
    this.lastCheckpointId = typeof data.lastCheckpointId === 'string' ? data.lastCheckpointId : null;
    this.toolSet = new Set();
  }

  /** Put back the files changed by the most recent task(s). */
  undo() {
    return undoLast(this.guard.root);
  }

  /** Summarise the old part of a very long conversation (keeps the system prompt and the latest turns). */
  async #compact(signal, emit = () => {}) {
    const { compactAtChars = 120000, keepTurns = 2, summarizer = 'local' } = this.settings.context ?? {};
    try {
      const done = await compactHistory({ messages: this.messages, provider: this.provider, model: this.settings.models?.summary ?? this.model, limit: compactAtChars, keepTurns, signal, summarizer, localSummary: this.ledger.summary(), cache: this.cache.model, maxTokens: this.settings.tokens?.summary });
      if (done) emit({ type: 'compacted' });
    } catch {
      /* compaction is best effort */
    }
  }

  checkpoints() {
    return listCheckpoints(this.guard.root);
  }

  rewind(id) {
    return rewindTo(this.guard.root, id);
  }

  /** Delete one checkpoint by id (its backups go with it). */
  deleteCheckpoint(id) {
    return deleteCheckpoint(this.guard.root, id);
  }

  /**
   * Fork the current conversation into a branch session (up to message
   * `atMessage`, default: all of it) and switch the live agent to the branch,
   * so an alternative path can be tried without touching the parent. In the
   * terminal the conversation has no named session yet: it is materialised as
   * one first, so the branch has a real parent.
   */
  async forkCurrent({ atMessage, name } = {}) {
    if (!this.sessionId) {
      const meta = await createSession(this.guard.root, { state: this.exportState() });
      this.sessionId = meta.id;
    }
    await saveSessionState(this.guard.root, this.sessionId, this.exportState());
    const child = await forkSession(this.guard.root, this.sessionId, { atMessage, name });
    if (!child) return null;
    const rec = await readSession(this.guard.root, child.id);
    if (rec) {
      this.importState(rec);
      this.sessionId = rec.id;
    }
    return child;
  }

  /** Merge the ACTIVE branch back into its parent and switch to the parent. */
  async mergeCurrentBranch() {
    if (!this.sessionId) return { error: 'No named session is active.' };
    const child = await readSession(this.guard.root, this.sessionId);
    if (!child) return { error: 'The active session is not on disk.' };
    if (!child.parentId) return { error: 'The active session is not a branch.' };
    const merged = await mergeSession(this.guard.root, child.parentId, this.sessionId);
    if (!merged || merged.error) return merged ?? { error: 'Merge failed.' };
    const rec = await readSession(this.guard.root, child.parentId);
    if (rec) {
      this.importState(rec);
      this.sessionId = rec.id;
    }
    return merged;
  }

  /** Discard the ACTIVE branch (optionally rewinding its files) and switch to the parent. */
  async discardCurrentBranch({ rewindFiles = false } = {}) {
    if (!this.sessionId) return { error: 'No named session is active.' };
    const child = await readSession(this.guard.root, this.sessionId);
    if (!child) return { error: 'The active session is not on disk.' };
    if (!child.parentId) return { error: 'The active session is not a branch.' };
    const res = await discardFork(this.guard.root, this.sessionId, { rewindFiles });
    if (!res || res.error) return res ?? { error: 'Discard failed.' };
    const rec = await readSession(this.guard.root, child.parentId);
    if (rec) {
      this.importState(rec);
      this.sessionId = rec.id;
    }
    return res;
  }

  /** Session token totals + cost estimate (usd is null when the model price is unknown). */
  sessionCost() {
    const u = { ...this.sessionUsage };
    const est = estimateCost(this.model, u, this.guard.root);
    return {
      model: this.model,
      tokens: { prompt: u.promptTokens, completion: u.completionTokens, cached: u.cachedTokens, total: u.totalTokens },
      tasks: u.tasks,
      usd: est.usd,
      priced: est.priced,
      source: est.source ?? null,
    };
  }

  /** Numbers for /context and the status bar: conversation size, token estimate, cache and usage. */
  contextInfo() {
    const limitTokens = this.settings.context?.maxTokens ?? 32000;
    const report = contextReport(this.messages, { limitTokens });
    const limit = this.settings.context?.compactAtChars ?? 120000;
    return {
      ...report,
      approxTokens: report.tokens,
      limit,
      percent: Math.min(999, Math.round((report.chars / limit) * 100)),
      tokenPercent: report.percent,
      tools: this.registry.list().length,
      offeredTools: this.toolSet.size,
      session: { ...this.sessionUsage },
      cache: this.cache.stats(),
    };
  }

  /** MCP tools are always offered (outside plan mode, where only read-only tools exist anyway). */
  #withMcp(names) {
    if (!names) return names;
    const mcp = this.registry.list().filter((t) => t.name.startsWith('mcp__')).map((t) => t.name);
    return [...names, ...mcp];
  }

  /** Force-summarise the old part of the conversation now (/compact). Returns false if too short. */
  async compactNow(signal) {
    return compactHistory({ messages: this.messages, provider: this.provider, model: this.settings.models?.summary ?? this.model, limit: 0, keepTurns: 1, signal, summarizer: this.settings.context?.manualSummarizer ?? 'model', localSummary: this.ledger.summary(), cache: this.cache.model, maxTokens: this.settings.tokens?.summary });
  }

  /** Restore the last saved conversation of this workspace. Returns false if there is none. */
  async resume() {
    const data = await loadSession(this.guard.root);
    if (!data) return false;
    this.state = { todos: data.todos ?? [] };
    this.messages = [this.#systemMessage(), ...data.messages];
    this.ledger = data.ledger ? Ledger.fromJSON(data.ledger) : new Ledger();
    return true;
  }

  /**
   * Tools to offer for this request (sticky: the set never shrinks within a conversation).
   * In plan mode the offered catalog is filtered to read-only tools at this choke point:
   * the sticky set may still hold write tools offered during an earlier ask/auto run,
   * and MCP tools are added blindly by #withMcp — neither may reach the model while
   * planning. The loop's definitions filter and the registry's execute guard are the
   * second and third layers; this one keeps the model from even seeing the tools.
   */
  #toolsFor(userText) {
    let picked = selectTools(userText, this.mode, this.settings);
    if (!picked) return null;
    // Weak models choose better from a short list: drop the rarely needed, easily confused tools.
    if (this.settings.assist?.weakModel === true) {
      const drop = new Set(['task', 'multi_edit', 'glob', 'task_checkpoint', 'task_resume', 'tools_list', ...TOOL_GROUPS.project]);
      picked = picked.filter((n) => !drop.has(n));
    }
    const offered = (names) => {
      const all = this.#withMcp(names);
      if (this.mode !== 'plan') return all;
      return all.filter((n) => this.registry.get(n)?.readOnly === true);
    };
    if (this.settings.optimization?.stickyTools === false) return offered(picked);
    for (const name of picked) this.toolSet.add(name);
    return offered([...this.toolSet].filter((n) => this.registry.has(n)));
  }

  /** Run one user request to completion. Returns the loop result plus the files touched. */
  async run(userText, { signal, emit, onDelta, liveNotes = null, telegram = null, images = null } = {}) {
    if (this.busy) throw new Error('The agent is already working on a request. Wait for it to finish or cancel it first.');
    this.busy = true;
    const startedAt = Date.now();
    // Skills (load on demand): match the request against the skill list, then load
    // ONLY the winners' full SKILL.md text into this run's system prompt. A request
    // that matches nothing loads no skill text at all.
    this.activeSkills = this.skillStore.matchAndLoad(userText);
    if (this.activeSkills.length) emit?.({ type: 'skills', names: this.activeSkills.map((s) => s.name) });
    this.messages[0] = this.#systemMessage(); // picks up new memory / AGENTS.md changes
    this.cache.bumpGeneration(); // files may have changed outside the agent since the last request
    this.permissions?.beginTask?.();
    await this.#compact(signal, emit);
    const { text: expanded, attached } = expandMentions(userText, this.guard);
    if (attached.length) emit?.({ type: 'mentions', files: attached });

    const planning = this.settings.planning ?? {};
    const analysis = planning.enabled === false ? null : analyzeRequest(userText, { mode: this.mode, maxSteps: this.settings.maxSteps, budgets: planning.budgets });
    // Advisory tool suggestion (planner): shown in the task frame and the web task event.
    // It never filters the tools offered to the model.
    if (analysis) analysis.suggestedTools = selectSuggestedTools(analysis, this.registry.list()).tools;
    // Optional model tiers: a smaller/cheaper model for simple requests (only when configured).
    const tiers = this.settings.models ?? {};
    const runModel = analysis?.complexity === 'simple' && tiers.simple ? tiers.simple : this.model;
    if (runModel !== this.model) emit?.({ type: 'model_tier', model: runModel, reason: 'simple request' });
    this.lastAnalysis = analysis;
    if (analysis) emit?.({ type: 'analysis', ...analysis });
    const assistCfg = this.settings.assist ?? {};
    const checklist = assistCfg.checklist === false ? [] : extractChecklist(userText);
    // A similar task done before (persistent run history) is advisory only: one short
    // line in the task frame so the model can reuse the approach, plus a note event
    // for the UI. It never blocks the run.
    let similar = null;
    try { similar = await this.runHistory.findSimilar(userText); } catch { /* history is advisory */ }
    const similarNote = similar
      ? `\n[Already done before: a similar task "${similar.goal}" ran on ${new Date(similar.at).toISOString().slice(0, 10)} and finished (${similar.status}, ${similar.tokens?.total ?? 0} tokens, ${similar.steps ?? 0} steps). Reuse its approach if it fits; still do the task.]`
      : '';
    if (similar) emit?.({ type: 'note', text: `Done before / نُفذت من قبل: "${similar.goal}" — ${similar.status} · ${new Date(similar.at).toISOString().slice(0, 10)}` });
    // Vector Memory (optional semantic recall): notes closest in MEANING to
    // this request, from the embeddings store — advisory only, like the
    // similar-task note above. Dormant when no embeddings provider is
    // configured; one embeddings call per run at most, never breaking it.
    let semanticNote = '';
    try {
      const vec = resolveVectorEmbedder(this.provider, this.settings, this.guard.root);
      if (vec.status === 'ready') {
        const hits = await recallVector(this.guard.root, expanded, vec.embed, { model: vec.model, ...vectorSettings(this.settings) });
        if (hits.length) semanticNote = `\n[From memory, by meaning / من الذاكرة بالمعنى: ${hits.map((h) => `"${h.note}"`).join(' | ')}]`;
      }
    } catch {
      /* semantic recall is advisory */
    }
    const frame = (analysis && planning.taskFrame !== false ? taskFrame(analysis, this.registry.list()) : '') + checklistFrame(checklist) + similarNote + semanticNote;
    // Attached images (image_url parts from the web UI) ride along with the user
    // message as content parts, so a vision model actually sees them.
    const imageParts = (Array.isArray(images) ? images : [])
      .filter((p) => p && p.type === 'image_url' && typeof p.image_url?.url === 'string');
    const userContent = `${expanded}${frame}`;
    this.messages.push(imageParts.length ? { role: 'user', content: [{ type: 'text', text: userContent }, ...imageParts] } : { role: 'user', content: userContent });
    this.ledger.addGoal(userText);

    const changes = [];
    const toolsUsed = new Set();
    // Wraps the caller's emit: records tool names for the run-history entry, forwards all events.
    const runEmit = (ev) => {
      if (ev?.type === 'tool_call' && ev.name) toolsUsed.add(String(ev.name));
      emit?.(ev);
    };
    let runStatus = 'error';
    let runUsage = {};
    let runSteps = 0;
    const checkpoint = new Checkpoint(this.guard.root, { label: 'run', task: String(userText ?? '').split('\n')[0].slice(0, 80) });
    const ctx = {
      guard: this.guard,
      permissions: this.permissions,
      settings: this.settings,
      changes,
      taskLog: [],
      checkpoint,
      signal,
      mode: this.mode,
      hooks: this.hooks,
      provider: this.provider,
      model: runModel,
      registry: this.registry,
      computerBackend: this.computerBackend,
      depth: 0,
      // Per-run live-notes queue (160): when a caller passes one (Telegram parallel
      // tasks), the loop drains it instead of the global liveNotes, so guidance for
      // this run can never leak into another parallel run. Null → global queue.
      liveNotes,
      // Telegram channel context (155): { bot, chatId, sentFiles } when this run
      // is a Telegram task; null in the web/terminal chat. telegram_send_file
      // reads it to send files, and records what it sent so the channel's
      // automatic send-back does not send the same file twice.
      telegram,
      state: this.state,
      cache: this.cache,
      audit: this.audit,
      onDelta,
      // Tool -> UI events (e.g. send_media's `media` event): same emit the loop
      // uses, so the web server's makeEmit tags it with the run's session.
      emit: runEmit,
      ask: this.asker ? (q, opts) => this.asker(q, opts) : undefined,
    };
    try {
      await this.#autoSearch(userText, ctx, runEmit);
      let result = await runAgentLoop({
        provider: this.provider,
        model: runModel,
        messages: this.messages,
        registry: this.registry,
        ctx,
        maxSteps: this.settings.maxSteps,
        maxTotalSteps: this.settings.maxTotalSteps,
        maxRunMs: this.settings.loop?.maxRunMs ?? 0, // 0 = no wall-clock limit
        hardCapChars: this.settings.context?.compactAtChars ?? 120000,
        retry: this.settings.retry,
        maxResultChars: this.settings.limits.maxToolResultChars,
        toolNames: this.#toolsFor(userText),
        context: this.settings.optimization ?? {},
        verify: this.settings.verify?.enabled !== false,
        verifyNudges: this.settings.verify?.nudges ?? 2,
        protocol: this.settings.tools?.protocol ?? 'auto',
        analysis,
        ledger: this.ledger,
        maxTokens: this.settings.tokens?.maxOutput ?? this.provider?.defaultMaxTokens ?? undefined,
        assist: { checklist, weakModel: assistCfg.weakModel === true },
        signal,
        emit: runEmit,
      });
      // Guarantee: a visible run never ends in silence. If the model produced
      // no final text, say what happened and what was done (tools, files)
      // instead of returning '' — the web UI would otherwise show only
      // "Done" with no words at all.
      if (!String(result.content ?? '').trim() && result.stopReason !== 'aborted') {
        result = { ...result, content: fallbackSummary({ stopReason: result.stopReason, steps: result.steps ?? 0, toolsUsed: [...toolsUsed], taskLog: ctx.taskLog, changes }) };
      }
      // Verification Engine (v3): before reporting success, independently
      // prove the deliverables from disk — files exist, are non-empty and
      // structurally valid. A failed check is reported as a failure in the
      // final answer, never as success. Verification never breaks the run:
      // it is fast (file reads + node --check) and its own failures are
      // swallowed. Nothing to prove when the run changed no files.
      this.lastChanges = changes;
      this.lastVerification = null;
      if (result.stopReason === 'done' && changes.length && this.settings.verification?.enabled !== false) {
        try {
          const verification = await verifyRun(this.guard.root, { changes, runTests: this.settings.verification?.runTests === true });
          this.lastVerification = verification;
          result = { ...result, verification };
          if (!verification.passed) {
            const lines = verification.checks.filter((c) => !c.ok).map((c) => `- ${c.detail}`).join('\n');
            result = {
              ...result,
              content: `${result.content}\n\n⚠ Verification failed — this work is NOT confirmed done:\n${lines}\nFix the failures above and re-verify instead of reporting success.`,
            };
          }
          runEmit?.({ type: 'verification', passed: verification.passed, failed: verification.failed, total: verification.total });
        } catch {
          /* verification never breaks the finished run */
        }
      }
      this.lastCheckpoint = checkpoint.size;
      if (checkpoint.size) this.lastCheckpointId = checkpoint.id;
      if (result.stopReason === 'done') this.ledger.addAnswer(result.content);
      const u = result.usage ?? {};
      for (const k of ['totalTokens', 'promptTokens', 'completionTokens', 'cachedTokens', 'modelCalls', 'toolCalls', 'cachedToolCalls', 'dedupedResults', 'latencyMs']) {
        this.sessionUsage[k] += Number(u[k]) || 0;
      }
      this.sessionUsage.tasks += 1;
      runStatus = result.stopReason;
      runUsage = u;
      runSteps = result.steps ?? 0;
      this.lastRunCost = estimateCost(runModel, u, this.guard.root);
      this.lastRun = { goal: String(userText ?? ''), status: result.stopReason, taskLog: [...ctx.taskLog], at: new Date().toISOString(), steps: runSteps };
      // Workflow Learning (auto-save): after a successful run, save it as a reusable
      // workflow by itself — no question is ever asked (user order 2026-12-08, revoking
      // the old "save only on an explicit yes" rule). Saving is a fast file write, so
      // the closing text returns at once; nothing here can hold the run open.
      if (result.stopReason === 'done') await this.#maybeAutoSaveWorkflow(ctx, userText, runEmit);
      if (result.stopReason === 'done') await this.#maybeAutoSaveMemory(userText, runEmit);
      return { ...result, changes, elapsedMs: Date.now() - startedAt, analysis };
    } catch (err) {
      // The loop keeps history valid (see runAgentLoop). The only unsafe leftover is a user
      // message that never got an answer - drop it so "continue" or a retry starts clean.
      if (this.messages.at(-1)?.role === 'user') this.messages.pop();
      throw err;
    } finally {
      this.busy = false;
      // Once per request (not per step): keeps the prefix stable while the model is working.
      compressToolResults(this.messages, { keep: KEEP_FULL_TOOL_RESULTS, maxChars: OLD_RESULT_LIMIT, triggerChars: 0 });
      pruneCheckpoints(this.guard.root).catch(() => {});
      await this.save().catch(() => {}); // best effort: lets /resume restore the conversation
      // Persistent run history + cost check: exactly once per run, success or failure.
      // Recording never breaks the run (RunHistory swallows write failures).
      // Both writes are awaited: they land in .puter-agent, and a caller that cleans the
      // workspace up right after run() returns (tests do) must never race a pending write
      // (ENOTEMPTY: the rm deletes .puter-agent while the record recreates it).
      try {
        const record = {
          id: `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          at: new Date().toISOString(),
          sessionId: this.sessionId ?? null,
          goal: String(userText ?? '').split('\n')[0].slice(0, 160),
          kind: analysis?.kind ?? '',
          complexity: analysis?.complexity ?? '',
          status: runStatus,
          steps: runSteps,
          tools: [...toolsUsed],
          tokens: { prompt: Number(runUsage.promptTokens) || 0, completion: Number(runUsage.completionTokens) || 0, total: Number(runUsage.totalTokens) || 0, cached: Number(runUsage.cachedTokens) || 0 },
          ms: Date.now() - startedAt,
          filesChanged: [...new Set(changes.map((c) => c.path))],
        };
        this.lastRunRecord = record;
        await this.runHistory.record(record);
      } catch { /* never break the run */ }
      // Budget warning (once per threshold per session): a `cost` event for the UI plus
      // an audit-log line. It never stops the run.
      if (runStatus !== 'error') {
        for (const over of checkBudget(this.sessionUsage, runModel, this.settings, this.guard.root)) {
          if (this.costWarned.has(over.kind)) continue;
          this.costWarned.add(over.kind);
          const text = over.kind === 'tokens'
            ? `Budget warning: session passed ${over.threshold.toLocaleString('en-US')} tokens (${over.value.toLocaleString('en-US')} used) / تحذير الميزانية: تجاوزت الجلسة ${over.threshold} توكن`
            : `Budget warning: session cost passed $${over.threshold} ($${Number(over.value).toFixed(4)} so far) / تحذير الميزانية: تجاوزت تكلفة الجلسة $${over.threshold}`;
          emit?.({ type: 'cost', ...over, text });
          this.audit.record({ tool: 'cost_warning', args: { kind: over.kind, threshold: over.threshold, value: over.value }, ok: true });
        }
      }
    }
  }

  /**
   * Workflow Learning (auto-save): after a successful run with at least 3 state-changing
   * steps, save it as a reusable workflow — silently, with NO question. The proposal is
   * verified first (no secrets, every tool exists, fragile GUI steps flagged); a failed
   * run, a short run, a run with secrets or an exact duplicate of a saved workflow is
   * never saved. Never breaks the finished run and never holds its closing text: no
   * asker is consulted, the save is one file write, and every failure just means
   * "not saved". Off switches (either one stops saving, effective at once, no restart):
   * settings.workflowLearning.auto === false (config/settings.json) or the workspace
   * UI setting autoSaveWorkflows === false (Settings window, .puter-agent/settings.json).
   */
  async #maybeAutoSaveWorkflow(ctx, userText, emit = () => {}) {
    if (this.settings.workflowLearning?.auto === false) return;
    try {
      if (loadUiSettings(this.guard.root).autoSaveWorkflows === false) return;
    } catch { /* unreadable settings = default ON */ }
    let proposal;
    try {
      proposal = proposeFromRun(ctx.taskLog, userText, {
        registry: this.registry,
        isReadOnly: (n) => !!this.registry.get(n)?.readOnly,
        status: 'done',
      });
    } catch {
      return;
    }
    const { draft, verification } = proposal;
    if (!draft || !verification.ok) return;
    try {
      // Never save an exact duplicate of a template that is already stored.
      const existing = await listWorkflows(this.guard.root);
      if (findDuplicate(draft, existing)) return;
      const rec = await saveWorkflow(this.guard.root, { name: draft.name, description: draft.description, steps: draft.steps });
      emit?.({ type: 'note', text: `Workflow "${rec.name}" auto-saved (${rec.steps.length} steps) — replay it with workflow_run / تم حفظ سير العمل "${rec.name}" تلقائياً (${rec.steps.length} خطوات)` });
    } catch {
      /* saving never breaks the finished run */
    }
  }

  /**
   * Auto Memory: after a successful run, lasting preferences/decisions the
   * user stated in the request are remembered by themselves — no question
   * (see core/auto-memory.js). Never breaks the finished run and never holds
   * its closing text: extraction is rule-based (zero model tokens) and the
   * save is one file write. Off switches (either one stops saving, effective
   * at once, no restart): settings.memory.auto === false (config/settings.json)
   * or the workspace UI setting autoSaveMemory === false
   * (.puter-agent/settings.json, /memory auto off).
   */
  async #maybeAutoSaveMemory(userText, emit = () => {}) {
    if (this.settings.memory?.autoSave === false) return;
    try {
      if (loadUiSettings(this.guard.root).autoSaveMemory === false) return;
    } catch { /* unreadable settings = default ON */ }
    try {
      const { added } = await maybeAutoSaveMemory(this.guard.root, { userText });
      // Vector Memory: index the newly saved notes (one embeddings call) so
      // they are recallable by meaning next time. Best effort only — a
      // missing embeddings provider or a failed call never breaks the run.
      if (added.length) {
        try {
          const vec = resolveVectorEmbedder(this.provider, this.settings, this.guard.root);
          if (vec.status === 'ready') await indexNotes(this.guard.root, added, vec.embed, { model: vec.model, maxEntries: vectorSettings(this.settings).maxEntries });
        } catch {
          /* vector indexing never breaks the finished run */
        }
      }
      for (const note of added) emit?.({ type: 'note', text: `Remembered: ${note} / تم الحفظ في الذاكرة: ${note}` });
    } catch {
      /* saving never breaks the finished run */
    }
  }

  /**
   * Clear "search the web" requests: run web_search here, in code, and record it in the history as a
   * normal tool call + result (so the history stays valid for every provider). The model then answers
   * from real results instead of deciding on its own whether to search.
   */
  async #autoSearch(userText, ctx, emit = () => {}) {
    if (this.settings.routing?.forceSearch === false || !this.registry.has('web_search')) return;
    const route = routeRequest(userText);
    if (!route.research) return;

    const args = { query: route.query };
    const id = `auto_search_${Date.now()}`;
    const protocol = createProtocol(this.settings.tools?.protocol === 'auto' ? 'native' : this.settings.tools?.protocol);
    if (protocol.name === 'native') {
      this.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name: 'web_search', arguments: JSON.stringify(args) } }],
      });
    } else this.messages.push({ role: 'assistant', content: JSON.stringify({ tool: 'web_search', args }) });
    emit({ type: 'tool_call', name: 'web_search', args, id });
    const t0 = Date.now();
    const result = await this.registry.execute('web_search', args, ctx);
    emit({ type: 'tool_result', name: 'web_search', args, result, id, ms: Date.now() - t0 });
    this.ledger.observe('web_search', args, result);
    this.messages.push(protocol.resultMessage({ id, name: 'web_search' }, formatResult(result, this.settings.limits.maxToolResultChars)));
  }
}
