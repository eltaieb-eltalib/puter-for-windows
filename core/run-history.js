// Persistent run history: one JSON object per line in <workspace>/.puter-agent/runs.jsonl.
// Written once per agent run (see Agent.run), read across sessions so a repeated request
// can be recognised ("done before") and past runs can be browsed (/history, /api/history).
// Recording never breaks a run: every write failure is swallowed silently.

import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_RUNS = 200;

// --- Arabic-aware normalisation for similarity matching ---
// Unify alef forms, teh marbuta and alef maksura, strip diacritics and tatweel, drop
// punctuation. "أريد تقريراً عن المبيعات" and "تقرير المبيعات الشهرية" then share keywords.
const ARABIC_ALEF = /[أإآٱ]/g;
const DIACRITICS = /[\u064B-\u0652\u0670]/g;

export function normalizeGoal(text) {
  return String(text ?? '')
    .replace(DIACRITICS, '')
    .replace(/\u0640/g, '') // tatweel
    .replace(ARABIC_ALEF, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  // Arabic function words
  'من', 'في', 'على', 'الى', 'إلى', 'ان', 'أن', 'ما', 'هل', 'هذا', 'هذه', 'ذلك', 'تلك',
  'كان', 'يكون', 'كانت', 'مع', 'عن', 'بعد', 'قبل', 'عند', 'بين', 'غير', 'كل', 'اي', 'أي',
  'لا', 'لم', 'لن', 'ثم', 'او', 'أو', 'هو', 'هي', 'هم', 'نحن', 'انت', 'أنت', 'كما', 'لكن',
  'قد', 'اذا', 'إذا', 'حتى', 'دون', 'نحو', 'منذ', 'حيث', 'الذي', 'التي', 'الذين', 'اما', 'أما',
  'لي', 'لك', 'لها', 'له', 'فيه', 'فيها', 'عليه', 'عليها', 'إنه', 'انه',
  // English function words
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'what', 'when', 'where', 'how',
  'can', 'you', 'please', 'your', 'are', 'was', 'were', 'have', 'has', 'had', 'will',
  'would', 'should', 'could', 'not', 'but', 'all', 'any', 'one', 'the', 'into', 'over',
  'to', 'of', 'in', 'on', 'is', 'it', 'do', 'go', 'my', 'we', 'us', 'or', 'an', 'as',
  'at', 'by', 'be', 'if', 'so', 'no', 'up', 'am',
]);

export function goalKeywords(text) {
  const words = normalizeGoal(text).split(' ').filter(Boolean);
  return [...new Set(words.filter((w) => w.length >= 2 && !STOPWORDS.has(w)).map(stemKeyword))];
}

// Light Arabic stemming for keyword matching only (stored goals are untouched):
// strip the definite article and common trailing letters, so المبيعات matches مبيعات,
// تقريرا matches تقرير, and الشهرية matches الشهر.
function stemKeyword(w) {
  let s = w;
  if (s.length > 4 && s.startsWith('ال')) s = s.slice(2);
  if (s.length > 3 && s.endsWith('ا')) s = s.slice(0, -1);
  if (s.length > 3 && s.endsWith('ه')) s = s.slice(0, -1);
  if (s.length > 3 && s.endsWith('ي')) s = s.slice(0, -1);
  return s;
}

/** Jaccard similarity of the two goals' keyword sets (0 when fewer than 2 shared words). */
export function similarityScore(a, b) {
  const ka = new Set(goalKeywords(a));
  const kb = new Set(goalKeywords(b));
  if (!ka.size || !kb.size) return 0;
  let shared = 0;
  for (const w of ka) if (kb.has(w)) shared++;
  if (shared < 2) return 0;
  return shared / (ka.size + kb.size - shared);
}

export class RunHistory {
  #chain = Promise.resolve();

  constructor(workspace, { max = MAX_RUNS } = {}) {
    this.file = path.join(workspace, '.puter-agent', 'runs.jsonl');
    this.max = max;
  }

  /**
   * Append one run record. run: { id, at, goal, kind, complexity, status, steps,
   * tools, tokens: { prompt, completion, total }, ms, filesChanged }.
   * Rotates to the newest `max` records. Never throws.
   */
  record(run) {
    const line = JSON.stringify({ ...run, at: run.at ?? new Date().toISOString() });
    this.#chain = this.#chain
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        let lines = [];
        try {
          lines = (await fs.readFile(this.file, 'utf8')).split('\n').filter(Boolean);
        } catch {
          lines = [];
        }
        lines.push(line);
        if (lines.length > this.max) lines = lines.slice(-this.max);
        await fs.writeFile(this.file, `${lines.join('\n')}\n`, 'utf8');
      })
      .catch(() => {});
    return this.#chain;
  }

  /** Most recent `n` runs, newest first. With `sessionId`, only that session's runs. */
  async list(n = 20, { sessionId } = {}) {
    await this.#chain;
    try {
      const text = await fs.readFile(this.file, 'utf8');
      const runs = text
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .filter((r) => sessionId === undefined || r.sessionId === sessionId);
      return runs.slice(-n).reverse();
    } catch {
      return [];
    }
  }

  /**
   * Closest earlier SUCCESSFUL run (status 'done') to this goal, or null.
   * Advisory only — the caller still runs the task.
   */
  async findSimilar(goal, { threshold = 0.25 } = {}) {
    if (!String(goal ?? '').trim()) return null;
    const runs = await this.list(this.max);
    let best = null;
    let bestScore = 0;
    for (const run of runs) {
      if (run.status !== 'done' || !run.goal) continue;
      const score = similarityScore(goal, run.goal);
      if (score >= threshold && score > bestScore) {
        best = run;
        bestScore = score;
      }
    }
    return best ? { ...best, score: bestScore } : null;
  }
}
