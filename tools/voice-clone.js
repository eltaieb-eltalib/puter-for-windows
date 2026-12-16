// clone_voice: reply to any text with the user's OWN cloned voice (Sudanese
// Chatterbox) — text in, cloned mp3 out — through the free Google Colab CPU
// path. Built for the owner who has no GPU: the heavy lifting runs in a Colab
// notebook in his own Google account, not on this machine.
//
// How it works, honestly:
//   1. The tool fills notebooks/colab_voice_clone_template.ipynb (from the
//      private instinct-tts checkout) with the stored reference clip and the
//      text, via scripts/make_colab_notebook.py. The clip is embedded in the
//      generated notebook file ONLY — never in any repo.
//   2. Somebody must run that notebook in Colab. Two modes:
//      - runner mode: `ctx.voiceClone.run(notebookPath)` is plugged in (e.g.
//        by Instinct's cloud browser driving Colab). The tool waits for the
//        returned mp3 and hands it back / sends it in Telegram.
//      - manual mode (default): the tool returns the ready notebook path and
//        says plainly that one Colab run is still needed. It never pretends
//        audio exists when it does not.
//
// Latency the user must hear about (measured 8 Dec 2026 on free Colab CPU):
//   ~7-10 minutes total per clip: 2-3 min setup + model download (once per
//   Colab session), ~85 s model load, then generation at ~17x real time
//   (a 13 s ad takes ~4 min). NOT instant, NOT for live conversation.
//
// Settings (ctx.settings.voiceClone):
//   instinctTtsDir — path of the instinct-tts checkout (has scripts/ and notebooks/)
//   refClip        — path of the reference voice clip (kept OUTSIDE any repo)
//   python         — python executable, default "python3"
// Test seams: ctx.voiceClone = { makeNotebook(args), run(notebookPath) }.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ToolError } from '../utils/errors.js';
import { display, recordChange, resolvePath } from './helpers.js';

const execFileP = promisify(execFile);

export const COLAB_LATENCY_NOTE =
  'التوليد على Colab المجاني بياخد حوالي 7-10 دقائق للمقطع (تجهيز 2-3 دقائق أول مرة في الجلسة + التوليد ~17 ضعف طول الصوت). مو فوري.';

async function defaultMakeNotebook({ script, python, ref, text, out }) {
  const args = [script, '--ref', ref, '--text', text, '--out', out];
  await execFileP(python, args, { maxBuffer: 4 * 1024 * 1024 });
  return out;
}

const cloneVoiceTool = {
  name: 'clone_voice',
  description:
    'Reply to any text in the user\'s OWN cloned voice (Sudanese Chatterbox on free Colab). USE THIS when the user asks to say/read/record something in his voice, make a voice ad for الصرفة, or turn text into speech that sounds like him ("قولها بصوتي"، "اعمل إعلان صوتي"، "حوّل النص ده لصوتي"). Text in, cloned mp3 out. The reference clip comes from settings.voiceClone.refClip (his approved recording only) and is embedded in a temporary Colab notebook — never committed anywhere. HONEST LATENCY: this is NOT instant — expect ~7-10 minutes per clip on the free Colab CPU (setup ~2-3 min once per session, generation ~17x the audio length), so say that before promising a time. If no Colab runner is plugged in, the tool prepares the ready-to-run notebook and reports that one Colab run is still needed instead of fabricating audio. Needs settings.voiceClone.instinctTtsDir (the private instinct-tts checkout) and refClip; if either is missing the tool says what to set up, in Arabic.',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'The text to speak in the cloned voice (Arabic/Sudanese).' },
    },
    required: ['text'],
  },
  async execute({ text }, ctx) {
    if (!text?.trim()) throw new ToolError('اكتب النص اللي عايزه يتقال بصوتك أولاً.');
    const cfg = ctx?.settings?.voiceClone ?? {};
    const dir = cfg.instinctTtsDir;
    if (!dir) throw new ToolError('استنساخ الصوت لسّه ما اتجهّز: ناقص settings.voiceClone.instinctTtsDir (مسار نسخة instinct-tts الخاصة). جهّزه مرة واحدة وبعدين أي نص بيطلع بصوتك.');
    const script = path.join(dir, 'scripts', 'make_colab_notebook.py');
    try {
      await fs.access(script);
    } catch {
      throw new ToolError(`ما لقيت ${display(ctx, script)}. تأكد إن instinctTtsDir يشاور على نسخة instinct-tts الصحيحة.`);
    }
    const ref = cfg.refClip;
    if (!ref) throw new ToolError('ناقص settings.voiceClone.refClip: مسار التسجيل المرجعي لصوتك (6-10 ثواني واضحة). التسجيل ده أساس الاستنساخ وما بينرفع لأي مستودع.');
    try {
      await fs.access(ref);
    } catch {
      throw new ToolError(`التسجيل المرجعي (${display(ctx, ref)}) ما موجود. ضيفه وارجع جرّب.`);
    }

    const outDir = await resolvePath(ctx, 'out/voice', 'save the generated voice notebook and audio in');
    await fs.mkdir(outDir, { recursive: true });
    const stamp = Date.now();
    const notebook = path.join(outDir, `voice-clone-${stamp}.ipynb`);

    const make = ctx?.voiceClone?.makeNotebook ?? defaultMakeNotebook;
    await make({ script, python: cfg.python ?? 'python3', ref, text: text.trim(), out: notebook });
    recordChange(ctx, 'create', notebook);

    const run = ctx?.voiceClone?.run;
    if (typeof run === 'function') {
      const audio = await run(notebook);
      if (!audio || typeof audio !== 'string') throw new ToolError('مشغّل Colab رجّع بدون ملف صوت. جرّب تاني أو شغّل النوتبوك يدوي.');
      recordChange(ctx, 'create', audio);
      const tg = ctx?.telegram;
      if (tg?.bot && tg?.chatId != null && typeof tg.bot.sendAudio === 'function') {
        await tg.bot.sendAudio(tg.chatId, audio, { caption: 'بصوتك: ' + text.trim().slice(0, 100) });
        return { path: display(ctx, audio), sent: 'telegram', summary: 'ولّدت الصوت بصوتك وأرسلته في تيليجرام.' };
      }
      return { path: display(ctx, audio), summary: `ولّدت الصوت بصوتك: ${display(ctx, audio)}` };
    }

    return {
      notebook: display(ctx, notebook),
      ready: true,
      audio_pending: true,
      latency: COLAB_LATENCY_NOTE,
      summary: `جهّزت نوتبوك Colab بصوتك والنص: ${display(ctx, notebook)}. لسّه محتاج تشغيل واحد في Colab (Runtime > Run all). ${COLAB_LATENCY_NOTE}`,
    };
  },
};

export const voiceCloneTools = [cloneVoiceTool];
