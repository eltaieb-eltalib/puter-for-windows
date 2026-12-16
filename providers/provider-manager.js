import fs from 'node:fs';
import path from 'node:path';
import { PuterProvider } from './puter.js';
import { GeminiProvider, GEMINI_DEFAULT_MODEL } from './gemini.js';
import { OpenAIProvider, OPENAI_DEFAULT_MODEL } from './openai.js';
import { AgentRouterProvider, AGENTROUTER_DEFAULT_MODEL } from './agentrouter.js';
import { CompatibleProvider, PROVIDER_PRESETS } from './compatible.js';
import { AnthropicProvider } from './anthropic.js';

// A provider exposes: name, connect(), listModels(), chat({ model, messages, tools, signal }).
// Adding another backend later means adding one entry here; the agent never imports a provider directly.
const PROVIDERS = {
  puter: (options) => new PuterProvider(options),
  gemini: (options) => new GeminiProvider(options),
  openai: (options) => new OpenAIProvider(options),
  agentrouter: (options) => new AgentRouterProvider(options),
  anthropic: (options) => new AnthropicProvider(options),
  ...Object.fromEntries(Object.entries(PROVIDER_PRESETS).map(([name, preset]) => [name, (options = {}) => {
    const baseURLEnv = BASE_URL_ENV[name];
    const baseURLOverride = baseURLEnv && process.env[baseURLEnv] ? { baseURL: process.env[baseURLEnv] } : {};
    return new CompatibleProvider({ name, ...preset, ...baseURLOverride, ...options });
  }])),
};

// Optional env override for a compatible provider's base URL (read at construction, after .env is loaded).
const BASE_URL_ENV = { anyapi: 'ANYAPI_BASE_URL', gpt2api: 'GPT2API_BASE_URL', opencode: 'OPENCODE_BASE_URL' };

export const PROVIDER_NAMES = Object.keys(PROVIDERS);
const DEFAULT_MODELS = { gemini: GEMINI_DEFAULT_MODEL, openai: OPENAI_DEFAULT_MODEL, agentrouter: AGENTROUTER_DEFAULT_MODEL, ...Object.fromEntries(Object.entries(PROVIDER_PRESETS).map(([name, preset]) => [name, preset.defaultModel])), anthropic: 'claude-sonnet-4-5' };

export function createProvider(name, options = {}) {
  const factory = PROVIDERS[name];
  if (!factory) throw new Error(`Unknown provider "${name}". Available: ${PROVIDER_NAMES.join(', ')}`);
  return factory(options);
}

export function readConnectFile(rootDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(rootDir, 'config', 'connect.json'), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

/**
 * Which provider and model to start with.
 * Provider: AGENT_PROVIDER env > config/connect.json > "puter".
 * Model:    --model flag > connect.json model of that provider > provider default > settings.model.
 */
export function resolveProvider({ rootDir, env = process.env, cliModel, settingsModel }) {
  const connect = readConnectFile(rootDir);
  const wanted = (env.AGENT_PROVIDER || connect.provider || 'puter').toLowerCase();
  const name = PROVIDERS[wanted] ? wanted : 'puter';
  const model = cliModel || connect.models?.[name]?.model || DEFAULT_MODELS[name] || settingsModel;
  return { name, model, cheapModel: cheapModelFor(name), thinking: connect.models?.[name]?.thinking, reasoningMode: connect.models?.[name]?.reasoningMode, unknown: PROVIDERS[wanted] ? null : wanted };
}

/** The provider's cheap model for mechanical steps (e.g. SubQ Snap), or null. Opt-in only — never a default. */
export function cheapModelFor(name) {
  return PROVIDER_PRESETS[name]?.cheapModel ?? null;
}

const KEY_ENV = { gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', agentrouter: 'AGENTROUTER_API_KEY' };

/** Name of the environment variable holding this provider's API key, or null when it needs none (puter, local). */
export function envKeyFor(name) {
  if (['puter', 'ollama', 'lmstudio'].includes(name)) return null;
  return KEY_ENV[name] ?? PROVIDER_PRESETS[name]?.envKey ?? null;
}
