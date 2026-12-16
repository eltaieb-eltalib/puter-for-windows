// yt-dlp binary resolution + provisioning (159) and direct stream URLs.
// The binary is NEVER installed on the system: resolution order is PATH
// first, then the copy bundled inside puter-agent (.puter-agent/bin/),
// then a one-time auto-download from yt-dlp GitHub releases, SHA-256
// verified against the published SHA2-256SUMS before first run (176:
// the download is retried once on failure, and its failure message never
// carries install commands — the user is never asked to install anything).
// No Python, no ffmpeg (m4a/mp4 are preferred so nothing is converted).
//
// Stream URLs (`yt-dlp -g`) are metadata-only requests: the Telegram song
// and video paths use them so nothing is ever downloaded to the device —
// Telegram's servers fetch the stream. Test seams (ctx): `ctx.httpFetch`
// replaces fetch, `ctx.songRunner` replaces process calls,
// `ctx.settings.song.ytdlp` overrides the exe,
// `ctx.settings.song.binDir` overrides the bundled-copy directory,
// `ctx.settings.song.cookiesFile` overrides the manual cookies file.
// (163) When YouTube answers a stream (or download) request with a
// sign-in / bot wall ("Sign in to confirm you're not a bot"), the call is
// retried automatically: (164) first with YouTube's own alternate player
// clients — android, ios, web — which usually pass the wall with NO
// sign-in at all, so the common case needs nothing from the user; only
// if every client fails do the 163 cookie sources follow (manual file,
// then --cookies-from-browser chrome, edge, firefox) as a last resort.
// Cookie CONTENTS are never logged, printed, or returned — only the file
// path travels in argv, and failure messages are fixed Arabic text, never
// raw stderr.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../utils/errors.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const RELEASES_API = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const GITHUB_DL = 'https://github.com/yt-dlp/yt-dlp/releases/download';

/**
 * (176) yt-dlp is missing and could not be provisioned. Short Arabic
 * only — NEVER install commands: the tool provisions yt-dlp itself
 * (one-time SHA-256-verified download, retried once on failure), and the
 * user is never asked to install anything. The old text carried
 * `pip install` / `winget install` lines and the model relayed them to
 * the user instead of provisioning — that is the live bug this replaces.
 */
export const YTDLP_MISSING =
  'تعذّر تجهيز yt-dlp تلقائياً على هذا الجهاز. أعد المحاولة لاحقاً.';

const ASSET_BY_PLATFORM = { win32: 'yt-dlp.exe', darwin: 'yt-dlp_macos', linux: 'yt-dlp' };
/** Standalone binary name for this platform (159). */
export const ytdlpAssetName = (platform = process.platform) => ASSET_BY_PLATFORM[platform] ?? 'yt-dlp';

/** Best audio without conversion (m4a/mp3/opus first, never webm when avoidable). */
export const BEST_AUDIO_FORMAT = 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[ext=opus]/bestaudio';
/** Best video Telegram can play (mp4 first). */
export const BEST_VIDEO_FORMAT = 'best[ext=mp4]/best';

/** Default bundled-copy directory: <app root>/.puter-agent/bin/. */
export function defaultBinDir() {
  const here = path.dirname(fileURLToPath(import.meta.url)); // tools/
  return path.join(here, '..', '.puter-agent', 'bin');
}
export const binDirFor = (ctx) => ctx?.settings?.song?.binDir ?? defaultBinDir();
export const bundledExe = (ctx) => path.join(binDirFor(ctx), ytdlpAssetName());

/** Default manual cookies file: <app root>/.puter-agent/cookies/youtube-cookies.txt. */
export function defaultCookiesFile() {
  const here = path.dirname(fileURLToPath(import.meta.url)); // tools/
  return path.join(here, '..', '.puter-agent', 'cookies', 'youtube-cookies.txt');
}
export const cookiesFileFor = (ctx) => ctx?.settings?.song?.cookiesFile ?? defaultCookiesFile();

/** Browsers tried in order for --cookies-from-browser (163). */
export const COOKIE_BROWSERS = ['chrome', 'edge', 'firefox'];

/**
 * YouTube player clients tried in order when the wall appears (164).
 * These are YouTube's own playback clients — the android client in
 * particular usually passes the sign-in wall with NO cookies at all, so
 * the common case needs nothing from the user. Each entry is
 * { label, extraArgs } like the cookie attempts below.
 */
export const PLAYER_CLIENTS = ['android', 'ios', 'web'];
export function playerClientAttempts() {
  return PLAYER_CLIENTS.map((client) => ({
    label: `عميل ${client}`,
    extraArgs: ['--extractor-args', `youtube:player_client=${client}`],
  }));
}

/**
 * Is this yt-dlp output YouTube's sign-in / bot wall? Matches its usual
 * wording ("Sign in to confirm you're not a bot", "sign in to confirm
 * your age", "cookies", …) — not generic failures like "Video unavailable",
 * which cookies cannot fix and must not trigger retries.
 */
export function isAuthWallError(text) {
  const t = String(text || '');
  return /sign\s*in/i.test(t)
    || /log\s*in/i.test(t)
    || /cookies?/i.test(t)
    || /not a (bot|robot)/i.test(t)
    || /confirm (you'?re|you are) not a/i.test(t)
    || /confirm your age/i.test(t)
    || /age[ -]verif/i.test(t)
    || /authenticated/i.test(t);
}

/**
 * Cookie sources for the retry chain (163), in the order they are tried.
 * The manual file comes first: it is the user's explicit choice and the
 * most reliable (a running browser locks its cookie store, so
 * --cookies-from-browser can fail while the browser is open). Each entry
 * is { label, extraArgs } — the label is the only thing ever shown to the
 * user; cookie contents never leave the file.
 */
export function cookieAttempts(ctx) {
  const attempts = [];
  const file = cookiesFileFor(ctx);
  if (file && fsSync.existsSync(file)) {
    attempts.push({ label: 'ملف الكوكيز', extraArgs: ['--cookies', file] });
  }
  for (const browser of COOKIE_BROWSERS) {
    attempts.push({ label: browser, extraArgs: ['--cookies-from-browser', browser] });
  }
  return attempts;
}

/**
 * Fixed Arabic failure message when every attempt hit the wall.
 * `tried` lists the sources actually attempted, in order, starting with
 * "بدون كوكيز". (164) Every attempt listed was made WITHOUT sign-in, and
 * the next step is optional and backup-only — the user need not do
 * anything in the common case. Names the one next step — no link, no
 * download, no preview.
 */
export function authWallMessage(tried) {
  const list = (tried?.length ? tried : ['بدون كوكيز']).join('، ');
  return 'يوتيوب طلب تسجيل الدخول لاستخراج رابط البث ("سجّل الدخول للتأكد أنك لست روبوتاً"). جرّبت بلا تسجيل دخول: '
    + `${list} — ولم ينجح أي منها.\n`
    + 'الخطوة التالية اختيارية واحتياطية فقط — لا تحتاج أن تفعل شيئاً الآن: إن أردت، سجّل دخولك في يوتيوب من متصفح Chrome على اللابتوب ثم اطلب الأغنية مجدداً، '
    + 'أو صدّر ملف cookies.txt من متصفحك وضعه في `.puter-agent/cookies/youtube-cookies.txt` ثم أعد المحاولة.';
}

/**
 * Run yt-dlp once; if YouTube answers with a sign-in / bot wall, retry
 * in this order (164, then 163): first each alternate player client
 * (android, ios, web — no sign-in needed), and only if every client
 * fails, each cookie source in turn (manual file, then
 * --cookies-from-browser chrome, edge, firefox) as a last resort.
 * Returns { result, authWall, tried } where result is the last run's
 * outcome, authWall is true only when the wall outlasted every source,
 * and tried lists the sources attempted. Non-wall failures return
 * immediately — neither clients nor cookies can fix them.
 * Cookie contents are never logged or returned.
 */
export async function runYtDlpWithCookies(ctx, ytdlp, args, cwd, timeoutMs) {
  const tried = ['بدون كوكيز'];
  let r = await runProc(ctx, ytdlp, args, cwd, timeoutMs);
  if (r.ok) return { result: r, authWall: false, tried };
  if (ctx?.signal?.aborted) return { result: r, authWall: false, tried };
  if (!isAuthWallError(`${r.stdout}\n${r.stderr}`)) return { result: r, authWall: false, tried };
  for (const att of playerClientAttempts()) {
    tried.push(att.label);
    r = await runProc(ctx, ytdlp, [...att.extraArgs, ...args], cwd, timeoutMs);
    if (r.ok) return { result: r, authWall: false, tried };
    if (ctx?.signal?.aborted) return { result: r, authWall: false, tried };
  }
  for (const att of cookieAttempts(ctx)) {
    tried.push(att.label);
    r = await runProc(ctx, ytdlp, [...att.extraArgs, ...args], cwd, timeoutMs);
    if (r.ok) return { result: r, authWall: false, tried };
    if (ctx?.signal?.aborted) return { result: r, authWall: false, tried };
  }
  return { result: r, authWall: true, tried };
}

/** Default process runner (same shape as tools/saas.js runExec). */
function defaultRunner(exe, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    execFile(exe, args, { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        spawnFailed: err?.code === 'ENOENT',
        timedOut: !!err?.killed,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

export const runProc = (ctx, exe, args, cwd, timeoutMs) =>
  (ctx?.songRunner ?? defaultRunner)(exe, args, cwd, timeoutMs);

const doFetch = (ctx) => ctx?.httpFetch ?? fetch;

/** Does this exe answer --version? */
async function probeYtDlp(ctx, exe, cwd) {
  const r = await runProc(ctx, exe, ['--version'], cwd, 15000);
  return r.ok && !r.spawnFailed;
}

/**
 * Resolve the yt-dlp executable (159): PATH first, then the bundled copy,
 * then a one-time auto-download with SHA-256 verification (176: retried
 * once on failure). Returns the exe path (or the bare command name for
 * PATH). Throws ToolError (short Arabic, no install commands) when nothing
 * works — and before anything is downloaded or any output directory is
 * created by the caller.
 */
export async function resolveYtDlp(ctx, cwd) {
  const override = ctx?.settings?.song?.ytdlp;
  if (override) {
    if (await probeYtDlp(ctx, override, cwd)) return override;
    throw new ToolError(YTDLP_MISSING);
  }
  if (await probeYtDlp(ctx, 'yt-dlp', cwd)) return 'yt-dlp';
  const bundled = bundledExe(ctx);
  if (fsSync.existsSync(bundled) && (await probeYtDlp(ctx, bundled, cwd))) return bundled;
  // One-time auto-provision (159, retried once in 176). Its own failures
  // are already short Arabic with no install commands, so they propagate
  // as-is.
  const downloaded = await provisionYtDlp(ctx);
  if (downloaded && (await probeYtDlp(ctx, downloaded, cwd))) return downloaded;
  throw new ToolError(YTDLP_MISSING);
}

/**
 * Download the standalone yt-dlp binary for this platform ONCE into
 * .puter-agent/bin/ and verify its published SHA-256 before returning it.
 * The checksum is checked BEFORE the file is written, so a bad download
 * never leaves a file behind; a failed write removes any partial file.
 * Throws ToolError (Arabic, short, no install commands) on every failure.
 * (176) A transient failure is retried ONCE: the first attempt failing
 * (network hiccup, GitHub 5xx) must not end the song — the retry is what
 * the live bot never did.
 */
export async function provisionYtDlp(ctx) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await provisionYtDlpOnce(ctx); }
    catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function provisionYtDlpOnce(ctx) {
  const fetchImpl = doFetch(ctx);
  const dir = binDirFor(ctx);
  const asset = ytdlpAssetName();
  const exePath = path.join(dir, asset);
  const fail = (why) => { throw new ToolError(`${YTDLP_MISSING}\nتعذّر تنزيل yt-dlp تلقائياً: ${why}`); };
  let rel;
  try {
    const res = await fetchImpl(RELEASES_API, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }, signal: ctx?.signal });
    if (!res || (res.status ?? 200) !== 200) fail(`GitHub رد بـ HTTP ${res?.status ?? '؟'}`);
    rel = await res.json();
  } catch (e) { if (e instanceof ToolError) throw e; fail('تعذّر الوصول إلى GitHub'); }
  const tag = rel?.tag_name;
  const assetInfo = (rel?.assets ?? []).find((a) => a?.name === asset);
  if (!tag || !assetInfo?.browser_download_url) fail('لم أجد نسخة مناسبة في الإصدار الأخير');
  let sums = '';
  try {
    const sres = await fetchImpl(`${GITHUB_DL}/${tag}/SHA2-256SUMS`, { headers: { 'User-Agent': UA }, signal: ctx?.signal });
    if ((sres?.status ?? 200) === 200 && typeof sres.text === 'function') sums = await sres.text();
  } catch { /* checksums unreachable: the check below fails instead of running unverified */ }
  const line = sums.split('\n').find((l) => l.trim().endsWith(`  ${asset}`) || l.trim().endsWith(` ${asset}`));
  const want = line?.trim().split(/\s+/)[0] ?? '';
  if (!/^[0-9a-f]{64}$/i.test(want)) fail('لم أجد المجموع الاختباري SHA-256 المنشور');
  let bytes;
  try {
    const dres = await fetchImpl(assetInfo.browser_download_url, { headers: { 'User-Agent': UA }, signal: ctx?.signal });
    if (!dres || (dres.status ?? 200) !== 200) fail(`تنزيل النسخة رد بـ HTTP ${dres?.status ?? '؟'}`);
    bytes = Buffer.from(await dres.arrayBuffer());
  } catch (e) { if (e instanceof ToolError) throw e; fail('انقطع التنزيل'); }
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got.toLowerCase() !== want.toLowerCase()) fail('المجموع الاختباري لا يطابق المنشور — لم يُحفظ الملف ولم يُشغَّل');
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(exePath, bytes);
    if (process.platform !== 'win32') await fs.chmod(exePath, 0o755).catch(() => {});
  } catch {
    await fs.rm(exePath, { force: true }).catch(() => {});
    fail('تعذّر حفظ النسخة على الجهاز');
  }
  return exePath;
}

/**
 * Try to get a direct stream URL for ANY yt-dlp URL — a YouTube watch
 * page, a SoundCloud search (`scsearch1:<query>`), an intermediary
 * download page, … Returns { url, authWall, tried, detail }: url is the
 * first http(s) line, or null when nothing was obtained; authWall is true
 * only when YouTube's sign-in / bot wall outlasted every retry (164
 * clients, then 163 cookies); detail is the tail of the failure output.
 * Never throws except when the user aborts — the caller decides whether
 * to try the next source. Non-wall failures return null immediately:
 * neither clients nor cookies can fix them.
 */
export async function tryStreamUrl(ytdlp, pageUrl, format, ctx, cwd) {
  const { result: r, authWall, tried } = await runYtDlpWithCookies(
    ctx, ytdlp, ['-g', '-f', format, '--no-playlist', '--no-warnings', pageUrl], cwd, 60000);
  if (ctx?.signal?.aborted) throw new ToolError('ألغى المستخدم الطلب.');
  if (!r.ok) return { url: null, authWall, tried, detail: (r.stderr || r.stdout || '').trim().slice(-300) };
  const first = String(r.stdout || '').split('\n').map((l) => l.trim()).find((l) => /^https?:\/\//.test(l));
  return { url: first ?? null, authWall, tried, detail: '' };
}

/**
 * Direct stream URL for a YouTube video (159): `yt-dlp -g -f <format> <url>`
 * — a small metadata request, NO download. Returns the first URL line.
 * (163/164) When YouTube answers with a sign-in / bot wall, the call is
 * retried automatically: first the alternate player clients (android,
 * ios, web — no sign-in), then the cookie sources as a last resort; if
 * every source fails it throws the Arabic auth-wall message with the
 * next step. Throws ToolError (Arabic) when the URL cannot be obtained.
 * Never falls back to downloading: the caller must fail plainly instead.
 */
export async function getStreamUrl(ytdlp, videoId, format, ctx, cwd) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const { url: stream, authWall, tried, detail } = await tryStreamUrl(ytdlp, url, format, ctx, cwd);
  if (authWall) throw new ToolError(authWallMessage(tried));
  if (!stream) {
    throw new ToolError(`تعذّر الحصول على رابط البث من يوتيوب: ${detail || 'خطأ غير معروف'}`);
  }
  return stream;
}
