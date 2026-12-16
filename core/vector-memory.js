// Vector Memory: optional semantic recall over the rule-based Auto Memory
// (core/auto-memory.js + core/memory.js).
//
// The rule-based memory stays the default: zero tokens, deterministic, and it
// is the only thing that ever WRITES a note. This layer only ADDS recall by
// meaning: a note's embedding is stored next to its text, and at the start of
// a run the notes closest in meaning to the request are offered to the model
// alongside the existing keyword-based recall. It never replaces it.
//
// Embedding source (settings.memory.vector.source, default 'provider'):
// the configured provider's OpenAI-compatible /v1/embeddings endpoint;
// no embeddings endpoint is ever called without a key the user
// configured. With no usable source the feature stays dormant, says so
// plainly, and memory behaves exactly as before. (178 removed the local
// ONNX embedder entirely — no in-process model, no @huggingface/
// transformers, no .npmrc skip line — so 'provider' is the only source.)
//
// Storage is deliberately boring: one JSON file
// (<workspace>/.puter-agent/vector-memory.json) with cosine similarity
// computed in memory — no native dependency, no LanceDB, no server. The
// note count is small (a few hundred at most), so a scan is instant.
//
// Rules that must never bend:
//   - a secret-bearing note is dropped whole (same scrub as Auto Memory) —
//     it is never embedded and never stored;
//   - embedding happens only when a note is WRITTEN, never at recall time
//     except for the one query embedding per run;
//   - recall only returns notes that are still in memory.md (a forgotten
//     note disappears from recall; stale vectors are pruned on sight);
//   - vectors are tagged with the embedding model that produced them; a
//     model change discards the old vectors instead of comparing across
//     different vector spaces.

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { readMemoryText } from './memory.js';
import { scrubSecrets } from './auto-memory.js';

export const VECTOR_DIR = '.puter-agent';
export const VECTOR_FILE = 'vector-memory.json';
export const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small'; // provider source
export const DEFAULT_TOP_K = 3;
export const DEFAULT_MIN_SIMILARITY = 0.5;
export const DEFAULT_MAX_ENTRIES = 500;

/** Effective vector settings: every field has a default, so a partial block works. */
export function vectorSettings(settings) {
  const v = settings?.memory?.vector ?? {};
  // 'provider' (the only source since 178): the configured provider's
  // /v1/embeddings endpoint. A legacy 'local' value is treated as unset.
  const source = 'provider';
  const configured = typeof v.embeddingModel === 'string' ? v.embeddingModel.trim() : '';
  const model = configured || DEFAULT_EMBEDDING_MODEL;
  return {
    enabled: v.enabled !== false,
    source,
    model,
    topK: Number.isFinite(Number(v.topK)) && Number(v.topK) > 0 ? Math.floor(Number(v.topK)) : DEFAULT_TOP_K,
    minSimilarity: Number.isFinite(Number(v.minSimilarity)) ? Math.min(1, Math.max(0, Number(v.minSimilarity))) : DEFAULT_MIN_SIMILARITY,
    maxEntries: Number.isFinite(Number(v.maxEntries)) && Number(v.maxEntries) > 0 ? Math.floor(Number(v.maxEntries)) : DEFAULT_MAX_ENTRIES,
  };
}

/**
 * Is vector recall usable?
 *   { status: 'ready', source, embed, model } — embed is (texts) => Promise<number[][]>
 *   { status: 'disabled', reason }            — settings.memory.vector.enabled === false
 *   { status: 'unavailable', reason }         — no usable embedding source
 */
export function resolveVectorEmbedder(provider, settings, workspace) {
  const v = vectorSettings(settings);
  if (!v.enabled) {
    return { status: 'disabled', reason: 'Vector memory is off (settings.memory.vector.enabled is false). / الذاكرة الشعاعية متوقفة من الإعدادات.' };
  }
  if (provider && typeof provider.embed === 'function') {
    return {
      status: 'ready',
      source: 'provider',
      model: v.model,
      embed: (texts) => provider.embed(texts, { model: v.model }),
    };
  }
  return {
    status: 'unavailable',
    reason: `Vector memory is dormant: the current provider (${provider?.name ?? 'none'}) has no embeddings endpoint. Configure an OpenAI-compatible provider with /v1/embeddings and a key — memory keeps working exactly as before. / الذاكرة الشعاعية خاملة: المزوّد الحالي لا يوفّر تضمينات — هيّئ مزوّداً متوافقاً مع OpenAI. الذاكرة العادية تعمل كما هي.`,
  };
}

/** Cosine similarity of two vectors (0 when either is empty or zero-length). */
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export const vectorPath = (workspace) => path.join(workspace, VECTOR_DIR, VECTOR_FILE);

/** The notes currently in memory.md, without the "- [date] " prefix. */
export function memoryNotes(workspace) {
  return readMemoryText(workspace)
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/^-\s*\[[^\]]*\]\s*/, '').trim())
    .filter(Boolean);
}

function validEntry(e) {
  return e && typeof e.text === 'string' && e.text && Array.isArray(e.vector) && e.vector.length && e.vector.every((n) => Number.isFinite(n));
}

/** Read the store; a model change (or a corrupt file) yields an empty store. */
export function loadVectorStore(workspace, model) {
  try {
    const raw = JSON.parse(fsSync.readFileSync(vectorPath(workspace), 'utf8'));
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return { version: 1, model, entries: [] };
    if (model != null && raw.model !== model) return { version: 1, model: model ?? raw.model, entries: [] }; // stale vector space: never compare across models
    return { version: 1, model, entries: raw.entries.filter(validEntry) };
  } catch {
    return { version: 1, model, entries: [] };
  }
}

export async function saveVectorStore(workspace, store) {
  const file = vectorPath(workspace);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

/**
 * Embed + store notes (one embeddings call for the whole batch).
 * Secret-bearing notes are dropped whole, duplicates already stored are
 * skipped. Returns { indexed: [notes stored], skipped: [{ note, reason }] }.
 * Throws only when the embeddings call itself fails — callers treat that as
 * best-effort and never break the run.
 */
export async function indexNotes(workspace, notes, embedder, { model = DEFAULT_EMBEDDING_MODEL, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const store = loadVectorStore(workspace, model);
  const have = new Set(store.entries.map((e) => e.text));
  const skipped = [];
  const fresh = [];
  for (const note of notes ?? []) {
    const clean = scrubSecrets(note);
    if (!clean) {
      skipped.push({ note: String(note ?? ''), reason: 'secret-bearing — dropped whole, never embedded' });
      continue;
    }
    if (have.has(clean)) {
      skipped.push({ note: clean, reason: 'already indexed' });
      continue;
    }
    fresh.push(clean);
  }
  if (!fresh.length) return { indexed: [], skipped };
  const vectors = await embedder(fresh);
  if (!Array.isArray(vectors) || vectors.length !== fresh.length) throw new Error('Embeddings call did not return one vector per note.');
  for (let i = 0; i < fresh.length; i++) {
    if (!Array.isArray(vectors[i]) || !vectors[i].length) throw new Error('Embeddings call returned an empty vector.');
    store.entries.push({ text: fresh[i], vector: vectors[i], at: new Date().toISOString().slice(0, 10) });
  }
  const kept = store.entries.length > maxEntries ? store.entries.slice(-maxEntries) : store.entries;
  await saveVectorStore(workspace, { version: 1, model, entries: kept });
  return { indexed: fresh, skipped };
}

/** Single-note convenience wrapper around indexNotes. */
export async function indexNote(workspace, note, embedder, opts = {}) {
  return indexNotes(workspace, [note], embedder, opts);
}

/** Drop stored vectors for the given note texts (e.g. after memory_forget). */
export async function removeVectorNotes(workspace, texts) {
  const gone = new Set((texts ?? []).map((t) => String(t).trim()).filter(Boolean));
  if (!gone.size) return 0;
  const store = loadVectorStore(workspace, null); // model unknown here: keep entries regardless of model tag
  const before = store.entries.length;
  const kept = store.entries.filter((e) => !gone.has(e.text));
  if (kept.length !== before) await saveVectorStore(workspace, { version: 1, model: store.model ?? DEFAULT_EMBEDDING_MODEL, entries: kept });
  return before - kept.length;
}

/**
 * Notes closest in meaning to `query`, restricted to notes still in memory.md.
 * Stale vectors (notes no longer in memory.md) are pruned from the store on
 * sight. Returns [{ note, score }] sorted best first, at most topK, all with
 * score >= minSimilarity. Never throws for a missing store — returns [].
 */
export async function recallVector(workspace, query, embedder, { model = DEFAULT_EMBEDDING_MODEL, topK = DEFAULT_TOP_K, minSimilarity = DEFAULT_MIN_SIMILARITY } = {}) {
  const text = String(query ?? '').trim();
  if (!text) return [];
  const store = loadVectorStore(workspace, model);
  if (!store.entries.length) return [];
  const live = new Set(memoryNotes(workspace));
  const stale = store.entries.filter((e) => !live.has(e.text));
  let entries = store.entries.filter((e) => live.has(e.text));
  if (stale.length) {
    try {
      await saveVectorStore(workspace, { version: 1, model, entries });
    } catch {
      /* pruning is best effort */
    }
  }
  if (!entries.length) return [];
  const [qvec] = await embedder([text]);
  if (!Array.isArray(qvec) || !qvec.length) return [];
  return entries
    .map((e) => ({ note: e.text, score: cosineSimilarity(qvec, e.vector) }))
    .filter((h) => h.score >= minSimilarity)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}
