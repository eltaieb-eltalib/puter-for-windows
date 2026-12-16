// Media search: videos (YouTube) and songs (iTunes) — no API key.
//
// There was no media search in the catalog at all: the closest tools were
// `logo_search` (logos from an official site / Wikimedia Commons only) and
// `image_describe` (describes a local file). Finding a video or a song meant
// opening the heavy controlled browser (browser_open + approvals + clicks)
// or guessing a URL. This tool returns ready-to-display cards instead:
// title + channel/artist + thumbnail + duration + play/embed URL, so the
// web UI's existing <video>/<audio> players and embed whitelist can play
// them without rebuilding any player here.
//
// Backends (verified live 2026-12-08, no key):
//   video: youtube.com/results search page — ytInitialData JSON parsed for
//          videoRenderer items. (Invidious instances are behind the same
//          anti-bot page as SearXNG, so they are NOT a fallback.)
//          Fallback when YouTube yields nothing: iTunes music videos.
//   music: iTunes Search API (itunes.apple.com/search) — free, JSON, no key.
//          Returns a 30 s audio preview URL playable in <audio>.
// Test seams (ctx): `ctx.httpFetch` replaces fetch, `ctx.mediaBases`
// overrides { youtube, itunes } URLs.
import { ToolError } from '../utils/errors.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const DEFAULT_BASES = {
  youtube: 'https://www.youtube.com/results',
  itunes: 'https://itunes.apple.com/search',
};

const fetchText = async (url, ctx, { timeoutMs = 12000 } = {}) => {
  const doFetch = ctx?.httpFetch ?? fetch;
  const ctl = AbortSignal.timeout(timeoutMs);
  const signal = ctx?.signal ? AbortSignal.any([ctx.signal, ctl]) : ctl;
  const res = await doFetch(url, { signal, headers: { 'User-Agent': UA, 'Accept-Language': 'ar,en;q=0.8' } });
  const text = await res.text();
  return { status: res.status, text };
};

/** JSON text of the object starting at the '{' at `start` (brace counting, string-aware). */
export function extractBalancedJson(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

const runsText = (node) =>
  node?.runs?.map((r) => r.text ?? '').join('') ?? node?.simpleText ?? '';
const bestThumb = (t) => {
  const list = t?.thumbnails ?? [];
  return list.length ? list[list.length - 1].url : '';
};

/** Map one ytInitialData videoRenderer to a card. Exported for tests. */
export function videoRendererToCard(v) {
  const id = v?.videoId;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return {
    kind: 'video',
    title: runsText(v.title) || id,
    channel: runsText(v.ownerText) || runsText(v.longBylineText) || '',
    video_id: id,
    url: `https://www.youtube.com/watch?v=${id}`,
    embed_url: `https://www.youtube.com/embed/${id}`,
    thumbnail: bestThumb(v.thumbnail) || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration: runsText(v.lengthText) || '',
    views: runsText(v.viewCountText) || runsText(v.shortViewCountText) || '',
  };
}

/** Walk parsed ytInitialData and collect videoRenderer cards (deduped). */
export function extractVideoCards(data, max = 8) {
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || out.length >= max) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node.videoRenderer) {
      const card = videoRendererToCard(node.videoRenderer);
      if (card && !seen.has(card.video_id)) {
        seen.add(card.video_id);
        out.push(card);
      }
      return; // do not descend into a renderer we already took
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(data);
  return out;
}

/** Parse a YouTube search-results page into video cards. Exported for tests. */
export function parseYouTubeSearch(html, max = 8) {
  const marker = 'ytInitialData = ';
  const at = String(html).indexOf(marker);
  if (at < 0) return [];
  const brace = String(html).indexOf('{', at + marker.length);
  if (brace < 0) return [];
  const json = extractBalancedJson(String(html), brace);
  if (!json) return [];
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  return extractVideoCards(data, max);
}

/** Map iTunes Search API results to cards. Exported for tests. */
export function parseItunesResults(data, max = 8, kind = 'music') {
  const isVideo = kind === 'music-video';
  return (data?.results ?? []).slice(0, max).map((r) => ({
    kind: isVideo ? 'music-video' : 'music',
    title: r.trackName ?? r.collectionName ?? '',
    artist: r.artistName ?? '',
    album: r.collectionName ?? '',
    url: r.trackViewUrl ?? r.collectionViewUrl ?? '',
    embed_url: r.trackViewUrl ?? r.collectionViewUrl ?? '',
    thumbnail: (r.artworkUrl100 ?? '').replace('100x100bb', '600x600bb'),
    preview_url: r.previewUrl ?? '',
    duration: r.trackTimeMillis ? `${Math.round(r.trackTimeMillis / 1000)}s` : '',
  })).filter((c) => c.title && c.url);
}

async function searchYouTube(query, { max, ctx, timeoutMs, base }) {
  const u = `${base}?search_query=${encodeURIComponent(query)}`;
  const { status, text } = await fetchText(u, ctx, { timeoutMs });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  const results = parseYouTubeSearch(text, max);
  if (!results.length) throw new Error('0 videos parsed (YouTube may be showing a consent/captcha page)');
  return results;
}

async function searchItunes(query, { max, ctx, timeoutMs, base, entity }) {
  const u = new URL(base);
  u.searchParams.set('term', query);
  u.searchParams.set('media', 'music');
  u.searchParams.set('entity', entity);
  u.searchParams.set('limit', String(max));
  const { status, text } = await fetchText(u.toString(), ctx, { timeoutMs });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('response was not JSON');
  }
  return parseItunesResults(data, max, entity === 'musicVideo' ? 'music-video' : 'music');
}

/**
 * kind 'video' -> YouTube, falling back to iTunes music videos.
 * kind 'music' -> iTunes songs (30 s audio preview in preview_url).
 */
export async function runMediaSearch(query, ctx, { kind = 'video', max } = {}) {
  const bases = { ...DEFAULT_BASES, ...(ctx?.mediaBases ?? {}) };
  const limit = Math.min(Math.max(1, max ?? 8), 15);
  const timeoutMs = ctx?.settings?.search?.timeoutMs ?? 12000;
  const errors = [];
  if (kind === 'music') {
    try {
      const results = await searchItunes(query, { max: limit, ctx, timeoutMs, base: bases.itunes, entity: 'song' });
      if (results.length) return { provider: 'itunes', results };
      errors.push('itunes: 0 results');
    } catch (err) {
      if (ctx?.signal?.aborted) throw new ToolError('Cancelled by the user.');
      errors.push(`itunes: ${err.message}`);
    }
  } else {
    try {
      const results = await searchYouTube(query, { max: limit, ctx, timeoutMs, base: bases.youtube });
      if (results.length) return { provider: 'youtube', results };
      errors.push('youtube: 0 results');
    } catch (err) {
      if (ctx?.signal?.aborted) throw new ToolError('Cancelled by the user.');
      errors.push(`youtube: ${err.message}`);
    }
    try {
      const results = await searchItunes(query, { max: limit, ctx, timeoutMs, base: bases.itunes, entity: 'musicVideo' });
      if (results.length) return { provider: 'itunes-music-video', results };
      errors.push('itunes-music-video: 0 results');
    } catch (err) {
      errors.push(`itunes-music-video: ${err.message}`);
    }
  }
  throw new ToolError(
    `No media found for "${query}". ${errors.join(' | ')}. Try a different/shorter query.`,
  );
}

const mediaSearchTool = {
  name: 'media_search',
  readOnly: true,
  cache: 'web',
  description:
    'Search videos (YouTube). Returns ready-to-show cards: title, channel/artist, thumbnail, duration, play url and embed url (video) or 30s audio preview url (music). Use for "find a video about …", then play the url/embed_url in the existing player. The 30s music preview is NEVER a song: never use kind "music" as the answer to a song request ("ابحث عن أغنية"), never offer it as a fallback, and never present it as the full song — for a full song always use download_song.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to find (song title, artist, video topic).' },
      kind: { type: 'string', enum: ['video', 'music'], description: 'video (default) or music.' },
      max_results: { type: 'integer', description: 'How many results to return (default 8, max 15).' },
    },
    required: ['query'],
  },
  async execute({ query, kind = 'video', max_results }, ctx) {
    if (!query?.trim()) throw new ToolError('query must not be empty.');
    if (!['video', 'music'].includes(kind)) throw new ToolError('kind must be "video" or "music".');
    const { provider, results } = await runMediaSearch(query.trim(), ctx, { kind, max: max_results });
    return {
      query,
      kind,
      provider,
      results,
      hint:
        kind === 'music'
          ? 'Play preview_url in the <audio> player (30 s preview) or open url for the full song.'
          : 'Play embed_url in the video player (whitelisted YouTube embed) or open url to watch on YouTube.',
      summary: `${results.length} result(s) via ${provider}`,
    };
  },
};

export const mediaSearchTools = [mediaSearchTool];
