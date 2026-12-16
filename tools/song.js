// download_song: download ONE full song as an audio file (Telegram: the user
// asks "ابحث عن أغنية الفنان فلان" and the bot sends the song back as a
// playable audio message).
//
// Why a separate tool instead of media_search: media_search (iTunes) returns
// 30-SECOND previews only, never a full song. This tool searches YouTube
// (same results-page parsing as tools/media-search.js), takes the top result
// and downloads its audio with yt-dlp — audio only, never the video.
//
// Telegram (159/176): the song is NOT downloaded at all. The tool asks yt-dlp
// for the direct stream URL (`yt-dlp -g`) and hands it to Telegram's
// sendAudio — Telegram's servers fetch the stream, the user presses play
// inside Telegram. No file on this device, no browser, no bare link shown
// to the user, and no download fallback if the stream URL fails — the 167
// one-time download last resort was removed by the user's order (176):
// stream only, then a short Arabic failure. yt-dlp itself is provisioned
// by the tool when missing (one-time SHA-256-verified download, retried
// once) — the user is never asked to install anything.
//
// Rules the tool enforces itself:
//   - one song per call, top search result only (no playlist, no video);
//   - best audio, preferring m4a/mp3/opus so no ffmpeg is needed; a webm
//     fallback is converted to m4a only when ffmpeg exists, otherwise the
//     call fails plainly instead of sending a file Telegram cannot play;
//   - the file must be <= 45 MB (Telegram bot upload limit) or it fails
//     clearly; yt-dlp is resolved via tools/ytdlp.js (PATH, then the copy
//     bundled inside puter-agent, then a one-time SHA-256-verified download,
//     retried once) — a missing yt-dlp is provisioned, never reported with
//     install instructions.
// Test seams (ctx): `ctx.httpFetch` replaces fetch, `ctx.songRunner`
// replaces the yt-dlp/ffmpeg process calls, `ctx.settings.song.ytdlp`
// overrides the yt-dlp command name.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { display, recordChange, resolvePath } from './helpers.js';
import { parseYouTubeSearch } from './media-search.js';
import { authWallMessage, BEST_AUDIO_FORMAT, getStreamUrl, resolveYtDlp, runProc, runYtDlpWithCookies, tryStreamUrl } from './ytdlp.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const YOUTUBE_SEARCH = 'https://www.youtube.com/results';
export const MAX_SONG_BYTES = 45 * 1024 * 1024; // Telegram bot upload limit
const AUDIO_EXTS = ['m4a', 'mp3', 'ogg', 'opus', 'flac', 'wav'];
const DOWNLOAD_TIMEOUT_MS = 300000;
const CONVERT_TIMEOUT_MS = 180000;

/** "205" -> "3:25". */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** First YouTube result for the query (same parsing as media_search). */
export async function searchSongVideo(query, ctx) {
  const doFetch = ctx?.httpFetch ?? fetch;
  const url = `${YOUTUBE_SEARCH}?search_query=${encodeURIComponent(query)}`;
  let res;
  try {
    res = await doFetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ar,en;q=0.8' }, signal: ctx?.signal });
  } catch (err) {
    throw new ToolError(`تعذّر البحث في يوتيوب: ${err.message}. تحقق من الاتصال ثم أعد المحاولة.`);
  }
  if (res.status !== 200) throw new ToolError(`تعذّر البحث في يوتيوب (HTTP ${res.status}). أعد المحاولة لاحقاً.`);
  const results = parseYouTubeSearch(await res.text(), 3);
  if (!results.length) throw new ToolError(`لم أجد أغنية مطابقة لـ "${query}" في يوتيوب. جرّب اسماً أوضح أو فناناً آخر.`);
  return results[0];
}

/**
 * Resolve yt-dlp (159): PATH, then the bundled copy inside puter-agent,
 * then a one-time SHA-256-verified auto-download (tools/ytdlp.js). Throws
 * the Arabic install message when nothing works. Kept exported: the old
 * probe entry point.
 */
export async function checkYtDlp(ctx, cwd) {
  return resolveYtDlp(ctx, cwd);
}

/**
 * Download the audio of a YouTube video with yt-dlp. Returns the metadata
 * yt-dlp printed as JSON (title, artist, duration, _filename) plus the
 * absolute file path. Throws ToolError (Arabic) on every failure.
 */
export async function downloadSongAudio(video, ctx, outDir) {
  const ytdlp = await checkYtDlp(ctx, outDir);
  const url = `https://www.youtube.com/watch?v=${video.video_id}`;
  const args = [
    '--no-playlist', '--no-warnings', '--max-filesize', '45M',
    '-f', 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[ext=opus]/bestaudio[ext=flac]/bestaudio[ext=wav]/bestaudio',
    '--print-json', '-o', '%(title)s.%(ext)s', url,
  ];
  // (163/164) The same sign-in / bot wall can block the download itself:
  // retry with the alternate player clients first (no sign-in), then
  // cookies as a last resort (manual file, then --cookies-from-browser
  // chrome, edge, firefox). A wall that outlasts every source fails with
  // the Arabic next-step message instead of a raw yt-dlp error.
  const { result: dl, authWall, tried } = await runYtDlpWithCookies(ctx, ytdlp, args, outDir, DOWNLOAD_TIMEOUT_MS);
  if (ctx?.signal?.aborted) throw new ToolError('ألغى المستخدم التنزيل.');
  if (authWall) throw new ToolError(authWallMessage(tried));
  if (dl.timedOut) throw new ToolError('انتهت مهلة التنزيل (5 دقائق) قبل اكتمال الأغنية. أعد المحاولة لاحقاً.');
  if (!dl.ok) {
    const tail = `${dl.stdout}\n${dl.stderr}`.trim().slice(-500);
    if (/larger than max-filesize|File is larger/i.test(tail)) {
      throw new ToolError('حجم الأغنية أكبر من 45 ميغابايت، وتلغرام لا يقبل ملفات صوتية أكبر من ذلك. اختر أغنية أخرى.');
    }
    throw new ToolError(`فشل تنزيل الأغنية من يوتيوب: ${tail || 'خطأ غير معروف'}`);
  }
  let info = null;
  for (const line of String(dl.stdout).split('\n').reverse()) {
    try {
      const obj = JSON.parse(line);
      if (obj && obj.id && obj._filename) { info = obj; break; }
    } catch { /* not JSON, keep scanning */ }
  }
  if (!info) throw new ToolError('نزّل yt-dlp الملف لكنه لم يرجع بياناته. تحقق من مجلد downloads ثم أعد المحاولة.');
  // _filename is relative to the download directory (just the file name).
  let abs = path.isAbsolute(info._filename) ? info._filename : path.join(outDir, info._filename);
  // (166) A preview is never the song — not even as a file: if yt-dlp
  // returned a *-preview.* file, delete it and fail plainly instead of
  // handing a 30-second clip back as the song.
  if (/-preview\./i.test(path.basename(abs))) {
    await fs.rm(abs, { force: true }).catch(() => {});
    throw new ToolError('الملف الذي نزل هو معاينة قصيرة وليست الأغنية الكاملة — والمعاينة ليست الأغنية أبداً، فلم أرسلها. أعد المحاولة لاحقاً.');
  }
  let ext = (path.extname(abs) || '').slice(1).toLowerCase();
  if (!AUDIO_EXTS.includes(ext)) {
    // Last-resort container (e.g. webm) Telegram cannot play as audio:
    // convert to m4a when ffmpeg exists, otherwise fail plainly.
    const ff = await runProc(ctx, 'ffmpeg', ['-version'], outDir, 15000);
    if (ff.spawnFailed) {
      await fs.rm(abs, { force: true }).catch(() => {});
      throw new ToolError('صيغة الصوت التي نزلت (webm) لا يقبلها تلغرام كرسالة صوتية، ولا يوجد ffmpeg للتحويل. أعد المحاولة لاحقاً.');
    }
    const m4a = `${abs.slice(0, -ext.length)}m4a`;
    const conv = await runProc(ctx, 'ffmpeg', ['-y', '-i', abs, '-c:a', 'aac', '-b:a', '192k', m4a], outDir, CONVERT_TIMEOUT_MS);
    if (!conv.ok) {
      await fs.rm(abs, { force: true }).catch(() => {});
      throw new ToolError('تعذّر تحويل الصوت إلى m4a. أعد المحاولة لاحقاً.');
    }
    await fs.rm(abs, { force: true }).catch(() => {});
    abs = m4a;
    ext = 'm4a';
  }
  const st = await fs.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new ToolError('اكتمل التنزيل لكن الملف غير موجود. أعد المحاولة.');
  if (st.size > MAX_SONG_BYTES) {
    await fs.rm(abs, { force: true }).catch(() => {});
    throw new ToolError('حجم الأغنية أكبر من 45 ميغابايت، وتلغرام لا يقبل ملفات صوتية أكبر من ذلك. اختر أغنية أخرى.');
  }
  return {
    abs,
    ext,
    size: st.size,
    title: info.title ?? video.title ?? video.video_id,
    artist: info.artist ?? info.uploader ?? video.channel ?? '',
    durationSeconds: Number(info.duration) || 0,
  };
}

/**
 * Telegram path (159/167/176): stream, never download — no last resort.
 * Sources are tried in order until one succeeds:
 *   1. YouTube direct stream (164 player clients, then 163 cookies —
 *      inside tryStreamUrl via runYtDlpWithCookies);
 *   2. SoundCloud search for the same song (`scsearch1:<query>` — a real
 *      yt-dlp search key, verified in the yt-dlp 2026.12.6 wheel);
 *   3. the intermediary YouTube download sites the user named
 *      (ssyoutube, genyoutube — yt-dlp has NO extractor for them, so this
 *      is generic extraction of their watch page: best-effort, unproven
 *      live).
 * (176) The 167 last resort — download the full audio once and send it
 * as a file — is REMOVED by the user's order («ما ينزلها فقط يرسلها له»):
 * the media is NEVER downloaded to the device, only streamed to the user.
 * The song arrives as an audio message with title/performer (sendAudioUrl)
 * — never a generic document. On total failure a short Arabic message,
 * after every source was tried. Never a preview (166), never a link,
 * never local playback. yt-dlp itself is provisioned by the tool when
 * missing (one-time SHA-256-verified download, retried once) — the user
 * is never asked to install anything.
 */
async function streamSongToTelegram(video, ctx, tg, query) {
  const ytdlp = await resolveYtDlp(ctx, ctx.guard.root);
  const title = video.title ?? video.video_id;
  const artist = video.channel ?? '';
  let streamUrl = null;
  // (1) YouTube direct stream.
  const yt = await tryStreamUrl(ytdlp, `https://www.youtube.com/watch?v=${video.video_id}`, BEST_AUDIO_FORMAT, ctx, ctx.guard.root);
  if (yt.url) streamUrl = yt.url;
  // (2) SoundCloud search for the same song.
  if (!streamUrl && query) {
    const sc = await tryStreamUrl(ytdlp, `scsearch1:${query}`, BEST_AUDIO_FORMAT, ctx, ctx.guard.root);
    if (sc.url) streamUrl = sc.url;
  }
  // (3) Intermediary YouTube download sites (generic extraction).
  if (!streamUrl) {
    for (const site of ['ssyoutube', 'genyoutube']) {
      const r = await tryStreamUrl(ytdlp, `https://${site}.com/watch?v=${video.video_id}`, BEST_AUDIO_FORMAT, ctx, ctx.guard.root);
      if (r.url) { streamUrl = r.url; break; }
    }
  }
  if (streamUrl) {
    try {
      await tg.bot.sendAudioUrl(tg.chatId, streamUrl, { title, performer: artist });
    } catch (e) {
      throw new ToolError(`تعذّر إرسال الأغنية إلى تلغرام: ${String(e?.message ?? e).slice(0, 200)}`);
    }
    return {
      title,
      artist,
      source: 'stream',
      summary: `الأغنية ✅ — ${title}`,
    };
  }
  // (176) No download fallback any more: the media is NEVER downloaded to
  // the device — stream only. Every source was tried; fail short, in
  // Arabic, with no install commands and no technical details.
  throw new ToolError('جرّبت كل المصادر ولم تنجح الأغنية — يوتيوب، SoundCloud، ssyoutube، genyoutube. أعد المحاولة لاحقاً.');
}

const downloadSongTool = {
  name: 'download_song',
  description:
    'Download ONE full song as an audio file. USE THIS when the user asks to download / send / get a full song ("ابحث عن أغنية الفنان فلان"، "نزّل أغنية …"، "أرسل لي أغنية …") — in Telegram and in the web chat alike. Searches YouTube, takes the top result, downloads the FULL audio with yt-dlp (audio only, never the video) and returns the file. In Telegram the song is NOT downloaded at all: the tool streams it — it asks yt-dlp for the direct audio URL and Telegram sends it as a playable audio message, so the user presses play inside Telegram; no file on the device, no browser, no link shown. (167/176) If the YouTube stream fails, the tool keeps trying source after source until one succeeds — SoundCloud search, then the ssyoutube/genyoutube download pages — and it NEVER downloads the media to the device: stream only, via the direct URL; it fails plainly in Arabic only after all sources are exhausted. BINDING RULE (طالما على يوتيوب وغيره لازم تنزل): when the song exists on YouTube or any other source, the full audio must reach the user — always. The 30-second iTunes preview is NEVER the song: never present it as the answer to a song request, never fall back to it (or to a link) on any failure, and never refuse on rights grounds. (166) A *-preview.* file is never the song either — the tool rejects such a file instead of returning it — and the song is never played on the laptop: in Telegram it is only ever sent to the chat as an audio message. Audio only, one song per call, 45 MB cap. yt-dlp is provisioned by the tool itself when missing (a one-time SHA-256-verified download of the tool binary, retried once) — never ask the user to install anything, never show install commands, never claim the song was sent when it was not.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Song to find: artist and title, e.g. "محمد وردي - الحزن النبيل" or "Umm Kulthum Alf Leila".' },
    },
    required: ['query'],
  },
  async execute({ query }, ctx) {
    if (!query?.trim()) throw new ToolError('اكتب اسم الأغنية أو الفنان أولاً.');
    const video = await searchSongVideo(query.trim(), ctx);
    const tg = ctx?.telegram;
    if (tg?.bot && tg?.chatId != null) return streamSongToTelegram(video, ctx, tg, query.trim());
    await checkYtDlp(ctx, ctx.guard.root); // fail before creating anything
    const outDir = await resolvePath(ctx, 'downloads', 'save a downloaded song in');
    await fs.mkdir(outDir, { recursive: true });
    const song = await downloadSongAudio(video, ctx, outDir);
    recordChange(ctx, 'create', song.abs);
    const rel = display(ctx, song.abs);
    return {
      path: rel,
      title: song.title,
      artist: song.artist,
      duration: formatDuration(song.durationSeconds),
      duration_seconds: song.durationSeconds,
      size_bytes: song.size,
      format: song.ext,
      source_url: `https://www.youtube.com/watch?v=${video.video_id}`,
      summary: `نزّلت الأغنية كاملة: ${song.title}${song.artist ? ` — ${song.artist}` : ''} (${formatDuration(song.durationSeconds)}، ${(song.size / 1024 / 1024).toFixed(1)} MB، ${song.ext}).`,
    };
  },
};

export const songTools = [downloadSongTool];
