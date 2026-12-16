// telegram_send_file (155): the agent's explicit tool for sending a file to
// the current Telegram chat. Registered only when the Telegram channel runs
// (index.js, --telegram) — it does not exist in the web/terminal chat.
//
// The tool reads ctx.telegram ({ bot, chatId, sentFiles }), which the
// channel sets per task (channels/telegram.js runTask). Audio goes via
// sendAudio (native player, title/performer), images via sendPhoto, everything
// else via sendDocument. 45 MB cap. Files the tool sends are recorded in
// sentFiles so the channel's automatic send-back never sends them twice.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { display, recordChange, resolvePath } from './helpers.js';
import { MAX_FILE } from '../channels/telegram.js';

const AUDIO_EXTS = new Set(['m4a', 'mp3', 'ogg', 'opus', 'wav', 'flac']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

export function createTelegramSendFileTool(bot) {
  return {
    name: 'telegram_send_file',
    description:
      'Send a file from the workspace to the current Telegram chat. USE THIS in Telegram whenever the user asked for a file to be sent, or a task produced a file they should receive (an app build, a document, a song, a picture): the file arrives in the chat as a Telegram message — audio as a playable audio message, images inline, everything else as a document. It does NOT download anything to the user\'s phone by itself; the user presses play / opens it in Telegram. One file per call, workspace-relative path, 45 MB cap. Only available in Telegram — it fails plainly anywhere else.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path of the file to send, e.g. "CustomerManager.apk", "downloads/song.m4a" or "report.docx".' },
        caption: { type: 'string', description: 'Optional short caption shown with the file.' },
        title: { type: 'string', description: 'Optional title for audio files (shown in the Telegram player).' },
        performer: { type: 'string', description: 'Optional performer/artist for audio files (shown in the Telegram player).' },
      },
      required: ['path'],
    },
    async execute({ path: p, caption, title, performer }, ctx) {
      const tg = ctx?.telegram;
      if (!tg?.bot || tg?.chatId == null) throw new ToolError('هذه الأداة تعمل في تلغرام فقط — لا يوجد محادثة تلغرام في هذه الجلسة.');
      if (!p?.trim()) throw new ToolError('اكتب مسار الملف أولاً.');
      const abs = await resolvePath(ctx, p.trim(), 'send a file to Telegram');
      // (177) Internal files are never sent: spill files, settings,
      // memory — anything under a hidden directory (.puter-agent/…).
      // The live bot once sent two spill files (mxez9xmd-ufum-*.txt) nobody
      // asked for because the model saw their spill pointer in context and
      // decided they were the deliverable. Only the file the user asked
      // for, or the requested deliverable, is ever sent.
      const relFromRoot = path.relative(ctx.guard.root, abs);
      if (relFromRoot.split(path.sep).some((s) => s.startsWith('.'))) {
        throw new ToolError('ملفات النظام الداخلية (.puter-agent/…، ملفات spill) لا تُرسل أبداً — أرسل فقط الملف الذي طلبه المستخدم أو المنجَز المطلوب.');
      }
      const st = await fs.stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new ToolError(`الملف غير موجود: ${p}`);
      if (st.size > MAX_FILE) {
        throw new ToolError(`الملف أكبر من 45 ميغابايت (${(st.size / 1024 / 1024).toFixed(1)} MB) وتلغرام لا يقبله. قسّمه أو أرسل نسخة أصغر.`);
      }
      const ext = (path.extname(abs) || '').slice(1).toLowerCase();
      let ok;
      try {
        if (AUDIO_EXTS.has(ext)) ok = await tg.bot.sendAudio(tg.chatId, abs, { title, performer, caption });
        else if (IMAGE_EXTS.has(ext)) ok = await tg.bot.sendPhoto(tg.chatId, abs, { caption });
        else ok = await tg.bot.sendFile(tg.chatId, abs, { caption });
      } catch (e) {
        throw new ToolError(`تعذّر إرسال الملف إلى تلغرام: ${String(e?.message ?? e).slice(0, 200)}`);
      }
      if (!ok) throw new ToolError('تعذّر إرسال الملف إلى تلغرام (خارج مساحة العمل أو غير موجود).');
      tg.sentFiles?.add(abs);
      recordChange(ctx, 'send', abs);
      const rel = display(ctx, abs);
      return { path: rel, sent: true, size_bytes: st.size, summary: `أرسلت الملف إلى تلغرام: ${rel} (${(st.size / 1024 / 1024).toFixed(1)} MB).` };
    },
  };
}
