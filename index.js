#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadSettings } from './config/load.js';
import { loadTuiConfig } from './config/load-tui.js';
import { Agent } from './core/agent.js';
import { createProvider, resolveProvider } from './providers/provider-manager.js';
import { Permissions } from './security/permissions.js';
import { PathGuard } from './security/path-guard.js';
import { TerminalUI } from './terminal/interface.js';
import { createDefaultRegistry } from './tools/index.js';
import { connectMcpServers } from './core/mcp.js';
import { loadInstalledPlugins } from './core/plugins.js';
import { registerPluginCommands } from './terminal/commands.js';
import { loadEnvFile } from './utils/env.js';
import { explainError } from './utils/errors.js';
import { color } from './utils/logger.js';
import { loadUiSettings } from './core/ui-settings.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const USAGE = `Puter Agent v${version}

Usage: node index.js [options]

  -w, --workspace <folder>   Folder the agent may read and write (default: ./workspace)
  -m, --model <id>           Model to use (default from config/settings.json)
      --mode <plan|ask|auto>  plan = read-only (explore/search/plan), ask = approval before sensitive actions, auto = full access (default: ask; build = auto)
  -p, --prompt <text>        Run ONE request non-interactively, then exit
      --output-format <fmt>  With -p: text (default) or json ({ result, stop_reason, steps, usage, changes })
      --telegram             Run as a Telegram bot (needs TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USERS in .env)
      --access <level>       workspace | ask | full (full = any folder, commands run without asking)
  -h, --help                 Show this help

Provider: puter (default), gemini, openai, agentrouter, anthropic, anyapi, deepseek, openrouter, groq, mistral, xai, cerebras, together, fireworks, nvidia, perplexity, zai, moonshot, qwen, ollama, lmstudio or gpt2api. Pick with AGENT_PROVIDER in .env, config/connect.json, or /connect.
Authentication: set the matching provider API key in .env; local Ollama/LM Studio can run without a key.`;

async function main() {
  loadEnvFile(path.join(ROOT, '.env'));

  const { settings, cli } = loadSettings({ rootDir: ROOT, argv: process.argv.slice(2) });
  const tui = loadTuiConfig(path.join(ROOT, 'config'));
  if (cli.help) {
    console.log(USAGE);
    return;
  }

  const guard = new PathGuard(settings.workspace);
  const permissions = new Permissions({
    approvals: settings.approvals,
    outsideWorkspace: settings.security.outsideWorkspace,
  });
  const computerOn = settings.computer?.enabled === true || process.env.PUTER_COMPUTER_USE === '1';
  const browserOn = settings.browser?.enabled === true || process.env.PUTER_BROWSER === '1';
  const qemuOn = settings.qemu?.enabled === true || process.env.PUTER_QEMU === '1';
  const registry = createDefaultRegistry({ computer: computerOn || qemuOn, browser: browserOn, qemu: qemuOn });
  if (cli.access) permissions.setAccess(cli.access);
  const jsonMode = cli.prompt && cli.outputFormat === 'json';
  const mcpStatus = await connectMcpServers(settings, registry, settings.workspace);
  if (!jsonMode) {
    for (const m of mcpStatus) console.log(m.ok ? color.dim(`MCP ${m.name}: ${m.tools} tool(s)`) : color.yellow(`MCP ${m.name} failed: ${m.error}`));
  }
  // Installed plugins (v4-1): their tools join the registry; their commands
  // join the terminal. A broken plugin is reported, never fatal.
  const pluginStatus = await loadInstalledPlugins(settings.workspace, registry, settings);
  if (!jsonMode) {
    for (const p of pluginStatus) {
      if (p.issues.length) console.log(color.yellow(`Plugin ${p.name}: ${p.issues.join('; ')}`));
      else if (p.tools.length) console.log(color.dim(`Plugin ${p.name}: ${p.tools.length} tool(s)`));
    }
  }
  registerPluginCommands(pluginStatus.flatMap((p) => p.commands ?? []));
  const say = (m) => (jsonMode ? console.error(m) : console.log(m));
  // Workspace UI settings (the web Settings window): the default mode/model the
  // user saved there apply at startup — unless the matching CLI flag was given,
  // which always wins over a saved default.
  const wsUi = loadUiSettings(guard.root);
  if (!cli.mode && wsUi.defaultMode) settings.mode = wsUi.defaultMode;
  if (!cli.model && wsUi.defaultModel) settings.model = wsUi.defaultModel;
  const choice = resolveProvider({
    rootDir: ROOT,
    cliModel: cli.model,
    settingsModel: settings.model,
  });
  if (choice.unknown) say(color.yellow(`Unknown provider "${choice.unknown}", using puter.`));
  settings.model = choice.model;
  const provider = createProvider(choice.name, {
    timeoutMs: settings.requestTimeoutMs,
    ...(choice.name === 'gemini' && !process.env.GEMINI_THINKING_LEVEL && { thinkingLevel: choice.thinking ?? settings.gemini?.thinkingLevel }),
    ...(choice.name === 'openai' && !process.env.OPENAI_REASONING_EFFORT && { reasoningLevel: choice.thinking ?? settings.openai?.reasoningLevel }),
    ...(choice.name === 'openai' && !process.env.OPENAI_REASONING_MODE && { reasoningMode: choice.reasoningMode ?? settings.openai?.reasoningMode }),
  });

  if (choice.name === 'puter') {
    say(
      provider.hasToken
        ? 'Connecting to Puter with PUTER_AUTH_TOKEN...'
        : 'Signing in to Puter: a browser window will open (or set PUTER_AUTH_TOKEN in .env to skip this)...',
    );
  } else {
    say(`Connecting to ${choice.name}...`);
  }
  await provider.connect();

  const agent = new Agent({ provider, registry, settings, guard, permissions, model: settings.model, mode: settings.mode });
  if (jsonMode) {
    // Scriptable run: no UI, nothing is asked (approvals are denied unless --access full / settings allow them).
    // SIGINT/SIGTERM cancel the request cleanly: the loop stops, history stays valid, JSON is still printed.
    const abort = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => abort.abort());
    try {
      const res = await agent.run(cli.prompt, { signal: abort.signal });
      console.log(JSON.stringify({ result: res.content, stop_reason: res.stopReason, steps: res.steps, usage: res.usage, changes: res.changes, elapsed_ms: res.elapsedMs, cache: agent.cache.stats().total, is_error: res.stopReason !== 'done' }));
      process.exit(res.stopReason === 'done' ? 0 : 1);
    } catch (err) {
      console.log(JSON.stringify({ result: '', is_error: true, error: explainError(err) }));
      process.exit(1);
    }
  }
  // `npm start --telegram` hands the flag to npm, not the script; npm exposes it as npm_config_telegram, so honor that too.
  if (cli.telegram || process.env.npm_config_telegram === 'true') {
    // Telegram channel (long polling, no public URL). Token only from TELEGRAM_BOT_TOKEN; allow-list from TELEGRAM_ALLOWED_USERS.
    const { TelegramBot } = await import('./channels/telegram.js');
    // Parallel Telegram tasks (160): one fresh Agent per task (Agent.run()
    // refuses a second concurrent run). Each task agent gets its own
    // Permissions — wired to the shared approval manager's durable rules and
    // audit hook — so its prompt hook answers only for that task. Same
    // provider/registry/settings/guard/model as the web server's agentFor.
    const createTelegramAgent = () => {
      const taskPerms = new Permissions({ approvals: settings.approvals, outsideWorkspace: settings.security.outsideWorkspace });
      taskPerms.matchRule = permissions.matchRule;
      taskPerms.policyAlwaysAsk = permissions.policyAlwaysAsk;
      taskPerms.onDecision = permissions.onDecision;
      return new Agent({ provider, registry, settings, guard, permissions: taskPerms, model: settings.model, mode: settings.mode });
    };
    const bot = new TelegramBot({ token: process.env.TELEGRAM_BOT_TOKEN, agent, permissions, settings, allowedUsers: process.env.TELEGRAM_ALLOWED_USERS ?? settings.telegram?.allowedUsers ?? [], apiBase: process.env.TELEGRAM_API_BASE || undefined, log: (m) => console.error(m), createAgent: createTelegramAgent });
    // 155: the explicit attachment tool — registered only for Telegram runs.
    // It closes over this bot; per-task agents share the registry, and the
    // tool reads its chat from ctx.telegram, set per task by the channel.
    const { createTelegramSendFileTool } = await import('./tools/telegram.js');
    registry.register(createTelegramSendFileTool(bot));
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { bot.stop(); process.exit(0); });
    console.log('puter agent Telegram bot is running. Ctrl+C to quit.');
    await bot.start();
    return;
  }
  if (cli.web) {
    // Light local web UI on the same agent (localhost only). The terminal UI is not started.
    const { startWebServer } = await import('./web/server.js');
    const web = await startWebServer({ agent, permissions, settings, port: Number.isFinite(cli.webPort) ? cli.webPort : 8787, log: (m) => console.error(m) });
    console.log(`puter agent web UI: ${web.url}\nOpen this link in your browser (localhost only). Ctrl+C to quit.`);
    return;
  }
  const ui = new TerminalUI({ agent, provider, settings, version, tui });
  permissions.setPrompt((description, action) => ui.confirm(description, action));
  if (cli.prompt) {
    await ui.startOnce(cli.prompt);
    return;
  }
  await ui.start();
}

main().catch((err) => {
  console.error(color.red(`\n${explainError(err)}`));
  process.exit(1);
});
