// Plugin Marketplace tools (v4-1): list / install / uninstall / enable-disable.
// Installing shows the plugin's requested permissions in the approval prompt
// and records them — a plugin never gets secrets or outside-workspace access
// unless the user granted it (see core/plugins.js).

import { ToolError } from '../utils/errors.js';
import {
  discoverRegistryPlugins, installPlugin, listInstalled, loadInstalledPlugins,
  resolveRegistryDir, setPluginEnabled, uninstallPlugin,
} from '../core/plugins.js';

async function requireApproval(ctx, action, description) {
  if (!ctx?.permissions) return;
  const ok = await ctx.permissions.confirm(action, description);
  if (!ok) throw new ToolError('Not approved by the user.');
}

const pluginListTool = {
  name: 'plugin_list',
  description: 'List installed plugins (name, version, enabled, granted permissions) and, with available:true, the plugins offered by the trusted registry. Read-only.',
  parameters: {
    type: 'object',
    properties: { available: { type: 'boolean' } },
  },
  readOnly: true,
  async execute({ available }, ctx) {
    const workspace = ctx?.guard?.root;
    if (!workspace) throw new ToolError('No workspace is set.');
    const state = await listInstalled(workspace);
    const installed = state.plugins.map((p) => ({
      name: p.name, version: p.version, enabled: p.enabled,
      permissions: p.permissions, skill: p.skill, tools: p.tools,
      description: p.description,
    }));
    const out = { installed };
    if (available) {
      const dir = resolveRegistryDir(ctx?.settings);
      const found = await discoverRegistryPlugins(dir);
      out.registry = dir;
      out.available = found.map((p) => ({
        name: p.manifest.name, version: p.manifest.version, ok: p.ok,
        permissions: p.manifest.permissions ?? [], skill: Boolean(p.manifest.skill),
        tools: Boolean(p.manifest.tools), description: p.manifest.description,
        issues: p.issues,
      }));
    }
    return out;
  },
};

const pluginInstallTool = {
  name: 'plugin_install',
  description: 'Install a plugin from the trusted registry (or update it when the registry has a newer version). The approval prompt lists the permissions the plugin asks for (network/secrets/outsideWorkspace) — grant them only when the plugin genuinely needs them. A plugin gets no secrets and no outside-workspace access unless granted here.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      registryDir: { type: 'string' },
    },
    required: ['name'],
  },
  async execute({ name, registryDir }, ctx) {
    const workspace = ctx?.guard?.root;
    if (!workspace) throw new ToolError('No workspace is set.');
    if (typeof name !== 'string' || !name.trim()) throw new ToolError('A plugin name is required.');
    const dir = registryDir ?? resolveRegistryDir(ctx?.settings);
    const found = (await discoverRegistryPlugins(dir)).find((p) => p.manifest.name === name);
    if (!found) throw new ToolError(`No plugin named "${name}" in the registry (${dir}).`);
    const perms = found.manifest.permissions ?? [];
    await requireApproval(ctx, 'pluginManage',
      `Install plugin "${name}" ${found.manifest.version} — ${found.manifest.description}\n` +
      `Permissions it asks for: ${perms.length ? perms.join(', ') : 'none'}` +
      `${perms.includes('secrets') ? '\n  secrets: may read files that contain secrets' : ''}` +
      `${perms.includes('outsideWorkspace') ? '\n  outsideWorkspace: may read/write outside the workspace' : ''}`);
    const { record, updated } = await installPlugin({
      registryDir: dir, name, workspace, registry: ctx?.registry ?? null, settings: ctx?.settings,
    });
    return { name: record.name, version: record.version, updated, enabled: record.enabled, permissions: record.permissions };
  },
};

const pluginUninstallTool = {
  name: 'plugin_uninstall',
  description: 'Remove an installed plugin: its files, its skill (when the plugin installed one) and its tools. Asks the user first.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string' } },
    required: ['name'],
  },
  async execute({ name }, ctx) {
    const workspace = ctx?.guard?.root;
    if (!workspace) throw new ToolError('No workspace is set.');
    if (typeof name !== 'string' || !name.trim()) throw new ToolError('A plugin name is required.');
    await requireApproval(ctx, 'pluginManage', `Uninstall plugin "${name}" (its files, skill and tools are removed).`);
    const record = await uninstallPlugin({ name, workspace, registry: ctx?.registry ?? null });
    return { name: record.name, version: record.version, removed: true };
  },
};

const pluginEnableTool = {
  name: 'plugin_enable',
  description: 'Enable or disable an installed plugin. Disabling unloads its tools and its skill until it is enabled again. Asks the user first.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      enabled: { type: 'boolean' },
    },
    required: ['name', 'enabled'],
  },
  async execute({ name, enabled }, ctx) {
    const workspace = ctx?.guard?.root;
    if (!workspace) throw new ToolError('No workspace is set.');
    if (typeof name !== 'string' || !name.trim()) throw new ToolError('A plugin name is required.');
    if (typeof enabled !== 'boolean') throw new ToolError('enabled must be true or false.');
    await requireApproval(ctx, 'pluginManage', `${enabled ? 'Enable' : 'Disable'} plugin "${name}".`);
    const record = await setPluginEnabled({ name, workspace, enabled, registry: ctx?.registry ?? null });
    return { name: record.name, version: record.version, enabled: record.enabled };
  },
};

/** v4-1 Plugin Marketplace tools. */
export const pluginTools = [pluginListTool, pluginInstallTool, pluginUninstallTool, pluginEnableTool];

// Re-exported for the /plugins slash command and startup loading.
export { loadInstalledPlugins };
