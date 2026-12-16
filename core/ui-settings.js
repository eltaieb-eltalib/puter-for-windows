import fs from 'node:fs';
import path from 'node:path';

// Workspace UI settings: what the user picks in the web Settings window
// (gear icon in the sidebar) — the default mode, the default model, and whether
// successful runs are auto-saved as reusable workflows.
// Stored per workspace in `<workspace>/.puter-agent/settings.json` so the choice
// follows the project, survives server restarts, and never touches the app's own
// config/settings.json. Missing/corrupt file = no saved defaults, never a crash.
// Only these settings live here; permission rules live in permissions.json.
//
// Auto-save (default ON): after a successful, verified run the agent saves it as
// a reusable workflow by itself — no question is ever asked (user order 2026-12-08,
// revoking the old "save only on an explicit yes" rule). Turning it off in the
// Settings window stops all auto-saving; the agent re-reads this file on every
// run, so the change applies at once with no restart.
//
// Auto Memory (default ON): lasting preferences/decisions in a request are
// remembered the same way, without asking (see core/auto-memory.js). Turning
// it off stops auto-saving; manual /memory add still works.
//
// Sandbox (default auto): risky commands run isolated in a bubblewrap
// sandbox (see core/sandbox.js). sandboxMode 'off' | 'auto' | 'on';
// sandboxAllowNet lets sandboxed commands reach the network (default
// false; only the user enables it).
export const UI_SETTINGS_FILE = '.puter-agent/settings.json';
export const UI_MODES = ['plan', 'ask', 'auto'];

/** The saved defaults ({ defaultMode, defaultModel, autoSaveWorkflows, autoSaveMemory }; null = not set). */
export function loadUiSettings(workspaceRoot) {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(path.join(workspaceRoot, UI_SETTINGS_FILE), 'utf8')); } catch { /* no saved settings yet */ }
  return {
    defaultMode: UI_MODES.includes(data?.defaultMode) ? data.defaultMode : null,
    defaultModel: typeof data?.defaultModel === 'string' && data.defaultModel.trim().length > 0 && data.defaultModel.trim().length <= 200
      ? data.defaultModel.trim()
      : null,
    // Missing file / missing key / any non-false value = auto-save ON (the default).
    autoSaveWorkflows: data?.autoSaveWorkflows === false ? false : true,
    autoSaveMemory: data?.autoSaveMemory === false ? false : true,
    sandboxMode: ['off', 'auto', 'on'].includes(data?.sandboxMode) ? data.sandboxMode : null,
    sandboxAllowNet: typeof data?.sandboxAllowNet === 'boolean' ? data.sandboxAllowNet : null,
  };
}

function validatePatch(patch) {
  const out = {};
  if (Object.prototype.hasOwnProperty.call(patch, 'defaultMode')) {
    if (patch.defaultMode !== null && !UI_MODES.includes(patch.defaultMode)) {
      throw new Error(`Unknown default mode "${patch.defaultMode}". Use: ${UI_MODES.join(', ')}.`);
    }
    out.defaultMode = patch.defaultMode;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'defaultModel')) {
    if (patch.defaultModel !== null && (typeof patch.defaultModel !== 'string' || !patch.defaultModel.trim() || patch.defaultModel.trim().length > 200)) {
      throw new Error('defaultModel must be a non-empty model id (max 200 characters) or null.');
    }
    out.defaultModel = patch.defaultModel === null ? null : patch.defaultModel.trim();
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'autoSaveWorkflows')) {
    if (typeof patch.autoSaveWorkflows !== 'boolean') {
      throw new Error('autoSaveWorkflows must be a boolean.');
    }
    out.autoSaveWorkflows = patch.autoSaveWorkflows;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'autoSaveMemory')) {
    if (typeof patch.autoSaveMemory !== 'boolean') {
      throw new Error('autoSaveMemory must be a boolean.');
    }
    out.autoSaveMemory = patch.autoSaveMemory;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sandboxMode')) {
    if (patch.sandboxMode !== null && !['off', 'auto', 'on'].includes(patch.sandboxMode)) {
      throw new Error('sandboxMode must be off, auto, or on.');
    }
    out.sandboxMode = patch.sandboxMode;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sandboxAllowNet')) {
    if (typeof patch.sandboxAllowNet !== 'boolean') {
      throw new Error('sandboxAllowNet must be a boolean.');
    }
    out.sandboxAllowNet = patch.sandboxAllowNet;
  }
  return out;
}

/** Merge a validated patch into the saved defaults and persist them. */
export function saveUiSettings(workspaceRoot, patch = {}) {
  const next = { ...loadUiSettings(workspaceRoot), ...validatePatch(patch) };
  fs.mkdirSync(path.join(workspaceRoot, '.puter-agent'), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, UI_SETTINGS_FILE), JSON.stringify({ version: 1, ...next }, null, 2));
  return next;
}
