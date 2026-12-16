// Declarative tool registry manifest (Phase 1).
//
// What already existed: tools/registry.js (ToolRegistry, code-defined tools with
// validation/caching/audit) and core/planner.js (TOOL_GROUPS + selectTools, which
// plans from the live registry). What was missing: a declarative, inspectable
// registry file — { name, adapter, cmd, inputs, outputs, risk } per tool — so
// planning and auditing can work from a file instead of rescanning code, and so
// a human can see at a glance what each tool does and how risky it is.
//
// This module BUILDS that manifest from the live registry (the code stays the
// single source of truth; the file is a generated snapshot) and VALIDATES a
// manifest file against the live registry, so drift is caught by tests.
//   adapter - the tool family from planner.js TOOL_GROUPS (files, terminal,
//             web, docs, browser, ...); 'core' when it belongs to no group.
//   cmd     - where the tool lives: "<module>#<name>" (tools register their
//             source module via ToolRegistry.registerAll(tools, source)).
//   inputs  - the tool's JSON Schema parameters, verbatim.
//   outputs - the registry contract: every tool returns { ok, result | error }.
//   risk    - low: read-only. high: an approvals.js POLICY_TABLE 'always'
//             action covers the tool (asks every time, even in full access).
//             medium: any other state-changing tool.

import fs from 'node:fs/promises';
import path from 'node:path';
import { TOOL_GROUPS } from './planner.js';
import { POLICY_TABLE } from './approvals.js';

export const MANIFEST_VERSION = 1;
export const RISKS = ['low', 'medium', 'high'];
export const OUTPUT_CONTRACT = 'json { ok: boolean, result?: object, error?: string }';

const GROUP_OF = new Map();
for (const [group, names] of Object.entries(TOOL_GROUPS)) {
  for (const name of names) GROUP_OF.set(name, group);
}

const ALWAYS_TOOLS = new Map(); // tool name -> policy action (level 'always')
const DEFAULT_TOOLS = new Map(); // tool name -> policy action (level 'default')
for (const p of POLICY_TABLE) {
  for (const t of p.tools ?? []) {
    (p.level === 'always' ? ALWAYS_TOOLS : DEFAULT_TOOLS).set(t, p.action);
  }
}

/** Adapter (family) for a tool name, from the planner's tool groups. */
export function adapterOf(name) {
  return GROUP_OF.get(name) ?? 'core';
}

/** Risk level for a tool object { name, readOnly }. */
export function riskOf(tool) {
  if (tool?.readOnly) return 'low';
  if (tool?.name && ALWAYS_TOOLS.has(tool.name)) return 'high';
  return 'medium';
}

/** The approvals policy action covering a tool, or null (used by the UI/monitor). */
export function policyOf(tool) {
  if (!tool?.name) return null;
  return ALWAYS_TOOLS.get(tool.name) ?? DEFAULT_TOOLS.get(tool.name) ?? null;
}

/** One manifest entry for a tool object. */
export function manifestEntry(tool) {
  return {
    name: tool.name,
    adapter: adapterOf(tool.name),
    cmd: `${tool.source ?? 'tools/index.js'}#${tool.name}`,
    description: tool.description,
    inputs: tool.parameters ?? { type: 'object', properties: {} },
    outputs: OUTPUT_CONTRACT,
    risk: riskOf(tool),
    readOnly: Boolean(tool.readOnly),
    policy: policyOf(tool),
  };
}

/** Build the manifest from a live registry (ToolRegistry, or any { list() }). */
export function buildManifest(registry, { generatedAt = new Date().toISOString() } = {}) {
  const list = typeof registry?.list === 'function' ? registry.list() : [];
  const tools = list.map(manifestEntry).sort((a, b) => (a.name < b.name ? -1 : 1));
  return { version: MANIFEST_VERSION, generatedAt, tools };
}

/**
 * Validate a manifest against the live registry. Returns { ok, issues }.
 * Catches a stale registry.json (tool added/removed/renamed, risk changed) and
 * malformed entries. A manifest that fails validation must be regenerated,
 * never hand-edited into agreement.
 */
export function validateManifest(manifest, registry) {
  const issues = [];
  const live = new Map((typeof registry?.list === 'function' ? registry.list() : []).map((t) => [t.name, t]));
  if (!manifest || typeof manifest !== 'object') return { ok: false, issues: ['manifest is not an object'] };
  if (manifest.version !== MANIFEST_VERSION) issues.push(`manifest version ${manifest.version} != ${MANIFEST_VERSION}`);
  if (!Array.isArray(manifest.tools)) return { ok: false, issues: [...issues, 'manifest.tools is not an array'] };
  const seen = new Set();
  for (const entry of manifest.tools) {
    if (!entry || typeof entry.name !== 'string') {
      issues.push('manifest entry without a name');
      continue;
    }
    seen.add(entry.name);
    const tool = live.get(entry.name);
    if (!tool) {
      issues.push(`"${entry.name}" is in the manifest but not in the live registry`);
      continue;
    }
    for (const field of ['adapter', 'cmd', 'inputs', 'outputs', 'risk']) {
      if (entry[field] === undefined) issues.push(`"${entry.name}": missing "${field}"`);
    }
    if (entry.risk && !RISKS.includes(entry.risk)) issues.push(`"${entry.name}": unknown risk "${entry.risk}"`);
    const expected = manifestEntry(tool);
    if (entry.adapter !== expected.adapter) issues.push(`"${entry.name}": adapter "${entry.adapter}" != "${expected.adapter}"`);
    if (entry.risk !== expected.risk) issues.push(`"${entry.name}": risk "${entry.risk}" != "${expected.risk}"`);
    if (entry.cmd !== expected.cmd) issues.push(`"${entry.name}": cmd "${entry.cmd}" != "${expected.cmd}"`);
  }
  for (const name of live.keys()) {
    if (!seen.has(name)) issues.push(`"${name}" is in the live registry but missing from the manifest`);
  }
  return { ok: issues.length === 0, issues };
}

export async function writeManifest(file, manifest) {
  await fs.mkdir(path.dirname(file) || '.', { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

export async function loadManifest(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
