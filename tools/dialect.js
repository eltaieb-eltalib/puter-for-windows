// (188) His personal Sudanese-dialect dictionary as a lookup tool.
//
// The full dictionary (data/sudanese-dictionary.json, 274 entries) was
// extracted from his own WhatsApp messages — every entry carries the meaning
// plus a verbatim example he actually wrote. It is NOT injected into the
// prompt (that would cost tokens on every message and slow him down — his
// explicit constraint). A compact cheat-sheet rides in the Telegram prompt
// (TELEGRAM_DIALECT_NOTE) instead, and this tool exists for the one case the
// cheat-sheet can't cover: an inbound word the model can't parse. The
// Telegram note tells the model to call this instead of asking him what a
// word means.
//
// Test seam: ctx.dictPath overrides the dictionary file location.
// (192) Also serves other Arabic dialects from data/dialects (Lahga, CC BY-SA).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../utils/errors.js';

const DEFAULT_DICT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'sudanese-dictionary.json');

let cache = null; // { path, learned, index: Map<normalizedWord, entry[]> }

// (195) Learned entries + unknown-words log live in the runtime state dir
// (.puter-agent), not in the repo, so a redeploy (which replaces repo files)
// never wipes what he taught the bot. Test seams: ctx.learnedPath, ctx.unknownPath.
const stateDir = (ctx) => (ctx?.guard?.root ? path.join(ctx.guard.root, '.puter-agent') : null);
const learnedPathOf = (ctx) => ctx?.learnedPath ?? (stateDir(ctx) ? path.join(stateDir(ctx), 'learned-sudanese.json') : null);
const unknownPathOf = (ctx) => ctx?.unknownPath ?? (stateDir(ctx) ? path.join(stateDir(ctx), 'unknown-words.jsonl') : null);
const readLearned = (lp) => {
  try { return lp ? (JSON.parse(fs.readFileSync(lp, 'utf8')).vocabulary ?? []) : []; } catch { return []; }
};

/** Light Arabic normalization: diacritics off, alef/ya/teh-marbuta unified. */
export const normalizeDialectWord = (w) =>
  String(w ?? '')
    .trim()
    .replace(/[ً-ْٰ]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي');

/** Lookup keys for a word: itself, then with common proclitics stripped. */
const lookupKeys = (w) => {
  const n = normalizeDialectWord(w);
  const keys = [n];
  for (const re of [/^ال/, /^وال/, /^بال/, /^لل/, /^[وفبل]/]) {
    if (re.test(n) && n.length > 3) keys.push(n.replace(re, ''));
  }
  return [...new Set(keys)];
};

const loadIndex = (dictPath, learnedPath = null) => {
  if (cache && cache.path === dictPath && cache.learned === learnedPath) return cache.index;
  const raw = JSON.parse(fs.readFileSync(dictPath, 'utf8'));
  raw.vocabulary = [...(raw.vocabulary ?? []), ...readLearned(learnedPath)]; // learned entries behave exactly like his own
  const index = new Map();
  const add = (key, entry) => {
    const k = normalizeDialectWord(key);
    if (!k) return;
    if (!index.has(k)) index.set(k, []);
    if (!index.get(k).includes(entry)) index.get(k).push(entry);
  };
  for (const e of raw.vocabulary ?? []) {
    add(e.local_word, e);
    if (e.normalized_form) add(e.normalized_form, e);
    for (const v of e.variants ?? []) add(v, e);
  }
  cache = { path: dictPath, learned: learnedPath, index };
  return index;
};

const compact = (e) => ({
  word: e.local_word,
  part_of_speech: e.part_of_speech,
  meaning_ar: e.meaning_ar,
  english: e.english_equivalents,
  context: e.contextual_meaning,
  example: e.examples?.[0] ? `${e.examples[0].local} = ${e.examples[0].english}` : undefined,
  variants: e.variants?.length ? e.variants : undefined,
  notes: e.notes || undefined,
});

// (192) Other dialects: compact per-dialect files built from Lahga
// (CC BY-SA 4.0, see data/dialects/LICENSE-LAHGA.md). HIS Sudanese dictionary
// (above) is authoritative and never merged into: for Sudanese, his entries
// are answered first and Lahga's Sudanese file is only consulted for words he
// has no entry for (merged at load time, his entries win any conflict; his
// file is never modified). Files load lazily, one at a time. Test seam: ctx.dialectsDir.
const DEFAULT_DIALECTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'dialects');
const lahgaCache = new Map(); // dir -> { list: [{slug,name,group}], files: Map<slug, {forms, meanings}> }

const lahgaState = (dir) => {
  if (!lahgaCache.has(dir)) {
    const list = [];
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        const slug = f.slice(0, -5);
        let head = {};
        try { head = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).metadata ?? {}; } catch { continue; }
        list.push({ slug, name: head.dialect_name, group: head.dialect_group ?? slug });
      }
    } catch { /* no dir: no extra dialects */ }
    lahgaCache.set(dir, { list, files: new Map() });
  }
  return lahgaCache.get(dir);
};

const buildFile = (raw) => {
  const forms = new Map();
  const meanings = new Map();
  const push = (m, k, e) => { if (k) { if (!m.has(k)) m.set(k, []); m.get(k).push(e); } };
  for (const e of raw.vocabulary ?? []) {
    push(forms, normalizeDialectWord(e.local_word), e);
    push(meanings, normalizeDialectWord(e.meaning_ar), e);
  }
  return { forms, meanings, name: raw.metadata?.dialect_name };
};

const lahgaFile = (dir, slug) => {
  const st = lahgaState(dir);
  if (!st.files.has(slug)) {
    st.files.set(slug, buildFile(JSON.parse(fs.readFileSync(path.join(dir, `${slug}.json`), 'utf8'))));
  }
  return st.files.get(slug);
};

/**
 * (192) Build every dialect's hash index ONCE, in the background right after
 * startup: async reads, one file per macrotask, so the event loop (and any
 * reply in flight) never waits on it. Lookups are then O(1) Map hits; a lookup
 * that beats the warm-up just loads its own file synchronously. Nothing from
 * these files is ever put in a prompt or message. Returns a promise (tests await it).
 */
export async function warmDialects(dir = DEFAULT_DIALECTS_DIR) {
  const st = lahgaState(dir);
  for (const d of st.list) {
    if (st.files.has(d.slug)) continue;
    try {
      const raw = JSON.parse(await fs.promises.readFile(path.join(dir, `${d.slug}.json`), 'utf8'));
      if (!st.files.has(d.slug)) st.files.set(d.slug, buildFile(raw));
    } catch { /* unreadable file: lookups skip it */ }
    await new Promise((r) => setImmediate(r)); // yield to replies between files
  }
  return st.files.size;
}
if (!process.env.PUTER_NO_DIALECT_WARMUP) setTimeout(() => { warmDialects().catch(() => {}); }, 2000).unref();

/** Slugs matching a user-supplied dialect (slug, Arabic name, or group incl. children). */
const matchDialects = (dir, wanted) => {
  const w = normalizeDialectWord(wanted).toLowerCase();
  return lahgaState(dir).list.filter(
    (d) => d.slug === w || normalizeDialectWord(d.name ?? '') === w || d.group === w || normalizeDialectWord(d.name ?? '').replace(/^ال/, '') === w.replace(/^ال/, ''),
  );
};

const compactLahga = (e, slug) => ({
  dialect: slug,
  word: e.local_word,
  meaning_ar: e.meaning_ar,
  context: e.contextual_meaning || undefined,
  notes: e.notes || undefined,
  unconfirmed: e.needs_review || undefined,
});

const lahgaSearch = (dir, slugs, word, limit) => {
  const keys = lookupKeys(word);
  const files = [];
  for (const slug of slugs) {
    try { files.push([slug, lahgaFile(dir, slug)]); } catch { /* skip unreadable file */ }
  }
  const collect = (getter) => {
    const out = [];
    for (const [slug, f] of files) for (const e of getter(f)) out.push(compactLahga(e, slug));
    return out;
  };
  // Order: exact form, then exact MSA meaning (reverse), then prefix-stripped forms.
  const exact = normalizeDialectWord(word);
  let out = collect((f) => f.forms.get(exact) ?? []);
  if (!out.length) out = collect((f) => f.meanings.get(exact) ?? []);
  if (!out.length) out = collect((f) => keys.slice(1).flatMap((k) => f.forms.get(k) ?? []));
  return out.slice(0, limit);
};


const askedWords = new Set(); // `${chat}:${word}` — ask at most once per word per conversation
const loggedWords = new Map(); // unknownPath -> Set<normalized word>

/** (195) A miss in every dictionary: log it, and say whether he may be asked (once per word per conversation). */
function unknownWord(word, ctx, dialect) {
  const n = normalizeDialectWord(word);
  const up = unknownPathOf(ctx);
  if (up && n) {
    try {
      if (!loggedWords.has(up)) {
        let seen = new Set();
        try { seen = new Set(fs.readFileSync(up, 'utf8').split('\n').filter(Boolean).map((l) => normalizeDialectWord(JSON.parse(l).word))); } catch { /* no log yet */ }
        loggedWords.set(up, seen);
      }
      const seen = loggedWords.get(up);
      if (!seen.has(n)) {
        fs.mkdirSync(path.dirname(up), { recursive: true });
        fs.appendFileSync(up, `${JSON.stringify({ word, ts: new Date().toISOString(), ...(dialect ? { dialect } : {}) })}\n`);
        seen.add(n);
      }
    } catch { /* logging must never break a reply */ }
  }
  const key = `${ctx?.tg?.chatId ?? 'default'}:${n}`;
  const mayAsk = !askedWords.has(key);
  askedWords.add(key);
  return {
    found: 0,
    word,
    ask_him: mayAsk,
    summary: mayAsk
      ? `«${word}» is not in his dictionary or any other. Do the task with the most likely meaning from context, without stating the assumption. If you truly cannot continue without it, or once your answer is delivered, ask him ONCE, naturally, in one short Sudanese line, what it means (like «كلمة ${word} دي يعني شنو؟») — never while other work is running, and never as a route/option question. When he explains, call dialect_learn. It is logged either way.`
      : `«${word}» is not in his dictionary and he was already asked about it in this conversation — do NOT ask again; use the most likely meaning from context.`,
  };
}

const learnTool = {
  name: 'dialect_learn',
  description:
    'Save a word or phrase HE just explained into his Sudanese dictionary (the entry then behaves exactly like his own entries and wins over the open dictionaries). Call it only when he has told you what a word means (e.g. «X يعني Y»), usually right after you asked. Reply to him with one short Sudanese line confirming; never mention files or tools.',
  parameters: {
    type: 'object',
    properties: {
      word: { type: 'string', description: 'The word or short phrase exactly as he wrote it.' },
      meaning: { type: 'string', description: 'What he said it means, in Arabic, in his own words.' },
      example: { type: 'string', description: 'Optional: the sentence he used it in.' },
      variants: { type: 'array', items: { type: 'string' }, description: 'Optional: other spellings he mentioned.' },
    },
    required: ['word', 'meaning'],
  },
  async execute({ word, meaning, example, variants }, ctx) {
    const lp = learnedPathOf(ctx);
    if (!lp) throw new ToolError('Learned-words store is not available.');
    const w = String(word ?? '').trim();
    const m = String(meaning ?? '').trim();
    if (!w || !m) throw new ToolError('Both word and meaning are required.');
    let doc;
    try { doc = JSON.parse(fs.readFileSync(lp, 'utf8')); } catch { doc = { metadata: { note: 'Words he taught the bot. Layered on his dictionary at load time.' }, vocabulary: [] }; }
    doc.vocabulary ??= [];
    const n = normalizeDialectWord(w);
    const existing = doc.vocabulary.find((e) => normalizeDialectWord(e.local_word) === n);
    const entry = {
      id: existing?.id ?? 10000 + doc.vocabulary.length + 1,
      local_word: w,
      normalized_form: n,
      meaning_ar: m,
      contextual_meaning: '',
      examples: example ? [{ local: String(example).trim(), english: '' }] : (existing?.examples ?? []),
      variants: [...new Set([...(existing?.variants ?? []), ...(Array.isArray(variants) ? variants : [])].map((v) => String(v).trim()).filter(Boolean))],
      register: 'informal',
      confidence: 1.0,
      notes: 'learned from him',
      learned: true,
      learned_at: new Date().toISOString(),
    };
    if (existing) Object.assign(existing, entry); else doc.vocabulary.push(entry);
    doc.metadata = { ...(doc.metadata ?? {}), total_entries: doc.vocabulary.length };
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    const tmp = `${lp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
    fs.renameSync(tmp, lp);
    cache = null; // next lookup reloads with the new entry
    return { saved: true, word: w, updated: !!existing, summary: `Saved «${w}» = ${m}. Confirm to him in one short Sudanese line.` };
  },
};

const lookupTool = {
  name: 'dialect_lookup',
  description:
    'Look up a dialect word. Default is his Sudanese dialect: his personal dictionary (274 entries from his own messages) always answers first and wins; if he has no entry, an open dictionary (Lahga, 24 Arabic dialects, partly unconfirmed) is consulted. Pass dialect (e.g. egyptian, مصري, levantine, shami, moroccan, gulf, iraqi, najdi, hejazi, yemeni, tunisian, algerian, libyan, palestinian, hassaniya) to look up another dialect; it also works in reverse (give an MSA meaning, get how that dialect says it). Use ONLY when an inbound word cannot be parsed from context, or when he asks how a dialect says something; never ask him what a word means before trying this. Matches the word with common prefixes (و، ف، ب، ل، ال) stripped.',
  readOnly: true,
  parameters: {
    type: 'object',
    properties: {
      word: { type: 'string', description: 'The single word or short expression to look up, as written.' },
      dialect: { type: 'string', description: 'Optional dialect (slug or Arabic name). Omit for Sudanese, then other dialects as a fallback.' },
    },
    required: ['word'],
  },
  async execute({ word, dialect }, ctx) {
    const dictPath = ctx?.dictPath ?? DEFAULT_DICT_PATH;
    const dir = ctx?.dialectsDir ?? DEFAULT_DIALECTS_DIR;
    const wanted = dialect ? matchDialects(dir, dialect) : null;
    if (dialect && !wanted.length && normalizeDialectWord(dialect) !== 'سوداني' && !/^sudan/i.test(dialect)) {
      return { found: 0, word, dialect, summary: `No dictionary for dialect «${dialect}». Available: ${lahgaState(dir).list.map((d) => d.slug).join(', ')}.` };
    }
    const sudanese = !dialect || /^sudan/i.test(dialect) || normalizeDialectWord(dialect) === 'سوداني';
    if (sudanese) {
      let index;
      try {
        index = loadIndex(dictPath, learnedPathOf(ctx));
      } catch (e) {
        throw new ToolError(`Dialect dictionary not available: ${e.message}`);
      }
      const found = new Map();
      for (const key of lookupKeys(word)) {
        for (const e of index.get(key) ?? []) found.set(e.id ?? e.local_word, e);
      }
      if (found.size) {
        const entries = [...found.values()].slice(0, 5).map(compact);
        return { found: entries.length, entries, summary: `${entries.length} dictionary match(es) for «${word}»` };
      }
      // He has no entry: fall back to the open dictionary (Sudanese first, then others only when no dialect was named).
      const slugs = dialect ? ['sudanese'] : ['sudanese', ...lahgaState(dir).list.map((d) => d.slug).filter((s) => s !== 'sudanese')];
      const extra = lahgaSearch(dir, slugs, word, 5);
      if (extra.length) {
        return { found: extra.length, source: 'lahga', entries: extra, summary: `Not in his dictionary; ${extra.length} match(es) in the open Lahga dictionary (partly unconfirmed, his own usage wins if it differs).` };
      }
      return unknownWord(word, ctx, dialect);
    }
    const entries = lahgaSearch(dir, wanted.map((d) => d.slug), word, 8);
    if (!entries.length) return { found: 0, word, dialect, summary: `«${word}» not found for ${dialect}; take the most likely meaning from context (do not mention the assumption to him).` };
    return { found: entries.length, source: 'lahga', entries, summary: `${entries.length} match(es) for «${word}» (${dialect}); Lahga is partly unconfirmed by speakers.` };
  },
};

export const dialectTools = [lookupTool, learnTool];
