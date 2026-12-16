// Secrets loading (Phase 1).
//
// Rule: keys live ONLY in config/secrets.json (git-ignored) or in environment
// variables — never in code, never in settings.json, never in a workflow,
// checkpoint, session or log. This module is the one place that reads the
// file, and every value it loads is registered with utils/errors.js
// registerSecret(), so the value is scrubbed out of every AgentError message
// (and utils/redact.js redactSecrets() masks it in logs too).
//
// config/secrets.json shape: { "PUTER_AUTH_TOKEN": "...", "SUBQ_API_KEY": "..." }
// Missing file = no secrets (normal). A malformed file throws: a half-read
// secrets file must fail loudly at startup, not silently run without keys.

import fs from 'node:fs';
import path from 'node:path';
import { registerSecret } from '../utils/errors.js';

export const SECRETS_FILE = 'config/secrets.json';

/** Load secrets from config/secrets.json (if present). Returns the map ({} when absent). */
export function loadSecrets(rootDir, { register = true } = {}) {
  const file = path.join(rootDir, SECRETS_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`Cannot read ${SECRETS_FILE}: ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Cannot parse ${SECRETS_FILE}: ${err.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${SECRETS_FILE} must contain a JSON object of NAME -> value.`);
  }
  const out = {};
  for (const [name, value] of Object.entries(data)) {
    if (typeof value !== 'string' || !value) continue;
    out[name] = value;
    if (register) registerSecret(value);
    // Env wins when both are set; otherwise make the secret available the way
    // the rest of the code already reads keys (process.env).
    if (process.env[name] === undefined) process.env[name] = value;
  }
  return out;
}
