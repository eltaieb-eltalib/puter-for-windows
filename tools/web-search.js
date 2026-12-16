// Web search that works without any API key.
//
// WHY THIS FILE EXISTS (replaces tools/web.js `web_search` — do NOT register
// both: the registry throws on a duplicate name. The coordinator registers
// `webSearchTools` INSTEAD of the web.js web_search entry):
// the old tool's backends are all dead from this environment (verified live
// 2026-12-08): the four SearXNG instances answer with an anti-bot
// "Verifying your browser…" page or HTTP 429, html.duckduckgo.com
// intermittently answers 202 with no results, and the Wikipedia API is
// rate-limited (429) from the shared egress IP. Every provider failed, so
// `web_search` threw "All search providers failed" for any query.
//
// Backends tried in order (first one with results wins):
//   1. Bing RSS  (https://www.bing.com/search?q=…&format=rss) — verified live:
//      HTTP 200 with real <item> title/link/description results, no key.
//   2. DuckDuckGo HTML (html.duckduckgo.com) — reuses parseDuckDuckGo from
//      tools/web.js; works most of the time, occasionally 202.
//   3. Wikipedia API — with the descriptive User-Agent Wikimedia asks for.
// No API key, no browser, no Playwright: plain fetch, title/url/snippet out.
//
// Test seams (ctx, same pattern as tools/logo.js): `ctx.httpFetch` replaces
// fetch, `ctx.webSearchBases` overrides { bing, duckduckgo, wikipedia } URLs.
import { ToolError } from '../utils/errors.js';
import { decodeEntities, htmlToText, parseDuckDuckGo } from './web.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
// Wikimedia asks API clients for an honest, descriptive User-Agent.
const WIKI_UA =
  'PuterAgent/1.0 (personal desktop assistant; web search; https://github.com/eltaieb-eltalib/puter-agent)';

const DEFAULT_BASES = {
  bing: 'https://www.bing.com/search',
  duckduckgo: 'https://html.duckduckgo.com/html/',
  wikipedia: 'https://en.wikipedia.org/w/api.php',
};

const fetchText = async (url, ctx, { timeoutMs = 10000, headers = {} } = {}) => {
  const doFetch = ctx?.httpFetch ?? fetch;
  const ctl = AbortSignal.timeout(timeoutMs);
  const signal = ctx?.signal ? AbortSignal.any([ctx.signal, ctl]) : ctl;
  const res = await doFetch(url, { signal, headers: { 'User-Agent': UA, 'Accept-Language': 'ar,en;q=0.8', ...headers } });
  const text = await res.text();
  return { status: res.status, text };
};

const stripTags = (s) => decodeEntities(String(s ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const field = (block, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  if (!m) return '';
  return stripTags(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
};

/** Parse a Bing RSS feed into [{ title, url, snippet }]. Exported for tests. */
export function parseBingRss(xml, max = 8) {
  const items = [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  const out = [];
  for (const [, block] of items) {
    if (out.length >= max) break;
    const url = field(block, 'link');
    if (!url || !/^https?:/.test(url)) continue;
    out.push({ title: field(block, 'title') || url, url, snippet: field(block, 'description') });
  }
  return out;
}

async function searchBing(query, { max, ctx, timeoutMs, base }) {
  const u = `${base}?q=${encodeURIComponent(query)}&format=rss`;
  const { status, text } = await fetchText(u, ctx, { timeoutMs });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  const results = parseBingRss(text, max);
  if (!results.length) throw new Error('0 results parsed');
  return results;
}

async function searchDuckDuckGo(query, { max, ctx, timeoutMs, base }) {
  const u = `${base}?q=${encodeURIComponent(query)}`;
  const { status, text } = await fetchText(u, ctx, { timeoutMs });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  const results = parseDuckDuckGo(text, max);
  if (!results.length) throw new Error('no results parsed (DuckDuckGo may be showing a captcha)');
  return results;
}

const hasArabic = (s) => /[\u0600-\u06FF]/.test(s);

async function searchWikipedia(query, { max, ctx, timeoutMs, base }) {
  const lang = hasArabic(query) ? 'ar' : 'en';
  const host = base ?? `https://${lang}.wikipedia.org/w/api.php`;
  const u = `${host}?action=query&list=search&format=json&utf8=1&srlimit=${max}&srsearch=${encodeURIComponent(query)}`;
  const { status, text } = await fetchText(u, ctx, { timeoutMs, headers: { 'User-Agent': WIKI_UA } });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('response was not JSON');
  }
  const apiHost = host.replace(/\/w\/api\.php$/, '');
  return (data.query?.search ?? []).map((r) => ({
    title: r.title,
    url: `${apiHost}/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`,
    snippet: htmlToText(r.snippet ?? '').text,
  }));
}

/**
 * Run the providers in order until one returns results. Exported so tests
 * and the terminal UI can reuse it (same role as runSearch in tools/web.js).
 */
export async function runWebSearch(query, ctx, { max } = {}) {
  const bases = { ...DEFAULT_BASES, ...(ctx?.webSearchBases ?? {}) };
  const limit = Math.min(Math.max(1, max ?? 8), 15);
  const timeoutMs = ctx?.settings?.search?.timeoutMs ?? 10000;
  const errors = [];
  for (const provider of ['bing', 'duckduckgo', 'wikipedia']) {
    try {
      let results;
      if (provider === 'bing') results = await searchBing(query, { max: limit, ctx, timeoutMs, base: bases.bing });
      else if (provider === 'duckduckgo') results = await searchDuckDuckGo(query, { max: limit, ctx, timeoutMs, base: bases.duckduckgo });
      else results = await searchWikipedia(query, { max: limit, ctx, timeoutMs, base: bases.wikipedia });
      if (results?.length) return { provider, results };
      errors.push(`${provider}: 0 results`);
    } catch (err) {
      if (ctx?.signal?.aborted) throw new ToolError('Cancelled by the user.');
      errors.push(`${provider}: ${err.message}`);
    }
  }
  throw new ToolError(
    `All search providers failed. ${errors.join(' | ')}. ` +
      'Try a different/shorter query, or fetch a known URL with web_fetch.',
  );
}

const webSearchTool = {
  name: 'web_search',
  readOnly: true,
  cache: 'web',
  description:
    'Search the web; returns title/url/snippet. For anything current, factual or unknown (news, docs, versions, people, prices). Then web_fetch the best 1-3 urls. Short specific queries; try another language/wording if empty.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query (1-8 words works best).' },
      max_results: { type: 'integer', description: 'How many results to return (default 8, max 15).' },
    },
    required: ['query'],
  },
  async execute({ query, max_results }, ctx) {
    if (!query?.trim()) throw new ToolError('query must not be empty.');
    const { provider, results } = await runWebSearch(query.trim(), ctx, { max: max_results });
    return {
      query,
      provider,
      results,
      hint: 'Snippets are partial. Use web_fetch on the most relevant url to read the full page, then answer and cite the urls.',
      summary: `${results.length} result(s) via ${provider}`,
    };
  },
};

/**
 * Register INSTEAD of the web.js `web_search` (same name — the registry
 * rejects duplicates). The coordinator owns that swap; this module never
 * touches tools/index.js itself.
 */
export const webSearchTools = [webSearchTool];
