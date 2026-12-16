import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { color } from '../utils/logger.js';
import { runSearch } from '../tools/web.js';
import { CONFIG_ROOT as DEFAULT_CONFIG_ROOT, updateSettings } from '../config/settings-store.js';
import { PROVIDER_NAMES, createProvider, envKeyFor, readConnectFile, cheapModelFor } from '../providers/provider-manager.js';
import { saveEnvValue } from '../utils/env.js';
import { helpPage, menuPage, printCache, printContext, printHooks, printMcp, printPermissions, toolsPage } from './pages.js';
import { getProjectIndex } from '../core/project-index.js';
import { statusBar } from './components/panels.js';
import { ask, fail, hasTui, info, ok, page, pick, printPanel, warn, yesNo, G, dim, fg } from './ui-kit.js';
import { pickDefaultModel } from '../providers/gemini.js';
import { pickDefaultOpenAIModel } from '../providers/openai.js';
import { AGENTROUTER_DEFAULT_MODEL } from '../providers/agentrouter.js';
import { requestStop, clearStop, isStopRequested, stopFile } from '../computer/stop.js';
import { resetComputer, computerStats } from '../tools/computer.js';
import { addMemory, clearMemory, forgetMemory, readMemoryText } from '../core/memory.js';
import { loadUiSettings, saveUiSettings } from '../core/ui-settings.js';
import { checkTools, summarizeHealth } from '../core/tool-health.js';
import { runDoctor, formatDoctorReport } from '../core/doctor.js';
import {
  discoverRegistryPlugins, installPlugin, listInstalled, loadInstalledPlugins,
  resolveRegistryDir, setPluginEnabled, uninstallPlugin,
} from '../core/plugins.js';
import { proposeFromRun } from '../core/workflow-learn.js';
import { saveWorkflow, listWorkflows, deleteWorkflow, slug } from '../core/workflows.js';
import { BUNDLED_SKILLS_DIR } from '../core/skills.js';

const MAX_SHOWN = 30;
// Where config/connect.json lives. AGENT_CONFIG_ROOT lets tests (or a portable setup) point somewhere else.
const configRoot = () => process.env.AGENT_CONFIG_ROOT || DEFAULT_CONFIG_ROOT;

function unquote(text) {
  const t = text.trim();
  return (t.startsWith('"') && t.endsWith('"') && t.length > 1) ||
    (t.startsWith("'") && t.endsWith("'") && t.length > 1)
    ? t.slice(1, -1)
    : t;
}

/**
 * /model [text] - pick a model. Exact id selects it; otherwise the text filters the list.
 * Puter lists hundreds of models, so we search instead of printing them all.
 */
export async function chooseModel(ui, arg) {
  // /model cheap: switch to the current provider's cheap model (e.g. SubQ Snap) for
  // mechanical steps. Explicit and opt-in — it never becomes the default, and it is
  // not used automatically. Snap's tool-calling is unverified; switch back with /model.
  if (String(arg ?? '').trim().toLowerCase() === 'cheap') {
    const cheap = cheapModelFor(ui.agent?.provider?.name);
    if (!cheap) {
      console.log(color.yellow('No cheap model is configured for this provider. Use /model <id> instead.\n'));
      return;
    }
    ui.agent.setModel(cheap);
    console.log(`Model set to ${color.bold(cheap)} (cheap model — switch back with /model <id>)\n`);
    return;
  }
  const models = await ui.getModels();
  if (hasTui(ui)) return chooseModelTui(ui, arg, models);
  let query = arg;
  if (!query) {
    query = (await ui.rl.question('Search text or exact model id (Enter to cancel): ')).trim();
    if (!query) return;
  }

  const exact = models.find((m) => m.id === query);
  if (exact || models.length === 0) {
    if (!exact) console.log(color.yellow('Model list unavailable; using the id exactly as typed.'));
    ui.agent.setModel(query);
    console.log(`Model set to ${color.bold(query)}\n`);
    return;
  }

  const needle = query.toLowerCase();
  const matches = models.filter((m) => `${m.id} ${m.provider ?? ''}`.toLowerCase().includes(needle));
  if (matches.length === 0) {
    console.log(color.yellow(`No models match "${query}". Try /model again.\n`));
    return;
  }
  if (matches.length === 1) {
    ui.agent.setModel(matches[0].id);
    console.log(`Model set to ${color.bold(matches[0].id)}\n`);
    return;
  }

  matches.slice(0, MAX_SHOWN).forEach((m, i) => {
    console.log(`  ${String(i + 1).padStart(2)}. ${m.id}${m.provider ? color.dim(` (${m.provider})`) : ''}`);
  });
  if (matches.length > MAX_SHOWN) {
    console.log(color.dim(`  ...and ${matches.length - MAX_SHOWN} more - refine the search text.`));
  }
  const pick = (await ui.rl.question('Number (Enter to cancel): ')).trim();
  const chosen = matches.slice(0, MAX_SHOWN)[Number(pick) - 1];
  if (!chosen) {
    console.log('Model unchanged.\n');
    return;
  }
  ui.agent.setModel(chosen.id);
  console.log(`Model set to ${color.bold(chosen.id)}\n`);
}

/** Searchable model list: type to filter, Enter selects, or type an exact id and press Enter. */
async function chooseModelTui(ui, arg, models) {
  const exact = arg && models.find((m) => m.id === arg);
  if (exact || (arg && models.length === 0)) {
    ui.agent.setModel(arg);
    ok(`Model: ${arg}`);
    return;
  }
  if (!models.length) {
    const typed = await ask(ui, { title: 'Model', label: 'id', placeholder: 'model id exactly as the provider names it', help: ['The model list is unavailable. Type the model id.'] });
    if (typed) {
      ui.agent.setModel(typed);
      ok(`Model: ${typed}`);
    }
    return;
  }
  const items = models.map((m) => ({ value: m.id, label: m.id, description: m.provider ?? '', current: m.id === ui.agent.model }));
  const chosen = await pick(ui, { title: 'Model', subtitle: `${ui.provider.name ?? 'puter'} · ${models.length} models`, items, current: ui.agent.model, filter: true, allowCustom: true, query: arg ?? '' });
  if (!chosen) return info('Model unchanged.');
  const id = typeof chosen === 'string' ? chosen : chosen.custom;
  ui.agent.setModel(id);
  ok(`Model: ${id}`);
}

async function changeWorkspace(ui, arg) {
  if (!arg) {
    if (!hasTui(ui)) {
      console.log(`Workspace: ${ui.agent.guard.root}\nUsage: /workspace <folder>   (starts a new conversation)\n`);
      return;
    }
    arg = await ask(ui, { title: 'Workspace folder', label: 'path', initial: ui.agent.guard.root, help: ['The agent works inside this folder. Changing it starts a new conversation.'] });
    if (!arg || arg === ui.agent.guard.root) return;
  }
  const target = path.resolve(process.cwd(), unquote(arg));
  if (!fs.existsSync(target)) {
    const create = await ui.confirm(`The folder does not exist. Create it?\n    ${target}`);
    if (!create) return;
  }
  try {
    ui.agent.setWorkspace(target);
    ok(`Workspace: ${ui.agent.guard.root}  ${dim('(conversation cleared)')}`);
  } catch (err) {
    fail(`Could not use that folder: ${err.message}`);
  }
}

async function setMode(ui, mode) {
  ui.agent.setMode(mode);
  if (mode === 'plan') ok(`${fg(215)('PLAN')} ${dim('read-only: explore, search and plan; nothing is changed. /build to execute.')}`);
  else ok(`${fg(43)('BUILD')} ${dim('create, edit and run; risky actions still ask you.')}`);
}

const git = (args, cwd) =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 15000, windowsHide: true, maxBuffer: 2_000_000 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout ?? '').trimEnd(), err: String(stderr ?? err?.message ?? '').trim() }));
  });

const bar = (pct) => {
  const filled = Math.max(0, Math.min(20, Math.round(pct / 5)));
  return `[${'#'.repeat(filled)}${'.'.repeat(20 - filled)}]`;
};

/**
 * Register commands a plugin declares (v4-1). A built-in command name always
 * wins — a plugin never shadows one. The command runs its plugin tool with no
 * arguments through the agent's registry (the restricted plugin ctx applies,
 * see core/plugins.js). Entries are marked with `plugin` so disabling the
 * plugin can remove them again.
 */
export function registerPluginCommands(commands) {
  for (const c of commands ?? []) {
    if (!c?.name || COMMANDS[c.name]) continue;
    COMMANDS[c.name] = {
      usage: `/${c.name}`,
      description: `${c.description} (plugin: ${c.plugin})`,
      plugin: c.plugin,
      run: async (ui) => {
        const ctx = { guard: ui.agent.guard, permissions: ui.agent.permissions, settings: ui.agent.settings, changes: [], registry: ui.agent.registry };
        const out = await ui.agent.registry.execute(c.tool, {}, ctx);
        if (out.ok) console.log(typeof out.result === 'string' ? out.result : JSON.stringify(out.result, null, 2));
        else console.log(`Error: ${out.error}`);
      },
    };
  }
}

/** Remove commands a plugin registered (only entries that plugin owns). */
export function unregisterPluginCommands(commands) {
  for (const c of commands ?? []) {
    if (c?.name && COMMANDS[c.name]?.plugin === c.plugin) delete COMMANDS[c.name];
  }
}

export const COMMANDS = {
  menu: {
    usage: '/menu',
    description: 'Open the main menu (every page and setting)  [Ctrl+P]',
    run: (ui) => menuPage(ui, COMMANDS),
  },
  help: {
    usage: '/help',
    description: 'Commands and keyboard shortcuts',
    run: (ui) => helpPage(ui, COMMANDS),
  },
  model: {
    usage: '/model [text|id|cheap]',
    description: 'Pick the AI model (searchable list; keeps the conversation). /model cheap switches to the provider\u2019s cheap model for mechanical steps.',
    run: async (ui, arg) => {
      if (!arg && !hasTui(ui)) console.log(`Current model: ${color.bold(ui.agent.model)}`);
      await chooseModel(ui, arg);
    },
  },
  models: {
    usage: '/models',
    description: 'Refresh the model list from the current provider',
    run: async (ui) => {
      const list = await ui.getModels({ refresh: true });
      console.log(`${list.length} models available. Use /model <text> to search.\n`);
    },
  },
  connect: {
    usage: '/connect [provider] [model]',
    description: `Switch provider (${PROVIDER_NAMES.join(' | ')}) and/or model. Saved to config/connect.json`,
    run: async (ui, arg) => {
      const words = (arg ?? '').trim().split(/\s+/).filter(Boolean);
      const named0 = words[0] && PROVIDER_NAMES.includes(words[0].toLowerCase()) ? words.shift().toLowerCase() : null;
      let modelArg = words.join(' ');
      let named = named0;
      let viaPicker = false;
      if (!named && !modelArg && hasTui(ui)) {
        const saved = readConnectFile(configRoot());
        const nowName = ui.provider.name ?? 'puter';
        const chosenProvider = await pick(ui, {
          title: 'Provider',
          subtitle: `now: ${nowName} / ${ui.agent.model}`,
          items: PROVIDER_NAMES.map((name) => {
            const keyName = envKeyFor(name);
            const status = name === nowName ? 'connected' : keyName && !process.env[keyName] ? 'needs API key' : keyName ? 'key found' : 'no key needed';
            return { value: name, label: name, description: `${status}${saved.models?.[name]?.model ? ` · ${saved.models[name].model}` : ''}`, current: name === nowName };
          }),
          current: nowName,
          filter: true,
        });
        if (!chosenProvider) return info('Provider unchanged.');
        named = chosenProvider;
        viaPicker = true;
      }
      if (!named && !modelArg) {
        console.log(`Usage: /connect [${PROVIDER_NAMES.join('|')}] [modelId|text]\n`);
        console.log(`Current: ${color.bold(ui.provider.name ?? 'puter')} / ${color.bold(ui.agent.model)}`);
        const saved = readConnectFile(configRoot());
        console.log(`Saved choice: ${color.bold(saved.provider ?? 'none')}${saved.models?.[saved.provider]?.model ? ` / ${saved.models[saved.provider].model}` : ''}`);
        console.log('Examples:\n  /connect anyapi\n  /connect deepseek deepseek-chat\n  /connect openrouter deepseek/deepseek-chat-v3.1\n  /connect anthropic claude-sonnet-4-5\n  /connect ollama qwen2.5-coder:7b\n  /connect gpt2api gpt-5.1           (local gpt2api server, port 3000)\n  /connect openai                    (GPT-6.1 Sol default)\n  /connect openai gpt-6-astra\n  /connect agentrouter              (AgentRouter / Responses API)\n  /connect agentrouter gpt-5.6-sol\n  /thinking high                     (OpenAI/Gemini reasoning effort)\n  /reasoning-mode pro                (GPT-5.6/GPT-6 only)\n  /connect gemini                      (newest Gemini flash model)\n  /connect gemini gemini-3.8-flash\n  /connect puter nano\n  /model                               (list what the current provider offers)\n');
        return;
      }

      const providerBefore = ui.provider.name ?? 'puter';
      const target = named ?? providerBefore;
      if (target !== providerBefore) {
        let next;
        const build = () => createProvider(target, {
            timeoutMs: ui.settings.requestTimeoutMs,
            ...(target === 'gemini' && !process.env.GEMINI_THINKING_LEVEL && { thinkingLevel: readConnectFile(configRoot()).models?.gemini?.thinking ?? ui.settings.gemini?.thinkingLevel }),
            ...(target === 'openai' && !process.env.OPENAI_REASONING_EFFORT && { reasoningLevel: readConnectFile(configRoot()).models?.openai?.thinking ?? ui.settings.openai?.reasoningLevel }),
            ...(target === 'openai' && !process.env.OPENAI_REASONING_MODE && { reasoningMode: readConnectFile(configRoot()).models?.openai?.reasoningMode ?? ui.settings.openai?.reasoningMode }),
          });
        try {
          try {
            next = build();
          } catch (err) {
            const keyName = envKeyFor(target);
            if (!keyName || !hasTui(ui) || !/Missing .*API_KEY|API key/i.test(err.message)) throw err;
            const key = await ask(ui, {
              title: `${target} API key`,
              label: keyName,
              mask: true,
              placeholder: 'paste the key',
              help: [`${target} needs an API key (${keyName}).`, 'It is saved in your .env file (readable only by you) and never shown again.'],
              validate: (v) => (v.length < 8 ? 'That looks too short for an API key.' : null),
            });
            if (!key) return info('Provider unchanged.');
            saveEnvValue(path.join(configRoot(), '.env'), keyName, key);
            next = build();
            ok(`Key saved to .env as ${keyName}`);
          }
          await next.connect();
        } catch (err) {
          fail(`Could not switch to ${target}: ${err.message}`);
          return;
        }
        ui.provider = next;
        ui.agent.provider = next;
        ui.models = [];
        // A model id from the previous provider is meaningless here: reset, then maybe pick below.
        const saved = readConnectFile(configRoot()).models?.[target]?.model;
        const models = await ui.getModels({ refresh: true });
        const fallback = target === 'gemini' ? pickDefaultModel(models) : target === 'openai' ? pickDefaultOpenAIModel(models) : target === 'agentrouter' ? AGENTROUTER_DEFAULT_MODEL : models[0]?.id;
        ui.agent.setModel(saved || fallback || ui.agent.model);
      }
      if (viaPicker && !modelArg) await chooseModel(ui, '');
      if (modelArg) {
        const before = ui.agent.model;
        await chooseModel(ui, modelArg);
        if (ui.agent.model === before && target === providerBefore) return; // nothing changed, nothing to save
      }

      const current = readConnectFile(configRoot());
      current.provider = target;
      current.models = current.models ?? {};
      current.models[target] = { ...(current.models[target] ?? {}), model: ui.agent.model };
      // A fresh config root has no config/ dir yet; without this the save below
      // (and updateSettings for puter) fails with ENOENT and the switch is lost.
      fs.mkdirSync(path.join(configRoot(), 'config'), { recursive: true });
      fs.writeFileSync(path.join(configRoot(), 'config', 'connect.json'), JSON.stringify(current, null, 2), 'utf8');
      if (target === 'puter') updateSettings(configRoot(), { model: ui.agent.model });
      ok(`Connected: ${target} / ${ui.agent.model}`);
    },
  },
  thinking: {
    usage: '/thinking [level]',
    description: 'Set provider reasoning/thinking effort (available values depend on the model)',
    run: async (ui, arg) => {
      const provider = ui.provider;
      if (typeof provider.setThinkingLevel !== 'function') {
        warn(`${provider.name ?? 'This provider'} does not expose a reasoning-effort setting.`);
        return;
      }
      const options = provider.name === 'openai'
        ? [
            ['none', 'no reasoning tokens (only on supported models)'],
            ['minimal', 'minimum reasoning (model-dependent)'],
            ['low', 'faster, lower token use'],
            ['medium', 'balanced'],
            ['high', 'deeper reasoning'],
            ['xhigh', 'very deep reasoning (model-dependent)'],
            ['max', 'maximum reasoning (model-dependent)'],
          ]
        : [
            ['low', 'fast, little thinking (default)'],
            ['medium', 'balanced'],
            ['high', 'slowest, most careful'],
            ['off', 'provider default'],
            ['minimal', 'minimum thinking (model-dependent)'],
          ];
      let choice = (arg ?? '').trim().toLowerCase();
      if (!choice) {
        const now = provider.reasoningLevel ?? provider.thinkingLevel ?? 'off';
        const picked = await pick(ui, {
          title: provider.name === 'openai' ? 'Reasoning effort' : 'Thinking level',
          subtitle: `${provider.name} · now: ${now}`,
          items: options.map(([value, description]) => ({ value, label: value, description })),
          current: now,
          filter: false,
        });
        if (!picked) return;
        choice = String(picked).toLowerCase();
      }
      if (!options.some(([name]) => name === choice)) {
        console.log(color.yellow(`Unknown level "${choice}". Available for ${provider.name}: ${options.map(([name]) => name).join(', ')}.\n`));
        return;
      }
      const level = provider.setThinkingLevel(choice);
      const current = readConnectFile(configRoot());
      current.models = current.models ?? {};
      current.models[provider.name] = { ...(current.models[provider.name] ?? {}), thinking: level ?? 'off' };
      fs.writeFileSync(path.join(configRoot(), 'config', 'connect.json'), JSON.stringify(current, null, 2), 'utf8');
      ok(`${provider.name === 'gemini' ? 'Thinking level' : 'Reasoning effort'}: ${level ?? 'off'}`);
    },
  },
  'reasoning-mode': {
    usage: '/reasoning-mode [standard|pro]',
    description: 'OpenAI GPT-5.6/GPT-6 Responses API reasoning mode',
    run: async (ui, arg) => {
      if (ui.provider.name !== 'openai' || typeof ui.provider.setReasoningMode !== 'function') {
        console.log(color.yellow('This command is available only with /connect openai.\n'));
        return;
      }
      let mode = (arg ?? '').trim().toLowerCase();
      if (!mode) {
        const picked = await pick(ui, {
          title: 'Reasoning mode',
          subtitle: `OpenAI · now: ${ui.provider.reasoningMode}`,
          items: [{ value: 'standard', label: 'standard', description: 'default' }, { value: 'pro', label: 'pro', description: 'deeper, slower (GPT-5.6 / GPT-6)' }],
          current: ui.provider.reasoningMode,
          filter: false,
          plainPrompt: 'Choose standard or pro (Enter to cancel): ',
        });
        if (!picked) return;
        mode = String(picked).toLowerCase();
      }
      try {
        mode = ui.provider.setReasoningMode(mode);
      } catch (err) {
        console.log(color.yellow(`${err.message}\n`));
        return;
      }
      const current = readConnectFile(configRoot());
      current.models = current.models ?? {};
      current.models.openai = { ...(current.models.openai ?? {}), reasoningMode: mode };
      fs.writeFileSync(path.join(configRoot(), 'config', 'connect.json'), JSON.stringify(current, null, 2), 'utf8');
      ok(`OpenAI reasoning mode: ${mode}`);
    },
  },
  workspace: {
    usage: '/workspace [folder]',
    description: 'Show or change the workspace folder',
    run: changeWorkspace,
  },
  mode: {
    usage: '/mode [plan|build]',
    description: 'Show or switch mode (plan = read-only, build = full access)',
    run: async (ui, arg) => {
      let mode = (arg ?? '').toLowerCase();
      if (!mode) {
        mode = await pick(ui, {
          title: 'Mode',
          subtitle: `now: ${ui.agent.mode}`,
          items: [
            { value: 'build', label: 'BUILD', description: 'create, edit and run (risky actions still ask)' },
            { value: 'plan', label: 'PLAN', description: 'read-only: explore, search the web, make a plan' },
          ],
          current: ui.agent.mode,
          filter: false,
          plainPrompt: 'plan or build (Enter to cancel): ',
        });
        if (!mode) return;
      }
      await setMode(ui, mode);
    },
  },
  plan: { usage: '/plan', description: 'Switch to PLAN mode (read-only)', run: (ui) => setMode(ui, 'plan') },
  build: { usage: '/build', description: 'Switch to BUILD mode (full access)', run: (ui) => setMode(ui, 'build') },
  search: {
    usage: '/search [text]',
    description: 'Quick web search yourself (shows results, does not use the AI)',
    run: async (ui, arg) => {
      let query = arg;
      if (!query) query = await ask(ui, { title: 'Web search', label: 'text', placeholder: 'what to look for', plainPrompt: 'Search text (Enter to cancel): ' });
      if (!query) return;
      const ctx = { settings: ui.settings, signal: undefined };
      let found;
      try {
        found = await runSearch(query, ctx);
      } catch (err) {
        fail(`Search failed: ${err.message}`);
        return;
      }
      const lines = [];
      found.results.forEach((r, i) => {
        lines.push(`${fg(141)(String(i + 1).padStart(2))}  ${color.bold(r.title)}`, `    ${fg(80)(r.url)}`, `    ${dim(r.snippet.slice(0, 200))}`, '');
      });
      await page(ui, `Search: ${query}`, lines.length ? lines : [dim('No results.')], `via ${found.provider}`);
    },
  },
  permissions: {
    usage: '/permissions [reset]',
    description: 'Show what you allowed with "always" (reset = ask again)',
    run: async (ui, arg) => {
      const perms = ui.agent.permissions;
      if (arg === 'reset') {
        perms.revokeAll();
        ok('All "always" permissions removed. The agent will ask again.');
        return;
      }
      printPermissions(ui);
      if (perms.granted.size && hasTui(ui)) {
        if (await yesNo(ui, { title: 'Revoke all "always" permissions?', lines: [`${[...perms.granted].join(', ')}`], yesLabel: 'Revoke', noLabel: 'Keep' })) {
          perms.revokeAll();
          ok('All "always" permissions removed.');
        }
      }
    },
  },
  approvals: {
    usage: '/approvals [reset]',
    description: 'Approval Manager: pending approvals, the policy table, and durable always/never decisions (reset = forget them)',
    run: async (ui, arg) => {
      const mgr = ui.agent.approvals;
      if (arg === 'reset') {
        if (mgr) mgr.revokeAll();
        else ui.agent.permissions.revokeAll();
        ok('All durable always/never decisions removed. The agent will ask again. / تم نسيان كل القرارات الدائمة.');
        return;
      }
      const s = mgr ? mgr.summary() : { pending: ui.agent.permissions.listPending(), policies: [], always: [...ui.agent.permissions.granted], never: [...ui.agent.permissions.denied] };
      const sections = [
        { heading: 'Pending approvals', rows: s.pending.length ? s.pending.map((p) => `${dim(p.at.slice(11, 19))} ${p.action} — ${p.description}`) : [dim('Nothing waiting. / لا يوجد شيء بانتظار الموافقة.')] },
        { heading: 'Policy: always asks (even in full access)', rows: s.policies.filter((p) => p.level === 'always').map((p) => `${p.action}${p.tools.length ? ` (${p.tools.join(', ')})` : ''} — ${p.reason}`) },
        { heading: 'Policy: asks by default', rows: s.policies.filter((p) => p.level !== 'always').map((p) => `${p.action}${p.tools.length ? ` (${p.tools.join(', ')})` : ''} — ${p.reason}`) },
        { heading: 'Always allowed (saved)', rows: s.always.length ? s.always.map((a) => `${G.dot} ${a}`) : [dim('None saved. / لا يوجد.') ] },
        { heading: 'Never allowed (saved)', rows: s.never.length ? s.never.map((a) => `${G.dot} ${a}`) : [dim('None saved. / لا يوجد.') ] },
        { heading: 'Saved rules (scoped always/never)', rows: (s.rules ?? []).length ? s.rules.map((r) => `${r.kind === 'always' ? G.ok : '✗'} ${r.action}${r.pattern ? ` — ${r.pattern}` : ' — any'}`) : [dim('None saved. / لا يوجد.') ] },
      ];
      printPanel('Approvals', sections, { hint: '/approvals reset forgets the saved always/never decisions · saved in .puter-agent/approvals.json' });
    },
  },
  skills: {
    usage: '/skills [enable|disable <name>|show <name>]',
    description: 'List skills (name + description only — full text loads on demand), enable/disable one, or show one',
    run: (ui, arg) => {
      const [verb, ...rest] = String(arg ?? '').trim().split(/\s+/).filter(Boolean);
      const name = rest.join(' ');
      if (verb === 'enable' || verb === 'disable') {
        if (!name) return info('Usage: /skills enable <name> or /skills disable <name> / الاستخدام: ‎/skills enable <name>‎ أو ‎/skills disable <name>‎');
        try {
          const s = ui.agent.setSkillEnabled(name, verb === 'enable');
          ok(`Skill "${s.name}" ${s.enabled ? 'enabled' : 'disabled'}. / تم ${s.enabled ? 'تفعيل' : 'تعطيل'} المهارة "${s.name}".`);
        } catch (err) {
          fail(err.message);
        }
        return;
      }
      if (verb === 'show') {
        if (!name) return info('Usage: /skills show <name> / الاستخدام: ‎/skills show <name>‎');
        const s = ui.agent.skillStore.load(name);
        if (!s) return fail(`Unknown or disabled skill "${name}". / مهارة غير معروفة أو معطلة "${name}".`);
        printPanel(`Skill: ${s.name}`, [{ heading: s.description, rows: s.instructions.split('\n').slice(0, 60) }], { hint: `${s.source === 'workspace' ? 'workspace' : 'bundled'} · ${s.dir}` });
        return;
      }
      if (verb) return info('Usage: /skills, /skills enable|disable <name>, /skills show <name>');
      const skills = ui.agent.listSkills();
      if (!skills.length) return info('No skills installed. Add one as skills/<name>/SKILL.md (bundled) or <workspace>/skills/<name>/SKILL.md.');
      printPanel('Skills', [{
        heading: 'Installed — only the list is in the prompt; a skill\'s full text loads when a request matches it',
        rows: skills.map((s) => `${s.enabled ? G.ok : '✗'} ${s.name} (${s.source}) — ${s.description}`),
      }], { hint: '/skills enable|disable <name> · /skills show <name> · add a skill: create skills/<name>/SKILL.md' });
    },
  },
  learn: {
    usage: '/learn [name | delete <name> | save [name]]',
    description: 'Saved reusable workflows: list them, show one, delete one, or save the last run (successful runs auto-save already — no question is ever asked)',
    run: async (ui, arg) => {
      const parts = (arg ?? '').trim().split(/\s+/).filter(Boolean);
      const verb = parts[0]?.toLowerCase();
      if (verb === 'delete') {
        const name = parts.slice(1).join(' ');
        if (!name) return info('Usage: /learn delete <name> — list names with /learn.');
        const removed = await deleteWorkflow(ui.agent.guard.root, name);
        return removed ? ok(`Workflow "${name}" deleted. / تم حذف سير العمل "${name}".`) : warn(`No saved workflow named "${name}". / لا يوجد سير عمل محفوظ باسم "${name}".`);
      }
      if (verb === 'save') {
        // Manual save of the last run — same rule as auto-save: no question.
        const last = ui.agent.lastRun;
        if (!last) {
          info('No run to learn from yet. Finish a task first, then /learn save. / لا يوجد تشغيل بعد.');
          return;
        }
        const { draft, verification } = proposeFromRun(last.taskLog, last.goal, {
          registry: ui.agent.registry,
          isReadOnly: (n) => !!ui.agent.registry.get(n)?.readOnly,
          status: last.status,
        });
        if (!draft) {
          warn(`Nothing to learn from this run: ${verification.issues.join(' ')}`);
          return;
        }
        const name = parts.length > 1 ? slug(parts.slice(1).join(' ')) : draft.name;
        if (verification.warnings.length) verification.warnings.forEach((w) => warn(w));
        const rec = await saveWorkflow(ui.agent.guard.root, { name, description: draft.description, steps: draft.steps });
        ok(`Workflow "${rec.name}" saved (${rec.steps.length} steps). Replay it with workflow_run. / تم حفظ سير العمل "${rec.name}".`);
        return;
      }
      if (parts.length) {
        const name = parts.join(' ');
        const all = await listWorkflows(ui.agent.guard.root);
        const found = all.find((w) => w.name === name || w.id === slug(name));
        if (!found) return warn(`No saved workflow named "${name}". List them with /learn.`);
        printPanel(`Workflow "${found.name}"`, [{
          heading: found.description || 'Reusable template — replay with workflow_run.',
          rows: found.steps.map((s, i) => `${i + 1}. ${s.tool}${s.fragile ? ' (fragile — needs allow_fragile to replay)' : ''}`),
        }], { hint: `Replay: workflow_run "${found.name}" · Delete: /learn delete ${found.name}` });
        return;
      }
      const all = await listWorkflows(ui.agent.guard.root);
      if (!all.length) {
        info('No workflows saved yet. Successful runs (3+ verified steps) save themselves automatically — no question is ever asked. / لا توجد قوالب محفوظة بعد.');
        return;
      }
      printPanel('Saved workflows', [{
        heading: 'Successful runs auto-save as reusable templates. Replay with workflow_run <name>.',
        rows: all.map((w) => `${w.name} (${w.steps.length} steps) — ${w.description || ''}`),
      }], { hint: '/learn <name> to view · /learn delete <name> to delete · /learn save [name] to save the last run' });
    },
  },
  computer: {
    usage: '/computer [status|stop|resume|reset]',
    description: 'Computer use: status, STOP it immediately (stays stopped until resume), resume, or reset counters',
    run: async (ui, arg) => {
      const a = (arg ?? '').trim().toLowerCase() || 'status';
      if (a === 'stop') { requestStop(); ok(`Computer use STOPPED. No screen action will run until /computer resume (and delete ${stopFile()} if you created it).`); return; }
      if (a === 'resume') { clearStop(); ok(isStopRequested() ? `Flag cleared, but the stop file still exists: delete ${stopFile()}.` : 'Computer use may run again (each action still asks for approval).'); return; }
      if (a === 'reset') { resetComputer(); ok('Computer use counters and screen state reset.'); return; }
      const enabled = ui.agent.registry.has('screen_act');
      info(`Computer use: ${enabled ? 'enabled' : 'OFF (set computer.enabled in config/settings.json or PUTER_COMPUTER_USE=1, then restart)'} | stopped: ${isStopRequested()} | actions: ${computerStats().actions} | observation #${computerStats().observation}`);
    },
  },
  access: {
    usage: '/access [workspace|ask|full]',
    description: 'Access level: workspace = this folder only, ask = outside asks, full = any folder + commands without asking',
    run: async (ui, arg) => {
      const perms = ui.agent.permissions;
      let level = (arg ?? '').trim().toLowerCase();
      if (!level) {
        level = await pick(ui, {
          title: 'Access level',
          subtitle: `now: ${perms.accessLevel}`,
          items: [
            { value: 'workspace', label: 'workspace', description: 'this folder only; commands ask' },
            { value: 'ask', label: 'ask', description: 'other folders ask first (default)' },
            { value: 'full', label: 'full', description: 'any folder on the computer; commands run without asking' },
          ],
          current: perms.accessLevel,
          filter: false,
          plainPrompt: 'workspace, ask or full (Enter to cancel): ',
        });
        if (!level) return;
      }
      if (level === 'full' && perms.accessLevel !== 'full') {
        const sure = await yesNo(ui, {
          title: 'FULL access',
          lines: ['The agent can run commands and read or write ANY folder without asking.', 'Deleting, overwriting, moving and reading secret files still ask. Catastrophic commands stay blocked.'],
          danger: true,
          yesLabel: 'Allow full access',
          noLabel: 'Cancel',
        });
        if (!sure) return info('Cancelled.');
      }
      try {
        perms.setAccess(level);
      } catch (err) {
        warn(err.message);
        return;
      }
      ok(`Access: ${level}  ${dim('(this session; make it permanent in config/settings.json)')}`);
    },
  },
  compact: {
    usage: '/compact',
    description: 'Summarise the conversation so far to free up context',
    run: async (ui) => {
      const done = await ui.agent.compactNow();
      (done ? ok('Conversation compacted.') : info('Nothing to compact yet (need more than one earlier message).'));
    },
  },
  export: {
    usage: '/export',
    description: 'Save this conversation as a Markdown file in .puter-agent/exports',
    run: async (ui) => {
      const dir = path.join(ui.agent.guard.root, '.puter-agent', 'exports');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `chat-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
      const body = ui.agent.messages
        .slice(1)
        .filter((m) => m.role === 'user' || (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()))
        .map((m) => `## ${m.role === 'user' ? 'User' : 'Assistant'}\n\n${m.content}`)
        .join('\n\n');
      if (!body) {
        info('Nothing to export yet.');
        return;
      }
      fs.writeFileSync(file, `# Puter Agent conversation\n\n${body}\n`, 'utf8');
      ok(`Saved ${file}`);
    },
  },
  context: {
    usage: '/context',
    description: 'How full the conversation is, and token usage this session',
    run: (ui) => printContext(ui),
  },
  diff: {
    usage: '/diff',
    description: 'Git status and the changed lines in the workspace (needs git)',
    run: async (ui) => {
      const cwd = ui.agent.guard.root;
      const status = await git(['status', '--short', '--branch'], cwd);
      if (!status.ok) {
        warn(`Not a git repository (or git is missing): ${status.err.split('\n')[0]}`);
        return;
      }
      const lines = [color.bold('Status'), ...(status.out || '(clean)').split('\n').map((l) => `  ${l}`), ''];
      const stat = await git(['diff', '--stat', 'HEAD'], cwd);
      if (stat.ok && stat.out) lines.push(color.bold('Summary'), ...stat.out.split('\n').map((l) => `  ${l}`), '');
      const patch = await git(['diff', 'HEAD', '--unified=2'], cwd);
      if (patch.ok && patch.out) {
        lines.push(color.bold('Changes'));
        for (const l of patch.out.split('\n').slice(0, 600)) {
          lines.push(l.startsWith('+') && !l.startsWith('+++') ? color.green(l) : l.startsWith('-') && !l.startsWith('---') ? color.red(l) : l.startsWith('@@') ? color.cyan(l) : color.dim(l));
        }
      }
      await page(ui, 'Git changes', lines, 'working tree vs HEAD');
    },
  },
  rewind: {
    usage: '/rewind',
    description: 'Go back to before an earlier task (restores every file changed since then)',
    run: async (ui) => {
      const list = (await ui.agent.checkpoints()).slice(0, 12);
      if (!list.length) {
        info('No checkpoints yet: nothing the agent changed is recorded.');
        return;
      }
      const items = list.map((c, i) => ({
        value: c.id,
        label: `${i === 0 ? 'latest  ' : ''}${c.id.replace('T', ' ').slice(0, 19)}`,
        description: `${[c.label, c.task].filter(Boolean).join(' — ')}${c.label || c.task ? ' · ' : ''}${c.files} file(s): ${c.paths.slice(0, 3).join(', ')}${c.paths.length > 3 ? ', …' : ''}`,
      }));
      const id = await pick(ui, { title: 'Rewind', subtitle: 'go back to BEFORE this task', items, filter: false, plainPrompt: 'Rewind to BEFORE number (Enter to cancel): ' });
      if (!id) return info('Cancelled.');
      const count = items.findIndex((i) => i.value === id) + 1;
      const sure = await yesNo(ui, { title: 'Rewind files?', lines: [`This undoes ${count} task(s) and restores every file they changed.`], danger: true, yesLabel: 'Rewind', noLabel: 'Cancel' });
      if (!sure) return info('Cancelled.');
      const undone = await ui.agent.rewind(id);
      const restored = undone?.reduce((n, u) => n + u.restored.length + u.removed.length, 0) ?? 0;
      ok(`Rewound ${undone?.length ?? 0} task(s), ${restored} file change(s) reverted.`);
    },
  },
  checkpoints: {
    usage: '/checkpoints [delete <id>]',
    description: 'List saved checkpoints (what each task changed) or delete one',
    run: async (ui, arg) => {
      const [sub, id] = (arg ?? '').trim().split(/\s+/);
      if (sub === 'delete' && id) {
        const sure = await yesNo(ui, { title: 'Delete checkpoint?', lines: [`${id} — its backups go with it. Undo past this point still works from older checkpoints.`], danger: true, yesLabel: 'Delete', noLabel: 'Keep' });
        if (!sure) return info('Cancelled.');
        const gone = await ui.agent.deleteCheckpoint(id);
        (gone ? ok(`Checkpoint ${id} deleted.`) : info(`No checkpoint ${id}.`));
        return;
      }
      const list = (await ui.agent.checkpoints()).slice(0, 12);
      if (!list.length) {
        info('No checkpoints yet: nothing the agent changed is recorded.');
        return;
      }
      for (const c of list) {
        const when = (c.createdAt || c.id).replace('T', ' ').slice(0, 19);
        const what = [c.label, c.task].filter(Boolean).join(' — ');
        console.log(`  ${c.id}  ${c.files} file(s)  ${when}${what ? `  ${what}` : ''}`);
      }
      console.log('\nDelete one with: /checkpoints delete <id>   ·   Go back with: /rewind\n');
    },
  },
  fork: {
    usage: '/fork [messages] [name]',
    description: 'Branch this conversation (first N messages, default: all) to try another path without touching the original',
    run: async (ui, arg) => {
      const parts = (arg ?? '').trim().split(/\s+/).filter(Boolean);
      let atMessage;
      let name;
      if (parts.length && /^\d+$/.test(parts[0])) {
        atMessage = Number(parts.shift());
        name = parts.join(' ') || undefined;
      } else {
        name = parts.join(' ') || undefined;
      }
      const child = await ui.agent.forkCurrent({ atMessage, name });
      if (!child) {
        info('Nothing to fork from.');
        return;
      }
      ok(`Branched to "${child.name}" (${child.messageCount} message(s), from message ${child.branchedFrom?.messageIndex ?? 0}). The original is untouched; switch back with /merge or discard with /dropfork.`);
    },
  },
  merge: {
    usage: '/merge',
    description: 'Merge the active branch back into its parent (refused when the parent moved on)',
    run: async (ui) => {
      const res = await ui.agent.mergeCurrentBranch();
      if (!res || res.error) {
        info(res?.error ?? 'Nothing to merge.');
        return;
      }
      ok(`Merged into "${res.name}" (${res.messageCount} message(s)). The branch is gone.`);
    },
  },
  dropfork: {
    usage: '/dropfork [rewind]',
    description: 'Discard the active branch (with "rewind", also rewind files to the branch baseline checkpoint)',
    run: async (ui, arg) => {
      const rewindFiles = (arg ?? '').trim() === 'rewind';
      if (rewindFiles) {
        const sure = await yesNo(ui, { title: 'Discard branch and rewind files?', lines: ['The branch session is deleted and the workspace files go back to the checkpoint the branch started from.'], danger: true, yesLabel: 'Discard + rewind', noLabel: 'Cancel' });
        if (!sure) return info('Cancelled.');
      }
      const res = await ui.agent.discardCurrentBranch({ rewindFiles });
      if (!res || res.error) {
        info(res?.error ?? 'Nothing to discard.');
        return;
      }
      ok(`Branch discarded.${res.restoredTo ? ` Files rewound to checkpoint ${res.restoredTo} (${res.undone} task(s) undone).` : ''}`);
    },
  },
  mcp: {
    usage: '/mcp',
    description: 'MCP servers and the tools they added',
    run: (ui) => printMcp(ui),
  },
  hooks: {
    usage: '/hooks',
    description: 'Active hooks and command allow/deny rules',
    run: (ui) => printHooks(ui),
  },
  todos: {
    usage: '/todos',
    description: 'Show the agent checklist',
    run: (ui) => {
      const list = ui.agent.state.todos;
      if (!list.length) console.log('No checklist yet.\n');
      else {
        ui.printTodos(list);
        console.log('');
      }
    },
  },
  resume: {
    usage: '/resume',
    description: 'Restore the last conversation saved in this workspace',
    run: async (ui) => {
      const restored = await ui.agent.resume();
      (restored ? ok(`Conversation restored (${ui.agent.messages.length - 1} messages).`) : info('No saved conversation in this workspace.'));
    },
  },
  init: {
    usage: '/init',
    description: 'Let the agent study the project and write AGENTS.md (project notes)',
    run: async (ui) => {
      await setMode(ui, 'build');
      await ui.runOnce(
        'Study this workspace (list files, read the main files) and create AGENTS.md at the workspace root: a short guide (max 40 lines) with what the project is, how to run/test it, folder structure and coding conventions. If AGENTS.md exists, improve it instead of replacing it blindly.',
      );
    },
  },
  undo: {
    usage: '/undo',
    description: 'Put back the files changed by the last task (restores edits, removes created files)',
    run: async (ui) => {
      const res = await ui.agent.undo();
      if (!res) {
        info('Nothing to undo.');
        return;
      }
      for (const f of res.restored) console.log(`  restored  ${f}`);
      for (const f of res.removed) console.log(`  removed   ${f}`);
      ok(`Undone (${res.restored.length} restored, ${res.removed.length} removed).`);
    },
  },
  verify: {
    usage: '/verify',
    description: 'Re-check the last run deliverables from disk (files exist, valid, contain what they should)',
    run: async (ui) => {
      const { verifyRun } = await import('../core/verify-engine.js');
      const changes = ui.agent.lastChanges ?? [];
      if (!changes.length) {
        info('The last run changed no files: nothing to verify.');
        return;
      }
      const verdict = await verifyRun(ui.agent.guard.root, { changes });
      ui.agent.lastVerification = verdict;
      for (const c of verdict.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.detail}`);
      (verdict.passed
        ? ok(`Verified: ${verdict.total} deliverable(s) confirmed.`)
        : fail(`Verification failed: ${verdict.failed}/${verdict.total} check(s) failed — do not report success.`));
    },
  },
  sandbox: {
    usage: '/sandbox [on|auto|off] | net [on|off]',
    description: 'Show or change command sandboxing (bubblewrap: workspace-only, no network, no home access)',
    run: async (ui, rest) => {
      const { sandboxAvailable, sandboxSpec } = await import('../core/sandbox.js');
      const { loadUiSettings, saveUiSettings } = await import('../core/ui-settings.js');
      const root = ui.agent.guard.root;
      const cfg = ui.agent.settings?.sandbox ?? {};
      const [first, second] = rest.trim().split(/\s+/).filter(Boolean);
      if (first === 'net') {
        if (second !== 'on' && second !== 'off') { fail('Usage: /sandbox net on|off'); return; }
        saveUiSettings(root, { sandboxAllowNet: second === 'on' });
        ok(`Sandbox network ${second === 'on' ? 'allowed' : 'blocked'} for sandboxed commands.`);
        return;
      }
      if (first === 'on' || first === 'auto' || first === 'off') {
        if (first !== 'off' && !sandboxAvailable()) {
          fail('bubblewrap (bwrap) is not available on this system — sandboxing cannot be turned on here.');
          return;
        }
        saveUiSettings(root, { sandboxMode: first });
        ok(`Sandbox mode: ${first}.`);
        return;
      }
      if (first) { fail('Usage: /sandbox [on|auto|off] | net [on|off]'); return; }
      const uiSettings = loadUiSettings(root);
      const mode = uiSettings.sandboxMode ?? cfg.mode ?? 'auto';
      const allowNet = uiSettings.sandboxAllowNet ?? cfg.allowNet ?? false;
      const spec = sandboxSpec();
      console.log(`  Sandbox: ${spec.available ? 'available (bubblewrap)' : 'NOT available on this system — auto mode runs with approval + policy checks only'}`);
      console.log(`  Mode: ${mode}  (auto = only risky commands + model-written code are isolated; on = everything; off = never)`);
      console.log(`  Network in sandbox: ${allowNet ? 'allowed' : 'blocked'}`);
      console.log(`  ${spec.filesystem}`);
      console.log(`  ${spec.environment}`);
    },
  },
  batch: {
    usage: '/batch <description>',
    description: 'Run a task as parallel worker units (v2: batch_decompose splits the description into validated units automatically, then batch_run runs them)',
    run: async (ui, arg) => {
      const desc = (arg ?? '').trim();
      if (!desc) {
        info('Usage: /batch <description of the task> — batch_decompose splits it into small independent units and batch_run runs them in parallel, then reports the batch_id. Use batch_status to follow it.');
        return;
      }
      await ui.runOnce(
        `Run this as a parallel batch. First call batch_decompose with the task description: it returns validated units (each with agent_id, task, allowed_paths, success_criteria, budget, dependsOn, verifyCommand) and a rejected list. Then call batch_run with {goal, units} using the returned units, and report the batch_id. If batch_decompose returns no units, say so and do the task directly instead of inventing a split.\n\nTask: ${desc}`,
      );
    },
  },
  memory: {
    usage: '/memory [add|forget|clear|auto on|off] [text]',
    description: 'Long-term notes kept between sessions (shown to the agent in every request)',
    run: async (ui, arg) => {
      const root = ui.agent.guard.root;
      let [sub, ...rest] = (arg ?? '').trim().split(/\s+/);
      let text = rest.join(' ');
      if (sub === 'auto') {
        // Toggle the auto-save: lasting preferences in a request are remembered
        // without asking. Stored per workspace; effective at once, no restart.
        if (text !== 'on' && text !== 'off') {
          info(`Auto-save memory is ${loadUiSettings(root).autoSaveMemory ? 'ON' : 'OFF'}. Use: /memory auto on|off`);
          return;
        }
        saveUiSettings(root, { autoSaveMemory: text === 'on' });
        ok(text === 'on' ? 'Auto-save memory ON: lasting preferences are remembered without asking (never secrets).' : 'Auto-save memory OFF. Manual /memory add still works.');
        return;
      }
      if (!sub && hasTui(ui)) {
        const mem = readMemoryText(root);
        const action = await pick(ui, {
          title: 'Memory',
          subtitle: mem ? `${mem.split('\n').filter(Boolean).length} note(s)` : 'empty',
          items: [
            { value: 'view', label: 'View notes', description: 'read what the agent remembers' },
            { value: 'add', label: 'Add a note', description: 'kept between sessions' },
            { value: 'forget', label: 'Forget a note', description: 'remove notes containing some text' },
            { value: 'clear', label: 'Clear everything', description: 'delete all notes' },
          ],
          filter: false,
        });
        if (!action) return;
        sub = action;
        if (action === 'view') {
          await page(ui, 'Memory', mem ? mem.split('\n') : [dim('Empty. Add a note, or ask the agent to "remember ...".')]);
          return;
        }
        if (action === 'add' || action === 'forget') {
          text = await ask(ui, { title: action === 'add' ? 'Add a note' : 'Forget notes containing', label: 'text', placeholder: action === 'add' ? 'something to remember' : 'part of the note' });
          if (!text) return;
        }
        if (action === 'clear' && !(await yesNo(ui, { title: 'Delete all notes?', danger: true, yesLabel: 'Delete', noLabel: 'Keep' }))) return;
      }
      if (sub === 'add' && text) {
        const r = await addMemory(root, text);
        (r.added ? ok(`Saved: ${r.note}`) : info('Already in memory.'));
      } else if (sub === 'forget' && text) {
        ok(`${await forgetMemory(root, text)} note(s) removed.`);
      } else if (sub === 'clear') {
        await clearMemory(root);
        ok('Memory cleared.');
      } else {
        const mem = readMemoryText(root);
        console.log(mem ? `${mem}\n` : 'Memory is empty. Use: /memory add <text>  (or ask the agent to "remember ...")\n');
      }
    },
  },
  history: {
    usage: '/history [text]',
    description: 'Past runs (all sessions) + this session; with text, check whether a similar task ran before',
    run: async (ui, arg) => {
      const q = String(arg ?? '').trim();
      if (q) {
        const similar = await ui.agent.runHistory?.findSimilar(q).catch(() => null);
        if (similar) ok(`Done before / نُفذت من قبل: "${similar.goal}" — ${similar.status} · ${new Date(similar.at).toISOString().slice(0, 10)} · ${similar.tokens?.total ?? 0} tokens · ${similar.steps ?? 0} steps`);
        else info('No similar past run found / لا يوجد تشغيل سابق مشابه.');
        return;
      }
      const runs = await ui.agent.runHistory?.list(10).catch(() => []);
      if (runs?.length) {
        printPanel('Past runs (all sessions)', [{ rows: runs.map((r) => `${dim(new Date(r.at).toISOString().slice(0, 10))} ${r.status === 'done' ? fg(78)(G.ok) : fg(203)('✗')} ${r.goal} ${dim(`· ${r.tokens?.total ?? 0} tokens · ${r.steps ?? 0} steps`)}`) }], { hint: ui.agent.runHistory.file });
      } else {
        info('No past runs recorded yet / لا توجد تشغيلات سابقة مسجلة.');
      }
      const lines = ui.transcript?.lines({ rtl: ui.ui?.rtl }) ?? [];
      await page(ui, 'History', lines, `${ui.transcript?.size ?? 0} entries · ↑/↓ PgUp/PgDn scroll · q close`);
    },
  },
  last: {
    usage: '/last',
    description: 'Show the full diff / file / command output of the last change',
    run: async (ui) => {
      const lines = ui.lastPreviewLines?.();
      if (!lines) return info('No file change or command yet.');
      await page(ui, 'Last change', lines);
    },
  },
  preview: {
    usage: '/preview [smart|full|off] [lines]',
    description: 'How writes/commands are shown: smart (compact diff, default), full, off',
    run: (ui, arg) => {
      const [mode, n] = String(arg ?? '').split(/\s+/);
      if (!mode) return info(`Preview: ${ui.ui.preview} (${ui.ui.previewLines} lines max)`);
      if (!['smart', 'full', 'off'].includes(mode)) return warn('Use: /preview smart | full | off [lines]');
      ui.ui.preview = mode;
      if (Number(n) > 0) ui.ui.previewLines = Math.min(200, Number(n));
      ok(`Preview: ${mode}${Number(n) > 0 ? ` (${ui.ui.previewLines} lines max)` : ''}`);
    },
  },
  cache: {
    usage: '/cache [clear [files|tools|model]]',
    description: 'Local cache sizes and hit/miss counts; clear them',
    run: (ui, arg) => {
      const [sub, which = 'all'] = String(arg ?? '').split(/\s+/);
      if (sub === 'clear') {
        try {
          ui.agent.cache.clear(which);
        } catch (err) {
          warn(err.message);
          return;
        }
        ok(`Cache cleared: ${which}.`);
        return;
      }
      printCache(ui);
    },
  },
  stats: {
    usage: '/stats',
    description: 'Tokens, provider-cache share, calls, latency and memory for this session',
    run: (ui) => {
      const c = ui.agent.contextInfo();
      console.log(`\n${statusBar({ usage: c.session, context: { tokens: c.tokens, percent: c.tokenPercent }, cache: c.cache, steps: c.session.modelCalls, elapsedMs: c.session.latencyMs })}\n`);
    },
  },
  cost: {
    usage: '/cost',
    description: 'Session token totals and estimated cost (when the model price is known)',
    run: (ui) => {
      const c = ui.agent.sessionCost();
      const t = c.tokens;
      console.log(`Session: ${t.total.toLocaleString('en-US')} tokens (${t.prompt.toLocaleString('en-US')} in · ${t.completion.toLocaleString('en-US')} out${t.cached ? ` · ${t.cached.toLocaleString('en-US')} cached` : ''}) · ${c.tasks} task(s) · model ${c.model}`);
      console.log(c.priced
        ? `Estimated session cost: $${c.usd.toFixed(4)}${c.source ? ` (${c.source})` : ''}`
        : 'Estimated cost: unknown — no confirmed price for this model (add <workspace>/config/pricing.json to price it). / التكلفة غير معروفة');
      const last = ui.agent.lastRunCost;
      if (last) console.log(last.priced ? `Last run: $${last.usd.toFixed(4)}` : 'Last run cost: unknown / تكلفة التشغيل الأخير غير معروفة');
    },
  },
  index: {
    usage: '/index',
    description: 'Scan the workspace (incremental) and show the project overview the agent uses',
    run: async (ui) => {
      const idx = getProjectIndex(ui.agent.guard.root);
      const t = Date.now();
      const scan = await idx.scan();
      const o = idx.overview();
      const ch = scan.changes;
      printPanel('Project index', [
        { rows: [['Files', `${o.files}${o.truncated ? ' (capped)' : ''} · ${o.symbols} definitions · scanned in ${Date.now() - t} ms`], ['Languages', o.languages.slice(0, 6).map((l) => `${l.name} ${dim(l.files)}`).join('  ') || dim('none')], ['Changed', scan.first ? dim('first scan') : `${ch.added.length} added · ${ch.modified.length} modified · ${ch.removed.length} removed`]] },
        { heading: 'Key files', rows: o.important.length ? o.important.slice(0, 12) : [dim('none found')] },
        { heading: 'Entry points', rows: o.entry_points.length ? o.entry_points.slice(0, 8) : [dim('none found')] },
        { heading: 'Most imported', rows: o.most_imported.length ? o.most_imported.slice(0, 6) : [dim('no internal imports')] },
      ], { hint: 'Saved in .puter-agent/index.json · only changed files are re-read next time' });
    },
  },
  audit: {
    usage: '/audit [n]',
    description: 'Recent executed operations and approval decisions (.puter-agent/audit.log)',
    run: async (ui, arg) => {
      const entries = await ui.agent.audit.tail(Number(arg) || 20);
      if (!entries.length) return info('No operations recorded yet.');
      const rows = entries.map((e) => `${dim(e.at.slice(11, 19))} ${e.ok ? fg(78)(G.ok) : fg(203)('✗')} ${e.tool}${e.answer ? ` ${dim(e.answer)}` : ''} ${dim(JSON.stringify(e.args).slice(0, 90))}`);
      printPanel('Audit log', [{ rows }], { hint: ui.agent.audit.file });
    },
  },
  tools: {
    usage: '/tools',
    description: 'List the tools the agent can use',
    run: (ui) => toolsPage(ui),
  },
  health: {
    usage: '/health',
    description: 'Check every tool is defined and its external requirements are present (warning only)',
    run: (ui) => {
      const results = checkTools(ui.agent.registry);
      const s = summarizeHealth(results);
      console.log(`Tool health: ${s.total} tools — ${s.ok} ok, ${s.degraded} degraded, ${s.missing} missing`);
      for (const r of results.filter((r) => r.status !== 'ok')) console.log(`  ${r.status}: ${r.name} — ${r.reason}`);
      if (s.degraded || s.missing) console.log('Degraded or missing tools may fail when used. This is a warning only — nothing is blocked.');
    },
  },
  doctor: {
    usage: '/doctor',
    description: 'Check the whole installation: Node, providers, tools, external programs, fonts, disk, workspace, sandbox, MCP',
    run: (ui) => {
      const result = runDoctor({ workspace: ui.agent.guard.root, registry: ui.agent.registry, settings: ui.agent.settings });
      console.log(formatDoctorReport(result));
    },
  },
  saas: {
    usage: '/saas [new <project-name> [app-name]]',
    description: 'SaaS builder: show the weak-model recipe (scaffold + small verified units), or scaffold a new Django SaaS project',
    run: async (ui, args) => {
      const parts = String(args ?? '').trim().split(/\s+/).filter(Boolean);
      if (parts[0] === 'new') {
        if (!parts[1]) { console.log('Usage: /saas new <project-name> [app-name]  (e.g. /saas new notesapp)'); return; }
        const ctx = { guard: ui.agent.guard, permissions: ui.agent.permissions, settings: ui.agent.settings, changes: [], registry: ui.agent.registry };
        const out = await ui.agent.registry.execute('saas_scaffold', { name: parts[1], app: parts[2] }, ctx);
        if (out.ok) console.log(out.result.summary ?? JSON.stringify(out.result, null, 2));
        else console.log(`Error: ${out.error}`);
        return;
      }
      const file = path.join(BUNDLED_SKILLS_DIR, 'saas-builder', 'SKILL.md');
      try {
        const text = fs.readFileSync(file, 'utf8');
        console.log(text.replace(/^---[\s\S]*?---\n/, ''));
      } catch {
        console.log('saas-builder skill not found. Use: /saas new <project-name>');
      }
    },
  },
  plugins: {
    usage: '/plugins [list|available|install <name>|uninstall <name>|enable <name>|disable <name>]',
    description: 'Plugin marketplace: list, install, uninstall, enable or disable plugins',
    run: async (ui, args) => {
      const [sub, name] = String(args ?? '').trim().split(/\s+/);
      const workspace = ui.agent.guard.root;
      const settings = ui.agent.settings;
      const registry = ui.agent.registry;
      const pluginCmds = (record) => (record.commands ?? []).map((c) => ({ name: c.name, plugin: record.name }));
      switch (sub) {
        case '':
        case 'list': {
          const state = await listInstalled(workspace);
          if (!state.plugins.length) { console.log('No plugins installed. /plugins available shows the registry.'); break; }
          for (const p of state.plugins) {
            console.log(`- ${p.name} ${p.version} ${p.enabled ? 'enabled' : 'disabled'}  permissions: ${p.permissions.join(', ') || 'none'}  — ${p.description}`);
          }
          break;
        }
        case 'available': {
          const dir = resolveRegistryDir(settings);
          const found = await discoverRegistryPlugins(dir);
          if (!found.length) { console.log(`Registry is empty (${dir}).`); break; }
          for (const p of found) {
            console.log(`- ${p.manifest.name} ${p.manifest.version}${p.ok ? '' : `  INVALID: ${p.issues.join('; ')}`}  permissions: ${(p.manifest.permissions ?? []).join(', ') || 'none'}`);
          }
          break;
        }
        case 'install': {
          if (!name) { console.log('Usage: /plugins install <name>'); break; }
          const dir = resolveRegistryDir(settings);
          const found = (await discoverRegistryPlugins(dir)).find((p) => p.manifest.name === name);
          if (!found) { console.log(`No plugin named "${name}" in the registry (${dir}).`); break; }
          const perms = found.manifest.permissions ?? [];
          const ok = await ui.agent.permissions.confirm('pluginManage',
            `Install plugin "${name}" ${found.manifest.version} — ${found.manifest.description}\nPermissions it asks for: ${perms.length ? perms.join(', ') : 'none'}`);
          if (!ok) { console.log('Not approved.'); break; }
          const { record, updated } = await installPlugin({ registryDir: dir, name, workspace, registry, settings });
          console.log(`${updated ? 'Updated' : 'Installed'} ${record.name} ${record.version}.`);
          registerPluginCommands((await loadInstalledPlugins(workspace, registry, settings)).flatMap((p) => p.commands ?? []));
          break;
        }
        case 'uninstall': {
          if (!name) { console.log('Usage: /plugins uninstall <name>'); break; }
          const record = (await listInstalled(workspace)).plugins.find((p) => p.name === name);
          if (!record) { console.log(`No installed plugin named "${name}".`); break; }
          const ok = await ui.agent.permissions.confirm('pluginManage', `Uninstall plugin "${name}" (its files, skill and tools are removed).`);
          if (!ok) { console.log('Not approved.'); break; }
          await uninstallPlugin({ name, workspace, registry });
          unregisterPluginCommands(pluginCmds(record));
          console.log(`Uninstalled ${name}.`);
          break;
        }
        case 'enable':
        case 'disable': {
          if (!name) { console.log(`Usage: /plugins ${sub} <name>`); break; }
          const record = (await listInstalled(workspace)).plugins.find((p) => p.name === name);
          if (!record) { console.log(`No installed plugin named "${name}".`); break; }
          const enabled = sub === 'enable';
          const ok = await ui.agent.permissions.confirm('pluginManage', `${enabled ? 'Enable' : 'Disable'} plugin "${name}".`);
          if (!ok) { console.log('Not approved.'); break; }
          await setPluginEnabled({ name, workspace, enabled, registry });
          if (enabled) registerPluginCommands((await loadInstalledPlugins(workspace, registry, settings)).flatMap((p) => p.commands ?? []));
          else unregisterPluginCommands(pluginCmds(record));
          console.log(`${enabled ? 'Enabled' : 'Disabled'} ${name}.`);
          break;
        }
        default:
          console.log('Usage: /plugins [list|available|install <name>|uninstall <name>|enable <name>|disable <name>]');
      }
    },
  },
  clear: {
    usage: '/clear',
    description: 'Start a fresh conversation',
    run: (ui) => {
      ui.agent.reset();
      ui.transcript?.clear();
      ok('Conversation cleared.');
    },
  },
  exit: {
    usage: '/exit',
    description: 'Quit',
    run: (ui) => ui.rl.close(),
  },
};
COMMANDS.quit = { ...COMMANDS.exit, usage: '/quit', description: 'Quit (same as /exit)', hidden: true };

export async function runCommand(ui, line) {
  const match = line.match(/^\/(\S+)\s*(.*)$/s);
  const name = match?.[1].toLowerCase();
  const command = name && COMMANDS[name];
  if (!command) {
    console.log(color.yellow(`Unknown command ${line.split(/\s/)[0]}. Type /help.\n`));
    return;
  }
  try {
    await command.run(ui, unquote(match[2] ?? ''));
  } catch (err) {
    console.log(color.red(`Command failed: ${err.message}\n`));
  }
}
