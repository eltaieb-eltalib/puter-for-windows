// News that is READ in the chat, not filed away.
//
// (184-1) The live failure: the user asked «ابحث لي عن اخر الاخبار» and
// then «عايز اقراها», and the bot answered «لم يصل أي ملف مع رسالتك، ولا
// يوجد في مساحة العمل سوى ملفات النظام الداخلية». News is CONTENT, not
// a file: get_news returns readable headlines + short summaries as the
// tool result itself (the model displays that text in the chat), and it
// saves the fetched items to `.puter-agent/last-news.json` in the
// workspace so a later message — a NEW task with a fresh Agent that
// remembers nothing — can re-display them with show_last_news. A
// follow-up «اقراها / وين الاخبار» never gets a "no file" reply.
//
// Backend: Bing News RSS (same no-key RSS pattern as web_search's Bing
// RSS, verified live: HTTP 200 with real <item> title/link/description
// results). No API key, no browser, plain fetch.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { parseBingRss } from './web-search.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const NEWS_BASE = 'https://www.bing.com/news/search';
const STORE = '.puter-agent/last-news.json';
// Bing's first item is often a house promo for its own app, not news.
const PROMO = /تطبيق Microsoft News|Microsoft News app/i;

export const NEWS_STORE = STORE;

function sourceOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

/** Numbered headlines + short summaries — the text the model displays in the chat. */
export function formatNews(items, query) {
  const lines = items.map((it, i) => {
    const src = it.source ? ` (${it.source})` : '';
    const sum = it.snippet ? `\n   ${it.snippet}` : '';
    return `${i + 1}. ${it.title}${src}${sum}`;
  });
  return `آخر الأخبار — ${query}\n${lines.join('\n')}`;
}

async function fetchNewsRss(query, ctx) {
  const doFetch = ctx?.httpFetch ?? fetch;
  const u = `${NEWS_BASE}?q=${encodeURIComponent(query)}&format=rss`;
  const ctl = AbortSignal.timeout(ctx?.settings?.search?.timeoutMs ?? 10000);
  const signal = ctx?.signal ? AbortSignal.any([ctx.signal, ctl]) : ctl;
  const res = await doFetch(u, { signal, headers: { 'User-Agent': UA, 'Accept-Language': 'ar,en;q=0.8' } });
  if (res.status !== 200) throw new ToolError(`تعذّر جلب الأخبار (HTTP ${res.status}). أعد المحاولة لاحقاً.`);
  return parseBingRss(await res.text(), 15);
}

async function saveNews(ctx, data) {
  const file = path.join(ctx.guard.root, STORE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf-8');
}

export async function readLastNews(ctx) {
  const file = path.join(ctx.guard.root, STORE);
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf-8'));
    if (data && Array.isArray(data.items) && data.items.length) return data;
  } catch { /* no store yet, or corrupt — treated as "no news yet" */ }
  return null;
}

const getNewsTool = {
  name: 'get_news',
  readOnly: true,
  cache: 'web',
  description:
    'Fetch the latest news and READ it in the chat: returns numbered headlines with short summaries (title, source, summary) as readable text — display that text to the user, never as a file and never "no file". Use it for "آخر الأخبار" / "ابحث لي عن الأخبار" / any news request. The fetched news is saved, so a later "اقراها / وين الأخبار" shows it again with show_last_news.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'News topic (default: آخر الأخبار).' },
      max_results: { type: 'integer', description: 'How many headlines (default 8, max 12).' },
    },
  },
  async execute({ query, max_results }, ctx) {
    const q = (query ?? '').trim() || 'آخر الأخبار';
    const limit = Math.min(Math.max(1, max_results ?? 8), 12);
    const raw = await fetchNewsRss(q, ctx);
    const items = raw
      .filter((it) => !PROMO.test(it.title ?? ''))
      .slice(0, limit)
      .map((it) => ({ title: it.title, url: it.url, source: sourceOf(it.url), snippet: (it.snippet ?? '').slice(0, 220) }));
    if (!items.length) throw new ToolError('لم أجد أخباراً الآن. أعد المحاولة لاحقاً.');
    const fetchedAt = new Date().toISOString();
    await saveNews(ctx, { query: q, fetchedAt, items });
    const text = formatNews(items, q);
    return { query: q, fetchedAt, items, text, summary: `${items.length} خبراً عن ${q}` };
  },
};

const showLastNewsTool = {
  name: 'show_last_news',
  readOnly: true,
  description:
    'Show the last fetched news again (the headlines + summaries saved by get_news). Use it for "اقراها / وين الأخبار / اعرض الأخبار" — the user wants to READ the news, so display the returned text in the chat. Never answer "no file": when nothing was fetched yet, the result itself says so and asks for "آخر الأخبار" first.',
  parameters: { type: 'object', properties: {} },
  async execute(_args, ctx) {
    const data = await readLastNews(ctx);
    if (!data) {
      return { query: null, fetchedAt: null, items: [], text: 'لا توجد أخبار محفوظة بعد — اطلب «آخر الأخبار» أولاً وسأعرضها لك هنا لتقرأها.', summary: 'لا توجد أخبار محفوظة بعد' };
    }
    return { ...data, text: formatNews(data.items, data.query), summary: `${data.items.length} خبراً عن ${data.query}` };
  },
};

export const newsTools = [getNewsTool, showLastNewsTool];
