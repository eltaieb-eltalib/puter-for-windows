import fs from 'node:fs';
import path from 'node:path';

export const DEFAULTS = Object.freeze({
  model: 'gpt-5.4-nano',
  workspace: './workspace',
  mode: 'ask',
  maxSteps: 60,
  // Safety ceiling: the only hard step stop. When maxSteps is spent the agent
  // auto-continues on its own; it stops (stopReason 'max_steps') only here.
  maxTotalSteps: 300,
  // loop.maxRunMs: wall-clock limit for one run in milliseconds (0 = off).
  // A run that hits it stops with stopReason 'timeout' instead of running
  // forever on a hung tool or a model that never finishes.
  loop: { maxRunMs: 0 },
  search: {
    providers: ['searxng', 'duckduckgo', 'wikipedia'],
    searxngUrls: ['https://searx.be', 'https://search.inetol.net', 'https://priv.au', 'https://searx.tiekoetter.com'],
    searxngEngines: '',
    maxResults: 8,
    timeoutMs: 10000,
    fetchTimeoutMs: 20000,
    allowPrivateFetch: false, // true lets web_fetch reach localhost / LAN (not recommended)
  },
  // Gemini 3+ thinks before answering: low = fast (default), medium/high = slower but more careful, off = provider default.
  gemini: { thinkingLevel: 'low' },
  // OpenAI Responses API reasoning settings. Availability is model-dependent.
  openai: { reasoningLevel: 'medium', reasoningMode: 'standard' },
  routing: { forceSearch: true }, // run web_search in code first for clear "search the web" requests
  requestTimeoutMs: 120000,
  retry: { retries: 3, baseDelayMs: 1000, maxDelayMs: 15000 },
  limits: {
    maxReadBytes: 200000,
    maxToolResultChars: 10000,
    commandTimeoutMs: 60000,
    commandIdleMs: 30000,
    maxCommandOutputChars: 20000,
    readChunkLines: 250, // big files: read_file returns this many lines + an outline (0 = whole file)
  },
  approvals: {
    createFile: false,
    overwriteFile: true,
    editFile: false,
    deleteFile: true,
    moveFile: true,
    createDirectory: false,
    runCommand: true,
    openPath: true,
    // Computer use (opt-in): reading the screen, ordinary actions, and risky actions (typing, Enter/Delete,
    // send/delete/pay-style buttons). Risky actions are asked every time, even after "always".
    computerObserve: true,
    computerAct: true,
    computerRisky: true,
    // Browser tools (opt-in): reading pages, opening a new site, ordinary actions, risky actions (asked every time).
    browserObserve: true,
    browserNavigate: true,
    browserAct: true,
    browserRisky: true,
    // MCP servers with a policy preset (Playwright MCP, Windows-MCP): read / act / risky (every time).
    mcpObserve: true,
    mcpAct: true,
    mcpRisky: true,
    // Pictures from the internet (logos): every download and every insertion asks, with the source shown.
    workflowRun: true, // replaying a saved workflow always shows its steps and asks; risky steps still ask one by one
    webDownload: true,
    logoInsert: true,
  },
  // Computer use for any model, no vision needed: the screen is described as text. OFF by default.
  // Enable with enabled:true here or PUTER_COMPUTER_USE=1. verify: observe again after each action and report a text diff.
  qemu: { enabled: false, command: 'puter-vm', vm: '', env: {}, timeoutMs: 120000, policy: {} },
  computer: { enabled: false, prompt: true, promptFile: '', verify: true, maxElements: 150, settleMs: 450, maxActions: 300, ocr: true, ocrLang: 'eng', ocrEngine: 'auto', windowsEngine: 'powershell' },
  // Browser control (Playwright, text-first). OFF by default; enable with enabled:true or PUTER_BROWSER=1. Uses installed Chrome/Edge.
  browser: { enabled: false, headless: false, channel: 'chrome', maxElements: 150, settleMs: 500, maxActions: 300 },
  security: { outsideWorkspace: 'ask' },
  // Command rules for run_command (patterns use * as a wildcard). allow = no approval prompt (only for simple
  // commands without ; & | > < ` $( ), deny = always refused.
  rules: { allowCommands: [], denyCommands: [] },
  // Hooks and MCP servers are read from config/settings.json only (see README).
  hooks: {},
  mcpServers: {},
  // Plugin marketplace (v4): a plugin is a directory with plugin.json
  // (+ SKILL.md and/or tools.js) in the registry dir — the repo's plugins/
  // by default. Installing copies it into <workspace>/.puter-agent/plugins/.
  plugins: { registryDir: null },
  // Token economy. dynamicTools: offer only the tool groups a request needs; stickyTools: never remove a
  // tool once offered in a conversation (keeps the provider's cached prompt prefix valid);
  // compressTriggerChars: old tool output is compressed in one batch once it exceeds this size.
  // resultCapChars: a single tool result longer than this is spilled to disk
  // (<workspace>/.puter-agent/tool-outputs/) and only a head+tail excerpt with a pointer
  // enters the context — a 10k-char dump is never re-sent on every later step.
  optimization: {
    dynamicTools: true,
    stickyTools: true,
    parallelTools: true,
    keepRecentToolResults: 4,
    compressedToolResultChars: 500,
    compressTriggerChars: 8000,
    resultCapChars: 4000,
  },
  // verify: after changing code the agent must run something before it may finish (max `nudges` reminders).
  verify: { enabled: true, nudges: 2 },
  // memory.autoSave: after a successful run, lasting preferences/decisions in
  // the request are remembered without asking (core/auto-memory.js). Off with
  // autoSave: false here or autoSaveMemory: false in .puter-agent/settings.json.
  // memory.vector: optional semantic recall over Auto Memory
  // (core/vector-memory.js). Default source 'provider': the configured
  // provider's /v1/embeddings endpoint (OpenAI-compatible providers only);
  // without one the feature stays dormant and memory behaves exactly as
  // before. (178 removed the local ONNX embedder entirely: no in-process
  // model, no transformers package, no .npmrc skip line.)
  // enabled: false turns it off entirely. embeddingModel must exist for
  // the chosen source (e.g. nomic-embed-text on Ollama for 'provider').
  memory: {
    autoSave: true,
    vector: { enabled: true, source: 'provider', embeddingModel: 'text-embedding-3-small', topK: 3, minSimilarity: 0.5, maxEntries: 500 },
  },
  // verification: after a successful run that changed files, independently
  // prove the deliverables from disk before reporting success
  // (core/verify-engine.js). runTests also runs the project test suite
  // (slow — off by default).
  verification: { enabled: true, runTests: false },
  // sandbox: isolation for risky commands (core/sandbox.js). mode 'auto'
  // (default) sandboxes only risky commands and model-written code;
  // 'on' sandboxes everything; 'off' never sandboxes. allowNet lets
  // sandboxed commands reach the network (default false; user only).
  sandbox: { mode: 'auto', allowNet: false },
  // assist: help for weak / text-only models (a strong model is not slowed down by these).
  //   repair: fix obvious slips in tool calls (misspelled tool name, "3" for 3, file->path, bad JSON quotes) - on by default
  //   checklist: list the parts of a multi-part request in the task frame - on by default
  //   weakModel: true = also confirm every part before finishing, break ping-pong loops, offer fewer tools
  assist: { repair: true, checklist: true, weakModel: false },
  // compactAtChars: summarise old conversation parts when the history grows past this size.
  // summarizer: 'local' (from tool evidence, zero model tokens) or 'model' (one extra call, cached).
  // maxTokens: context size used for the % shown in the status bar and /context.
  context: { compactAtChars: 120000, keepTurns: 2, summarizer: 'local', manualSummarizer: 'model', maxTokens: 32000 },
  // Local request analysis (no model call): task frame + soft step budget with one checkpoint note.
  // budgets = soft step budget per complexity (the hard limit is maxTotalSteps).
  planning: { enabled: true, taskFrame: true, budgets: { simple: 8, moderate: 20 }, subagentMaxSteps: 20 },
  // Projects the web UI may switch between (see core/projects.js): roots = explicit
  // project folders, base = a folder whose immediate subdirectories are projects.
  // Relative entries resolve against the parent of the current workspace. The
  // current workspace is always allowed, even when it is not listed.
  projects: { roots: [], base: null },
  // Optional model tiers (null = use the main model): simple = simple requests, summary = /compact
  // summaries, subagent = the task tool. Use a smaller/cheaper model of the same provider.
  models: { simple: null, summary: null, subagent: null },
  // Parallel Engine v2 — Intelligence (docs/parallel-execution-spec.md §2).
  // advisor/escalation are OFF by default: they cost extra model calls, and
  // escalation needs a stronger model configured. reviewer rules are free
  // (no model call) and on by default; decomposition/recovery are on.
  parallel: {
    maxParallel: 3,
    advisor: { enabled: false, reviewerModel: null },
    reviewer: { enabled: true, modelReview: false },
    escalation: { enabled: false, attemptsBeforeEscalation: 2, strongerModel: null, maxEscalations: 1, maxTokens: null },
    decomposition: { enabled: true },
    recovery: { enabled: true },
  },
  // Output-token caps per model call (null = provider default): main loop, summaries, sub-agents.
  tokens: { maxOutput: null, summary: 700, subagent: null },
  // Tool calling protocol: auto (native, falls back to prompt mode if the model rejects tools) |
  // native | json | prompt.
  tools: { protocol: 'auto' },
  // Separate LRU caches. Sizes in MB. webTtlMs = how long web_search/web_fetch results stay valid.
  cache: {
    enabled: true,
    files: { maxEntries: 400, maxMB: 24 },
    tools: { maxEntries: 300, maxMB: 8, webTtlMs: 600000 },
    model: { maxEntries: 100, maxMB: 4 },
  },
  // JSONL log of executed write/delete/move/command operations and approval decisions.
  audit: { enabled: true },
  // Terminal UI: rtl = right-align Arabic/Hebrew paragraphs (auto | on | off); statusBar shows
  // tokens / context / cache / latency / memory after every request. preview = how file writes and
  // commands are shown: smart (compact diff, adapts to terminal height) | full | off.
  ui: { rtl: 'auto', statusBar: true, showPhases: true, codeHighlight: true, preview: 'smart', previewLines: 14 },
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, extra) {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra ?? {})) {
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

export function parseArgs(argv) {
  const cli = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.split(/=(.*)/s);
    const next = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === '--workspace' || flag === '-w') cli.workspace = next();
    else if (flag === '--model' || flag === '-m') cli.model = next();
    else if (flag === '--mode') cli.mode = next();
    else if (flag === '--prompt' || flag === '-p') cli.prompt = next();
    else if (flag === '--output-format') cli.outputFormat = next();
    else if (flag === '--access') cli.access = next();
    else if (flag === '--telegram') cli.telegram = true;
    else if (flag === '--web') cli.web = true;
    else if (flag === '--web-port') cli.webPort = Number(next());
    else if (flag === '--help' || flag === '-h') cli.help = true;
    else throw new Error(`Unknown argument: ${arg} (try --help)`);
  }
  return cli;
}

/** Defaults < config/settings.json < environment < command-line flags. */
export function loadSettings({ rootDir, argv = [] }) {
  const file = path.join(rootDir, 'config', 'settings.json');
  let fromFile = {};
  try {
    fromFile = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${err.message}`);
  }

  const settings = deepMerge(DEFAULTS, fromFile);
  const cli = parseArgs(argv);

  if (cli.model) settings.model = cli.model;
  if (cli.mode) {
    if (!['build', 'plan', 'ask', 'auto'].includes(cli.mode)) throw new Error('--mode must be "plan", "ask", "auto" or "build" (build = auto).');
    settings.mode = cli.mode;
  }
  // SEARXNG_URL (your own SearXNG instance) is tried before the public ones.
  if (process.env.SEARXNG_URL) {
    const own = process.env.SEARXNG_URL.trim().replace(/\/+$/, '');
    settings.search = { ...settings.search, searxngUrls: [own, ...settings.search.searxngUrls.filter((u) => u !== own)] };
  }
  if (cli.workspace) settings.workspace = path.resolve(process.cwd(), cli.workspace);
  else if (process.env.PUTER_AGENT_WORKSPACE) {
    settings.workspace = path.resolve(process.cwd(), process.env.PUTER_AGENT_WORKSPACE);
  } else settings.workspace = path.resolve(rootDir, settings.workspace);

  if (cli.outputFormat && !['text', 'json'].includes(cli.outputFormat)) throw new Error('--output-format must be "text" or "json".');
  if (cli.access && !['workspace', 'ask', 'full'].includes(cli.access)) throw new Error('--access must be workspace, ask or full.');
  if (settings.tools?.protocol && !['auto', 'native', 'json', 'prompt'].includes(settings.tools.protocol)) {
    throw new Error('settings.tools.protocol must be auto, native, json or prompt.');
  }
  if (!Number.isInteger(settings.maxSteps) || settings.maxSteps < 1) {
    throw new Error('settings.maxSteps must be a positive integer.');
  }
  if (!Number.isInteger(settings.maxTotalSteps) || settings.maxTotalSteps < 1) {
    throw new Error('settings.maxTotalSteps must be a positive integer.');
  }
  return { settings, cli };
}
