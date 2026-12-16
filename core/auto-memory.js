// Auto Memory: after a successful run, lasting facts the user stated in the
// request itself — a preference, a decision, a standing rule — are remembered
// WITHOUT asking (user order: the agent should remember on its own; the old
// "only when the user says remember" rule is gone for these). Extraction is
// rule-based, never a model call (zero tokens, deterministic), and never
// stores secrets: anything that looks like a key, token, password or private
// key is dropped, not redacted.
//
// What is saved: one short sentence from the user's own words. What is NOT
// saved: task details ("fix the login bug"), temporary instructions, and
// anything secret-bearing. Management is the same as manual memory:
// /memory lists, forgets and clears everything, auto-saved or not.

import { addMemory } from './memory.js';

// Durability signals (English + Arabic): the sentence states something that
// holds beyond this one task.
const DURABLE = [
  /\bremember\b/i,
  /تذكّر|تذكر|احفظ/,
  /\balways\b/i,
  /دائماً|دايماً|دائما|دايما/,
  /\bnever\b/i,
  /أبداً|ابدا/,
  /\bprefer\b/i,
  /أفضّل|أفضل|افضل|أحب|بحب/,
  /\bfrom now on\b/i,
  /من الآن|من دلوقتي|من هسّا|من هسي/,
  /قررنا|اخترنا|اتفقنا|decided|we chose|we agreed|let'?s use|سنستخدم|هنستخدم|use .* instead/i,
  /\bdon'?t\b[^.]{0,40}\b(use|do|ask|show)\b/i,
  /لا (تستخدم|تفعل|تسأل|تعمل|تعرض)/,
];

// Verbs of a one-off task: a sentence with one of these is a task detail,
// not a durable fact — unless it also carries always/never/prefer (a standing
// rule about HOW tasks are done, e.g. "always run the tests first").
const TASK_VERB = /\b(fix|build|create|run|test|write|delete|install|send|open|check|find|make|deploy)\b|اعمل|اكتب|صلّح|صلح|شغّل|شغل|احذف|ثبّت|ابعت|افتح|دور على|جيب/i;
const STANDING_RULE = /\balways\b|دائماً|دايماً|دائما|دايما|\bnever\b|أبداً|ابدا|\bprefer\b|أفضّل|أفضل|افضل|أحب|بحب/i;

const MAX_PER_RUN = 3;
const MIN_LEN = 10;

function sentencesOf(text) {
  return String(text ?? '')
    .split(/[\n.!؟?]+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= MIN_LEN);
}

/** Durable sentences from the user's request, or [] when there are none. */
export function extractAutoMemories(userText) {
  const out = [];
  for (const s of sentencesOf(userText)) {
    if (!DURABLE.some((re) => re.test(s))) continue;
    if (TASK_VERB.test(s) && !STANDING_RULE.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= MAX_PER_RUN) break;
  }
  return out;
}

// Anything secret-bearing: the whole note is dropped, never stored redacted.
const SECRET_PATTERNS = [
  /(api[_-]?key|apikey|secret|token|passwd|password|pwd|auth)\s*[:=]\s*\S+/i,
  /\bBearer\s+\S+/i,
  /-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY|OPENSSH PRIVATE KEY|ENCRYPTED PRIVATE KEY)-----/,
  /\b(sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{10,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{8,}|hf_[A-Za-z0-9]{10,})\b/,
  /:\/\/[^:\s]+:[^@\s]+@/, // URL with embedded credentials
  /\b[0-9a-f]{32,}\b/i, // long hex blob (hash / key material)
  /\b[A-Za-z0-9+/=]{40,}\b/, // long base64-ish blob
];

/** The note when it is safe to store, or null when it looks secret-bearing. */
export function scrubSecrets(note) {
  const text = String(note ?? '').trim();
  if (!text) return null;
  if (SECRET_PATTERNS.some((re) => re.test(text))) return null;
  return text;
}

/**
 * After a successful run: extract durable sentences from the request and
 * save the safe ones. Never throws, never asks, never holds the run open.
 * Returns { added: [notes saved] }.
 */
export async function maybeAutoSaveMemory(workspace, { userText, enabled = true } = {}) {
  if (!enabled) return { added: [] };
  const added = [];
  try {
    for (const note of extractAutoMemories(userText)) {
      const clean = scrubSecrets(note);
      if (!clean) continue;
      const res = await addMemory(workspace, clean);
      if (res.added) added.push(res.note);
    }
  } catch {
    /* auto-save never breaks the finished run */
  }
  return { added };
}
