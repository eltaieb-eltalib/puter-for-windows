// send_video (159): send a video as a playable Telegram video message.
// Searches YouTube, takes the top result, and sends it from its direct
// stream URL (`yt-dlp -g`) via Telegram's sendVideo — Telegram's servers
// fetch the stream and the user presses play inside Telegram. NEVER a bare
// link, NEVER the browser, NEVER a download to this device, and no download
// fallback if the stream URL fails. Telegram only: it fails plainly
// anywhere else. yt-dlp is resolved via tools/ytdlp.js (PATH, then the
// bundled copy, then a one-time SHA-256-verified download).
// Test seams (ctx): same as download_song — `ctx.httpFetch`, `ctx.songRunner`,
// `ctx.settings.song.*`; `ctx.telegram` ({ bot, chatId }) is required.
import { ToolError } from '../utils/errors.js';
import { searchSongVideo } from './song.js';
import { BEST_VIDEO_FORMAT, getStreamUrl, resolveYtDlp } from './ytdlp.js';

const sendVideoTool = {
  name: 'send_video',
  description:
    'Send a video as a playable Telegram video message. USE THIS in Telegram when the user asks to watch / play / send a video ("شغل لي فيديو عن …"، "أرسل لي فيديو …"): searches YouTube, takes the top result, and sends it as a Telegram video message from its direct stream URL — the user presses play inside Telegram. NEVER a bare link, NEVER the browser, NEVER a download to this device. If the stream fails, the tool fails plainly in Arabic and never falls back to downloading. Telegram only — it fails plainly anywhere else.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Video to find, e.g. "وثائقي عن الأهرامات" or "funny cats".' },
    },
    required: ['query'],
  },
  async execute({ query }, ctx) {
    const tg = ctx?.telegram;
    if (!tg?.bot || tg?.chatId == null) throw new ToolError('هذه الأداة تعمل في تلغرام فقط — لا يوجد محادثة تلغرام في هذه الجلسة.');
    if (!query?.trim()) throw new ToolError('اكتب اسم الفيديو أولاً.');
    const video = await searchSongVideo(query.trim(), ctx);
    const ytdlp = await resolveYtDlp(ctx, ctx.guard.root);
    const streamUrl = await getStreamUrl(ytdlp, video.video_id, BEST_VIDEO_FORMAT, ctx, ctx.guard.root);
    const title = video.title ?? video.video_id;
    try {
      await tg.bot.sendVideoUrl(tg.chatId, streamUrl, {});
    } catch (e) {
      throw new ToolError(`تعذّر إرسال الفيديو إلى تلغرام: ${String(e?.message ?? e).slice(0, 200)}`);
    }
    return { title, source: 'stream', summary: `أرسلت الفيديو كرسالة فيديو في تلغرام: ${title}. اضغط تشغيل لمشاهدته.` };
  },
};

export const videoTools = [sendVideoTool];
