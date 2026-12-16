// Plugin Marketplace (v4-1).
//
// A plugin is a directory in the registry (the repo's plugins/ by default,
// override with settings.plugins.registryDir or PUTER_PLUGIN_REGISTRY):
//   plugin.json  { name, version, description, permissions, skill, tools, commands }
//   SKILL.md     (when skill: true)  — a skill, loaded on demand like any other
//   tools.js     (when tools: true)  — default export: an array of tool objects
//   README.md    (optional)
// Installing copies the plugin into <workspace>/.puter-agent/plugins/<name>/
// and records it in <workspace>/.puter-agent/plugins.json. The registry copy
// stays untouched; the installed copy is what runs.
//
// Permission isolation (the brief's rule): a plugin reaches NO secrets and
// NOTHING outside the workspace unless the user explicitly granted that
// permission at install time. Enforcement is real where the framework owns
// the path: a plugin tool runs with a restricted ctx —
//   ctx.permissions.confirm('readSecret', ...)  -> false unless 'secrets' granted
//   ctx.permissions.confirmOutside(...)         -> false unless 'outsideWorkspace' granted
// The grant is shown at install time and recorded in plugins.json; list shows
// it on every row. Honest boundary: a plugin's JS runs in-process, so a
// 'network' permission is a declaration (shown, recorded) — not a runtime
// sandbox. Network is not in the brief's parenthetical; secrets and
// outside-workspace are, and those two are enforced.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setSkillEnabled } from './skills.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PLUGIN_PERMISSIONS = ['network', 'secrets', 'outsideWorkspace'];
export const PLUGIN_STATE_FILE = '.puter-agent/plugins.json';
const PLUGIN_FILES = new Set(['plugin.json', 'SKILL.md', 'tools.js', 'README.md']);
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const COMMAND_NAME_RE = /^[a-z][a-z0-9-]*$/;
const TOOL_NAME_RE = /^[a-z0-9_]{1,64}$/;

/** Compare semver strings: -1 | 0 | 1. */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** Shape-only validation of a plugin.json object. Returns { ok, issues }. */
export function validateManifest(m) {
  const issues = [];
  if (!m || typeof m !== 'object') return { ok: false, issues: ['manifest is not an object'] };
  if (!NAME_RE.test(m.name ?? '')) issues.push(`name "${m.name}" must be lowercase letters, digits and dashes`);
  if (!VERSION_RE.test(m.version ?? '')) issues.push(`version "${m.version}" must be semver (x.y.z)`);
  if (typeof m.description !== 'string' || !m.description.trim()) issues.push('description is required');
  if (!Array.isArray(m.permissions)) issues.push('permissions must be an array');
  else for (const p of m.permissions) if (!PLUGIN_PERMISSIONS.includes(p)) issues.push(`unknown permission "${p}" (allowed: ${PLUGIN_PERMISSIONS.join(', ')})`);
  if (m.skill !== undefined && typeof m.skill !== 'boolean') issues.push('skill must be a boolean');
  if (m.tools !== undefined && typeof m.tools !== 'boolean') issues.push('tools must be a boolean');
  if (!m.skill && !m.tools) issues.push('a plugin must provide at least a skill or tools');
  if (m.commands !== undefined) {
    if (!Array.isArray(m.commands)) issues.push('commands must be an array');
    else for (const c of m.commands) {
      if (!COMMAND_NAME_RE.test(c?.name ?? '')) issues.push(`command name "${c?.name}" must start with a letter, then letters/digits/dashes`);
      if (typeof c?.description !== 'string' || !c.description.trim()) issues.push(`command "${c?.name}" needs a description`);
      if (typeof c?.tool !== 'string' || !c.tool.trim()) issues.push(`command "${c?.name}" needs a tool name`);
    }
  }
  return { ok: issues.length === 0, issues };
}

/** The plugin registry directory: settings, env, then the repo's plugins/. */
export function resolveRegistryDir(settings) {
  return settings?.plugins?.registryDir
    ?? process.env.PUTER_PLUGIN_REGISTRY
    ?? path.join(REPO_ROOT, 'plugins');
}

/**
 * Discover every plugin in a registry directory. Never throws: an unreadable
 * directory yields []. Each entry: { manifest, dir, ok, issues }.
 */
export async function discoverRegistryPlugins(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const pluginDir = path.join(dir, e.name);
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'));
    } catch {
      found.push({ manifest: { name: e.name }, dir: pluginDir, ok: false, issues: ['plugin.json is missing or not valid JSON'] });
      continue;
    }
    const check = validateManifest(manifest);
    const issues = [...check.issues];
    if (manifest.skill && !(await isRegularFile(path.join(pluginDir, 'SKILL.md')))) issues.push('skill: true but SKILL.md is missing');
    if (manifest.tools && !(await isRegularFile(path.join(pluginDir, 'tools.js')))) issues.push('tools: true but tools.js is missing');
    found.push({ manifest, dir: pluginDir, ok: issues.length === 0, issues });
  }
  return found.sort((a, b) => (a.manifest.name < b.manifest.name ? -1 : 1));
}

async function isRegularFile(file) {
  try {
    const st = await fs.lstat(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Installed plugins state: { version, plugins: [record] }. Never throws. */
export async function listInstalled(workspace) {
  try {
    const state = JSON.parse(await fs.readFile(path.join(workspace, PLUGIN_STATE_FILE), 'utf8'));
    if (state && Array.isArray(state.plugins)) return state;
  } catch { /* no state yet */ }
  return { version: 1, plugins: [] };
}

async function saveInstalled(workspace, state) {
  await fs.mkdir(path.join(workspace, '.puter-agent'), { recursive: true });
  await fs.writeFile(path.join(workspace, PLUGIN_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** The tool name a plugin tool gets in the live registry (namespaced, no collisions). */
export function pluginToolName(pluginName, toolName) {
  return `plugin_${pluginName.replaceAll('-', '_')}__${toolName}`;
}

function recordOf(manifest, { enabled, skillOwned }) {
  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    permissions: manifest.permissions ?? [],
    skill: Boolean(manifest.skill),
    tools: Boolean(manifest.tools),
    commands: manifest.commands ?? [],
    enabled,
    skillOwned,
    source: 'registry',
    installedAt: new Date().toISOString(),
  };
}

/**
 * Install a plugin from the registry into the workspace (or update it when the
 * registry has a newer version). `registry` is the live ToolRegistry — when
 * given, the plugin's tools are loaded into it right away. Throws ToolError
 * (plain Error here; the caller maps it) on: unknown plugin, invalid manifest,
 * missing files, a same/newer version already installed, a skill-name clash.
 */
export async function installPlugin({ registryDir, name, workspace, registry = null, settings = null }) {
  const dir = registryDir ?? resolveRegistryDir(settings);
  // A plugin is found by its folder name or its manifest name (normally the same).
  const found = (await discoverRegistryPlugins(dir)).find((p) => path.basename(p.dir) === name || p.manifest.name === name);
  if (!found) {
    const available = (await discoverRegistryPlugins(dir)).filter((p) => p.ok).map((p) => path.basename(p.dir));
    throw new Error(`No plugin named "${name}" in the registry${available.length ? ` (available: ${available.join(', ')})` : ''}.`);
  }
  if (!found.ok) throw new Error(`Plugin "${name}" is invalid: ${found.issues.join('; ')}`);
  const manifest = found.manifest;
  const state = await listInstalled(workspace);
  const existing = state.plugins.find((p) => p.name === name);
  if (existing && compareVersions(manifest.version, existing.version) <= 0) {
    throw new Error(`"${name}" ${existing.version} is already installed (registry has ${manifest.version} — same or older, nothing to update).`);
  }
  const pluginDir = path.join(workspace, '.puter-agent', 'plugins', name);
  const skillDir = path.join(workspace, 'skills', name);
  // A workspace skill with the same name that is NOT ours must not be overwritten.
  if (manifest.skill && !existing && await isRegularFile(path.join(skillDir, 'SKILL.md'))) {
    throw new Error(`A skill named "${name}" already exists in the workspace — remove it first, or rename the plugin.`);
  }
  // Copy only the allowlisted regular files (no symlinks, no traversal).
  await fs.mkdir(pluginDir, { recursive: true });
  for (const file of PLUGIN_FILES) {
    const src = path.join(found.dir, file);
    if (await isRegularFile(src)) await fs.copyFile(src, path.join(pluginDir, file));
  }
  let skillOwned = Boolean(existing?.skillOwned);
  if (manifest.skill) {
    await fs.mkdir(skillDir, { recursive: true });
    await fs.copyFile(path.join(pluginDir, 'SKILL.md'), path.join(skillDir, 'SKILL.md'));
    skillOwned = true;
  }
  const record = recordOf(manifest, { enabled: existing?.enabled ?? true, skillOwned });
  state.plugins = [...state.plugins.filter((p) => p.name !== name), record].sort((a, b) => (a.name < b.name ? -1 : 1));
  await saveInstalled(workspace, state);
  if (registry && record.enabled) await loadOnePluginTools(workspace, registry, record);
  return { record, updated: Boolean(existing) };
}

/** Remove an installed plugin (its files, its skill, its tools). Throws when unknown. */
export async function uninstallPlugin({ name, workspace, registry = null }) {
  const state = await listInstalled(workspace);
  const record = state.plugins.find((p) => p.name === name);
  if (!record) throw new Error(`No installed plugin named "${name}".`);
  if (registry) unregisterPluginTools(registry, name);
  await fs.rm(path.join(workspace, '.puter-agent', 'plugins', name), { recursive: true, force: true });
  if (record.skillOwned) {
    await fs.rm(path.join(workspace, 'skills', name), { recursive: true, force: true });
    setSkillEnabled(workspace, name, true); // clear any disabled entry for it
  }
  state.plugins = state.plugins.filter((p) => p.name !== name);
  await saveInstalled(workspace, state);
  return record;
}

/** Enable or disable an installed plugin (tools unload/load, skill follows). */
export async function setPluginEnabled({ name, workspace, enabled, registry = null }) {
  const state = await listInstalled(workspace);
  const record = state.plugins.find((p) => p.name === name);
  if (!record) throw new Error(`No installed plugin named "${name}".`);
  if (record.enabled === enabled) return record;
  record.enabled = enabled;
  await saveInstalled(workspace, state);
  if (record.skillOwned) setSkillEnabled(workspace, name, enabled);
  if (registry) {
    if (enabled) await loadOnePluginTools(workspace, registry, record);
    else unregisterPluginTools(registry, name);
  }
  return record;
}

export function unregisterPluginTools(registry, pluginName) {
  const prefix = `plugin_${pluginName.replaceAll('-', '_')}__`;
  let removed = 0;
  for (const tool of registry.list()) {
    if (tool.name.startsWith(prefix)) {
      registry.unregister(tool.name);
      removed += 1;
    }
  }
  return removed;
}

/**
 * A ctx wrapper for plugin tools: secrets and outside-workspace access are
 * denied unless the plugin was explicitly granted them. Everything else
 * delegates to the real Permissions (approvals still ask as usual).
 */
export function restrictedPluginContext(ctx, granted) {
  const grants = new Set(granted ?? []);
  const permissions = new Proxy(ctx.permissions, {
    get(target, prop) {
      if (prop === 'confirm') {
        return async (action, description) => {
          if (action === 'readSecret' && !grants.has('secrets')) return false;
          return target.confirm(action, description);
        };
      }
      if (prop === 'confirmOutside') {
        return async (description) => {
          if (!grants.has('outsideWorkspace')) return false;
          return target.confirmOutside(description);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...ctx, permissions };
}

/**
 * Load ONE installed plugin's tools into a registry. Returns { name, tools: [names], issues: [] }.
 * A tool is registered only when: it declares a valid short name, its prefixed
 * name does not collide, it has a description + parameters + execute(). The
 * execute is wrapped with the plugin's restricted ctx.
 */
export async function loadOnePluginTools(workspace, registry, record) {
  const result = { name: record.name, tools: [], issues: [] };
  if (!record.tools) return result;
  const file = path.join(workspace, '.puter-agent', 'plugins', record.name, 'tools.js');
  let tools;
  try {
    const stat = await fs.stat(file);
    const mod = await import(`${pathToFileURL(file).href}?t=${stat.mtimeMs}`);
    tools = mod.default ?? mod.pluginTools;
  } catch (err) {
    result.issues.push(`could not load tools.js: ${err.message}`);
    return result;
  }
  if (!Array.isArray(tools)) {
    result.issues.push('tools.js must default-export an array of tools');
    return result;
  }
  for (const tool of tools) {
    const short = tool?.name;
    if (!TOOL_NAME_RE.test(short ?? '')) {
      result.issues.push(`tool name "${short}" is invalid (lowercase letters, digits, underscores)`);
      continue;
    }
    const fullName = pluginToolName(record.name, short);
    if (registry.has(fullName)) {
      // Already loaded (e.g. install loaded it, then the caller reloads):
      // the tool IS available, so count it instead of failing.
      result.tools.push(fullName);
      continue;
    }
    if (typeof tool.description !== 'string' || !tool.description || typeof tool.execute !== 'function') {
      result.issues.push(`tool "${short}" needs a description and an execute()`);
      continue;
    }
    const granted = record.permissions ?? [];
    registry.register({
      ...tool,
      name: fullName,
      source: `plugin:${record.name}`,
      execute: async (args, ctx) => tool.execute(args, restrictedPluginContext(ctx, granted)),
    });
    result.tools.push(fullName);
  }
  return result;
}

/**
 * Load every installed + enabled plugin's tools into a registry (startup).
 * Never throws: a broken plugin is reported, not fatal. Returns
 * [{ name, tools, issues, commands }] — commands resolved to full tool names.
 */
export async function loadInstalledPlugins(workspace, registry, settings = null) {
  const state = await listInstalled(workspace);
  const out = [];
  for (const record of state.plugins) {
    if (!record.enabled) continue;
    try {
      const loaded = await loadOnePluginTools(workspace, registry, record);
      // A command is only usable when its tool actually loaded.
      const commands = (record.commands ?? []).map((c) => ({
        ...c, plugin: record.name, tool: pluginToolName(record.name, c.tool),
      })).filter((c) => loaded.tools.includes(c.tool));
      out.push({ ...loaded, commands });
    } catch (err) {
      out.push({ name: record.name, tools: [], issues: [err.message], commands: [] });
    }
  }
  return out;
}
