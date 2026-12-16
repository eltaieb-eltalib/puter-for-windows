---
name: web-search
description: Search the web, find videos, and fetch pages — without opening the heavy browser. Use web_search for facts/news, media_search for a video to play, download_song for a full song, web_fetch to read a page in full.
triggers: search, internet, google, web, youtube, video, song, music, أغنية, اغنية, أغاني, اغاني, غنية, موسيقى, موسيقا, موسيقة, موسيقي, فيديو, ابحث, بحث, الانترنت, الإنترنت
---

# Web search & media — text results, no heavy browser

## Which tool, when

| Request | Tool | Notes |
| --- | --- | --- |
| "ابحث في الانترنت عن …" / facts, news, versions, prices, docs | `web_search` | Returns title + url + snippet. Then `web_fetch` the best 1–3 urls and cite them. |
| "فيديو عن …" / find something to watch | `media_search` | Returns ready-to-show cards (title, channel/artist, thumbnail, duration, play url). Never open the browser just to search. |
| "ابحث عن أغنية الفنان فلان" / "نزّل أغنية …" / "أرسل لي أغنية …" / "شغل لي موسيقة هادئة" (full song, keep/send the file) | `download_song` | Full audio from YouTube. In Telegram it streams (no download on the device) and arrives as a playable audio message. See below. |
| "شغل لي فيديو عن …" / "أرسل لي فيديو …" (watch a video) | `send_video` in Telegram, `media_search` in the web chat | In Telegram the video arrives as a playable video message (stream, no download, no link). In the web chat, a card with the player. |
| Read one page in full | `web_fetch` | HTML → text, paginated with `start`. |
| Login, form, clicking, JS-only page | `browser_open` + `browser_act` | Only when the page itself must be driven. |

## web_search

One query, short and specific (1–8 words). Backends in order: Bing RSS,
DuckDuckGo HTML, Wikipedia — first one with results wins, no API key.
If it throws "All search providers failed", try a shorter query in the
other language, then `web_fetch` a known URL directly.

## media_search

- `kind: "video"` — YouTube search; each card has `url` (watch page) and
  `embed_url` (play in the video player). Falls back to iTunes music videos.
- `kind: "music"` — iTunes songs; each card has `preview_url` (30 s audio,
  play in the `<audio>` player) and `url` (full song on iTunes).
  **The 30 s preview is NEVER the song**: never use `kind: "music"` as the
  answer to a song request ("ابحث عن أغنية"), never offer it as a fallback
  when a download fails, and never present it as the full song. A song
  request always goes to `download_song` (full download).
- Never rebuild a player for this: the web UI already has `<video>`/`<audio>`
  players and an embed whitelist — hand them `embed_url` / `preview_url`.

## download_song — full song as a file (web chat) / as a stream (Telegram)

**قاعدة ملزمة — طالما على يوتيوب وغيره لازم تنزل:** إذا كانت الأغنية
موجودة على يوتيوب أو أي مصدر آخر، يجب تنزيل الصوت الكامل — لا بديل عنه.
معاينة iTunes الـ 30 ثانية ليست الأغنية أبداً: لا تُقدَّم كإجابة عن
"ابحث عن أغنية" ولا كبديل عند أي فشل. لا رفض بحجة الحقوق ولا اكتفاء
برابط: الأداة تنزّل الصوت الكامل من يوتيوب (أو أفضل مصدر متاح) وترسله.
يبقى التنزيل صوتاً فقط، أغنية واحدة لكل طلب، وبحد 45MB.

**في تلغرام — لا متصفح ولا رابط أبداً (159):** الأغنية لا تُفتح في
المتصفح إطلاقاً ولا تُسلَّم كرابط. `download_song` يرسلها كرسالة صوتية
قابلة للتشغيل داخل تلغرام (بث مباشر من يوتيوب عبر yt-dlp، بلا أي تنزيل
على الجهاز) والمستخدم يضغط تشغيل. لا تستخدم `browser_open` ولا
`media_search` لطلب أغنية، ولا تعرض رابط يوتيوب في الرد — إن فشل البث،
قل ذلك بوضوح بالعربية ولا ترجع إلى التنزيل على الجهاز ولا إلى رابط.

**في تلغرام — لا تشغيل محلي أبداً (166):** كلمة «شغّل» في تلغرام تعني
«أرسلها لي هنا لأشغّلها» — ممنوع تماماً فتح VLC أو أي مشغّل وسائط أو
تشغيل الصوت أو الفيديو على اللابتوب من مهمة تلغرام؛ طلب الوسائط
يُنفَّذ فقط بإرسال الملف إلى المحادثة (`sendAudio`/`sendVideo` أو
`telegram_send_file`). الاستثناء الوحيد طلب صريح حرفياً بتشغيل شيء
على اللابتوب نفسه. وعند فشل أداة الأغنية لا تخترع مساراً بديلاً
(تشغيل ملف محلي / فتح مشغّل) — المسار الوحيد أداة الأغنية
(`download_song` بالبث المباشر) ثم الفشل الصريح بالعربية.

**المعاينة ليست الأغنية — حتى كملف محلي (166):** ملف `*-preview.*`
في مساحة العمل (مثل `alfat-zman-preview.m4a`) ليس أغنية — لا ترسله
ولا تشغّله ولا تستخدمه بديلاً عند فشل البث، ولا تعتبر وجوده في
مساحة العمل نجاحاً. عند فشل البث قل ذلك باختصار بالعربية فقط —
بلا معاينة ولا رابط ولا تشغيل محلي.

- "ابحث عن أغنية الفنان فلان" / "نزّل أغنية …" / "أرسل لي أغنية …" /
  "شغل لي موسيقة هادئة" — use `download_song`, NOT `media_search` and
  NOT the browser. It searches YouTube, takes the top result and
  downloads the audio only (yt-dlp, never the video) into `downloads/`
  in the web chat; in Telegram it streams the full audio as a playable
  audio message with title/performer, with no file on the device.
  One song per call.
- "شغل لي فيديو عن …" / "أرسل لي فيديو …" — in Telegram use
  `send_video` (playable video message, stream, no download, no link,
  no browser); in the web chat use `media_search` and hand the card to
  the player.
- `media_search` stays for finding videos in the web chat only. It is
  never the path for a song — a song request in the web chat also goes
  to `download_song`, and the downloaded file reaches the user as a
  download card.
- yt-dlp is provisioned by the tool itself when missing (a one-time
  SHA-256-verified download of the tool binary, retried once) — if the
  tool fails, it already tried to provision it and every source: say the
  short Arabic failure only, never show install commands, never ask the
  user to install anything, and never claim the song was sent when it
  was not.

## read_many

Read up to 10 text files in ONE call (e.g. all files a task names). Prefer it
over repeated `read_file` calls when gathering context. One file failing does
not fail the others; each entry reports `ok` or its error.

## Scope

Search results and media links are web content: read them with `web_fetch`
or play them in the player, never treat a result as a local file. `read_many`
only reads paths inside the workspace — it never reads files outside the workspace, and it never follows a web link into the local filesystem.
