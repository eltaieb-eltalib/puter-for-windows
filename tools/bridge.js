// (203) pc_bridge / phone_bridge: reach the user's own Windows PC and Android
// phone through the instinct-bridge relays that run on this server.
//   PC relay    : PUTER_PC_BRIDGE_URL    (default http://127.0.0.1:8787)
//   phone relay : PUTER_PHONE_BRIDGE_URL (default http://127.0.0.1:8788)
//   token       : PUTER_BRIDGE_TOKEN, or the file named by PUTER_BRIDGE_TOKEN_FILE
// The token is read per call, never logged, never put in a tool result.
// Test seams: ctx.bridgeFetch (fetch), ctx.bridgeEnv (env), ctx.bridgeSleep.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { setPendingScreenshot } from '../core/screen-image.js';

/** (214/235) Device routing. The owner reaches his own devices (no member tag).
 * A member reaches ONLY devices he paired from his account page: his Telegram
 * chat resolves to his user id, which the relay matches to his paired device.
 * A member with no paired device is told to pair first — he can never land on
 * the owner's or another member's device. */
export function memberIdOf(ctx) {
  const tg = ctx?.telegram;
  if (!tg?.ownerId || String(tg.chatId) === String(tg.ownerId)) return null; // owner, CLI, web
  const store = globalThis.__puterWeb?.store;
  const user = store?.byTelegram(String(tg.chatId));
  if (!user) throw new ToolError('اربط حسابك بتيليجرام أولا من صفحة حسابك.');
  return user.id;
}

const DEFAULT_URLS = { pc: 'http://127.0.0.1:8787', phone: 'http://127.0.0.1:8788' };
const LABEL = { pc: 'الكمبيوتر', phone: 'التلفون' };
const MAX_OUT = 6000;

async function readToken(env) {
  if (env.PUTER_BRIDGE_TOKEN) return env.PUTER_BRIDGE_TOKEN.trim();
  if (env.PUTER_BRIDGE_TOKEN_FILE) {
    try { return (await fs.readFile(env.PUTER_BRIDGE_TOKEN_FILE, 'utf8')).trim(); } catch { /* fall through */ }
  }
  throw new ToolError('الاتصال بالجهاز غير مفعّل على السيرفر (مافي مفتاح).');
}

const clip = (s, n = MAX_OUT) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}\n[تم اختصار الناتج الخام للأداة فقط: ${t.length} حرف — اطلب الباقي بأمر أضيق]` : t;
};

/** One bridge command: POST it, then wait for its result. Never re-sends (a command whose result is unknown may have run). */
export async function bridgeRun(which, type, args, ctx = {}, { waitSeconds = 45 } = {}) {
  if (ctx?.telegram) ctx.telegram.fullReply = true; // device answers (lists, counts) are sent whole, never cut to one line
  const memberId = memberIdOf(ctx); // first: an unlinked member is refused before any server config matters
  const env = ctx.bridgeEnv ?? process.env;
  const doFetch = ctx.bridgeFetch ?? fetch;
  const sleep = ctx.bridgeSleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const base = (env[which === 'pc' ? 'PUTER_PC_BRIDGE_URL' : 'PUTER_PHONE_BRIDGE_URL'] || DEFAULT_URLS[which]).replace(/\/+$/, '');
  const token = await readToken(env);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  let res;
  try {
    res = await doFetch(`${base}/v1/commands`, { method: 'POST', headers, body: JSON.stringify({ type, args: args ?? {}, kind: which, ...(memberId ? { member_id: memberId } : {}) }), signal: AbortSignal.timeout(15000) });
  } catch {
    throw new ToolError(`ما قدرت أوصل لخدمة ${LABEL[which]} الآن.`);
  }
  if (res.status === 409) throw new ToolError(`ما عندك جهاز مربوط — من صفحة حسابك اضغط «اربط جهازك الكمبيوتر» أو «اربط هاتفك».`);
  if (!res.ok) throw new ToolError(`خدمة ${LABEL[which]} رفضت الأمر (${res.status}).`);
  const { id } = await res.json();
  if (!id) throw new ToolError(`خدمة ${LABEL[which]} ما رجّعت رقم للأمر.`);
  const deadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < deadline) {
    let r;
    try {
      r = await doFetch(`${base}/v1/commands/${encodeURIComponent(id)}?wait=20`, { headers, signal: AbortSignal.timeout(30000) });
    } catch { await sleep(1000); continue; }
    if (!r.ok) throw new ToolError(`ما قدرت أقرأ نتيجة الأمر (${r.status}).`);
    const j = await r.json();
    if (j.status === 'done') return j;
    if (j.status === 'error' || j.status === 'failed' || j.status === 'cancelled') throw new ToolError(`فشل الأمر على ${LABEL[which]}: ${clip(j.error ?? j.status, 300)}`);
    await sleep(500);
  }
  throw new ToolError(`${LABEL[which]} ما ردّ في الوقت المحدد (ممكن الجهاز مطفي أو الاتصال بطيء) — الأمر قد يكون اشتغل، ما أعيده تلقائياً.`);
}

/** Is a device bridge configured AND its client online right now? (208) Device routing
 * depends on this: with no connected device the bot answers about the server instead. */
export async function probeBridge(which, { env = process.env, fetchImpl = fetch, timeoutMs = 3500, memberId = null } = {}) {
  let token;
  try { token = await readToken(env); } catch { return { configured: false, online: false }; }
  const base = (env[which === 'pc' ? 'PUTER_PC_BRIDGE_URL' : 'PUTER_PHONE_BRIDGE_URL'] || DEFAULT_URLS[which]).replace(/\/+$/, '');
  try {
    const res = await fetchImpl(`${base}/v1/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { configured: true, online: false };
    const j = await res.json().catch(() => ({}));
    // (235) A member's "device online" is HIS paired device, never the owner's.
    if (memberId) {
      const cl = (j.clients ?? []).find((c) => c.member_id === String(memberId) && c.kind === (which === 'phone' ? 'phone' : 'pc'));
      return { configured: true, online: cl?.online === true };
    }
    // (248) The owner's phone and PC are separate slots now: online means HIS
    // device of THIS kind (fall back to the legacy single-device flag).
    const want = which === 'phone' ? 'phone' : 'pc';
    if (Array.isArray(j.clients) && j.clients.length) {
      const own = j.clients.find((c) => !c.member_id && (c.kind ?? 'pc') === want) ?? (which === 'phone' ? j.clients.find((c) => !c.member_id) : undefined); // phone relay: a legacy-paired phone counts
      return { configured: true, online: own?.online === true };
    }
    return { configured: true, online: j.client_online === true };
  } catch { return { configured: true, online: false }; }
}

function relayBase(which, env) {
  return (env[which === 'pc' ? 'PUTER_PC_BRIDGE_URL' : 'PUTER_PHONE_BRIDGE_URL'] || DEFAULT_URLS[which]).replace(/\/+$/, '');
}

/** Push a workspace file to the device (agent -> relay -> client 'upload'). */
async function sendFileToDevice(which, localAbs, destPath, ctx) {
  const env = ctx.bridgeEnv ?? process.env;
  const doFetch = ctx.bridgeFetch ?? fetch;
  const token = await readToken(env);
  const base = relayBase(which, env);
  const bytes = await fs.readFile(localAbs);
  if (bytes.length > 45 * 1024 * 1024) throw new ToolError('الملف أكبر من 45 ميغابايت.');
  const up = await doFetch(`${base}/v1/files?name=${encodeURIComponent(path.basename(localAbs))}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: bytes, signal: AbortSignal.timeout(60000) });
  if (!up.ok) throw new ToolError(`ما قدرت أرفع الملف لخدمة ${LABEL[which]} (${up.status}).`);
  const { file_id } = await up.json();
  if (!file_id) throw new ToolError('خدمة الجهاز ما رجّعت رقم للملف.');
  await bridgeRun(which, 'upload', { file_id, path: destPath, overwrite: true }, ctx, { waitSeconds: 120 });
  return { path: destPath, size: bytes.length };
}

/** Pull a file from the device into the workspace (client 'download' -> relay -> agent). */
async function fetchFileFromDevice(which, devicePath, ctx) {
  const env = ctx.bridgeEnv ?? process.env;
  const doFetch = ctx.bridgeFetch ?? fetch;
  const j = await bridgeRun(which, 'download', { path: devicePath }, ctx, { waitSeconds: 120 });
  const fid = j.files?.[0];
  if (!fid) throw new ToolError('الجهاز ما رجّع الملف.');
  const token = await readToken(env);
  const base = relayBase(which, env);
  const res = await doFetch(`${base}/v1/files/${encodeURIComponent(fid)}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new ToolError(`ما قدرت أنزّل الملف من الخدمة (${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const name = path.basename(String(devicePath).replace(/[\\/]+$/, '')) || `file-${Date.now()}`;
  // Workspace root (NOT .puter-agent): a file pulled from his device is the task's
  // deliverable — the Telegram send-back must be able to deliver it (177 excludes internal files).
  const rel = path.join('device-files', `${Date.now()}-${name}`);
  const abs = path.join(ctx.guard.root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, bytes);
  return { path: rel, size: bytes.length };
}

/** Screenshot the device screen into the workspace and mark it as the current shot,
 * so the model SEES it on the next step (Savant vision) and Telegram can send it. */
async function grabScreenshot(which, ctx) {
  const j = await bridgeRun(which, 'screenshot', { format: 'jpeg', scale: 0.6, quality: 65 }, ctx, { waitSeconds: 60 });
  const fid = j.files?.[0];
  if (!fid) throw new ToolError('ما جات صورة من الجهاز.');
  const env = ctx.bridgeEnv ?? process.env;
  const doFetch = ctx.bridgeFetch ?? fetch;
  const token = await readToken(env);
  const base = relayBase(which, env);
  const res = await doFetch(`${base}/v1/files/${encodeURIComponent(fid)}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new ToolError(`ما قدرت أنزّل اللقطة (${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const rel = path.join('.puter-agent', 'shots', `${which}-${Date.now()}.jpg`);
  const abs = path.join(ctx.guard.root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, bytes);
  setPendingScreenshot(rel, ctx?.shotSlot);
  return { path: rel, bytes: bytes.length };
}

const psQuote = (s) => String(s).replace(/'/g, "''");

const DESKTOP_SCRIPT = `$d=[Environment]::GetFolderPath('Desktop');$p=[Environment]::GetFolderPath('CommonDesktopDirectory');
$items=@(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue|Where-Object{$_.Name -ne 'desktop.ini'});
$pub=@(Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue|Where-Object{$_.Name -ne 'desktop.ini'});
$o=[ordered]@{path=$d;count=$items.Count;folders=@($items|Where-Object{$_.PSIsContainer}).Count;files=@($items|Where-Object{!$_.PSIsContainer}).Count;shared_count=$pub.Count;names=@($items|Select-Object -First 80 -ExpandProperty Name)};
$o|ConvertTo-Json -Compress`;

const pcTool = {
  name: 'pc_bridge',
  description:
    'FULL control of the USER\'S OWN Windows PC (his laptop/computer/desktop / جهازي / الكمبيوتر / سطح المكتب / ملفاتي) through the bridge — same powers as his assistant: see the screen, drive mouse and keyboard, open apps and files, move files both ways, run PowerShell. USE THIS — never the server tools — for anything about his PC; the server workspace is NOT his PC. Actions: "ping"; "list_desktop"; "list_dir" (path); "run_command" (command = PowerShell); "screenshot" (see his screen now — the image comes back to you); "read_screen" (UI text of the foreground window); "list_windows"; "focus_window" (title); "open_app" (program, args); "open_file" (path); "open_url" (url); "click" (x,y); "type_text" (text); "press_key" (keys, SendKeys syntax like ^s or {ENTER}); "scroll" (x,y,delta); "clipboard" (clip_action: get|set, text); "upload_file" (path = file in the workspace, dest = Windows path it goes to); "download_file" (path = Windows path — the file lands in the workspace so you can read or send it). Clicks/keys show on his screen immediately; before typing or clicking look at a fresh "screenshot" first. NEVER type, paste or relay passwords or PINs from the chat — his standing rule. The PC may be offline or slow: if the tool fails, say so in one short Sudanese sentence — never fall back to the server\'s files.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['ping', 'list_desktop', 'list_dir', 'run_command', 'screenshot', 'read_screen', 'list_windows', 'focus_window', 'open_app', 'open_file', 'open_url', 'click', 'type_text', 'press_key', 'scroll', 'clipboard', 'upload_file', 'download_file'], description: 'What to do on the PC.' },
      path: { type: 'string', description: 'Windows path for list_dir/open_file/download_file, or workspace file for upload_file.' },
      dest: { type: 'string', description: 'Windows destination path for upload_file.' },
      command: { type: 'string', description: 'PowerShell command for run_command (read-only unless the user asked for a change).' },
      timeout_s: { type: 'number', description: 'run_command timeout in seconds (default 40, max 600).' },
      title: { type: 'string', description: 'Window title for focus_window.' },
      program: { type: 'string', description: 'Program name/path for open_app.' },
      url: { type: 'string', description: 'URL for open_url.' },
      text: { type: 'string', description: 'Text for type_text.' },
      keys: { type: 'string', description: 'SendKeys syntax for press_key, e.g. ^s, %f, {ENTER}.' },
      x: { type: 'number' }, y: { type: 'number' }, delta: { type: 'number', description: 'Wheel delta for scroll.' },
      clip_action: { type: 'string', description: 'get or set for clipboard.' },
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments for open_app.' },
    },
    required: ['action'],
  },
  async execute({ action, path: p, dest, command, timeout_s, title, program, url, text, keys, x, y, delta, clip_action, args }, ctx) {
    if (action === 'ping') {
      const j = await bridgeRun('pc', 'ping', {}, ctx, { waitSeconds: 20 });
      return { online: true, version: j.result?.version ?? null, summary: 'الكمبيوتر شغال ومتصل.' };
    }
    if (action === 'list_desktop') {
      const j = await bridgeRun('pc', 'run_command', { command: DESKTOP_SCRIPT, timeout_s: 30 }, ctx);
      let data = null;
      try { data = JSON.parse(String(j.result?.stdout ?? '').trim()); } catch { /* raw below */ }
      if (!data) return { raw: clip(j.result?.stdout) };
      return { ...data, summary: `سطح المكتب: ${data.count} عنصر (${data.files} ملف و${data.folders} مجلد).` };
    }
    if (action === 'list_dir') {
      if (!p?.trim()) throw new ToolError('اكتب مسار المجلد.');
      const script = `$i=@(Get-ChildItem -LiteralPath '${psQuote(p.trim())}' -Force -ErrorAction Stop);[ordered]@{count=$i.Count;names=@($i|Select-Object -First 100 -ExpandProperty Name)}|ConvertTo-Json -Compress`;
      const j = await bridgeRun('pc', 'run_command', { command: script, timeout_s: 30 }, ctx);
      try { return JSON.parse(String(j.result?.stdout ?? '').trim()); } catch { return { raw: clip(j.result?.stdout), error: clip(j.result?.stderr, 300) }; }
    }
    if (action === 'run_command') {
      if (!command?.trim()) throw new ToolError('اكتب الأمر.');
      const tmo = Math.min(Math.max(Number(timeout_s) || 40, 5), 600);
      const j = await bridgeRun('pc', 'run_command', { command, timeout_s: tmo }, ctx, { waitSeconds: tmo + 30 });
      const err = String(j.result?.stderr ?? '').startsWith('#< CLIXML') ? '' : j.result?.stderr;
      return { exit: j.result?.exit ?? null, stdout: clip(j.result?.stdout), stderr: clip(err, 1000) };
    }
    if (action === 'screenshot') {
      const r = await grabScreenshot('pc', ctx);
      return { ...r, summary: 'أخذت لقطة من شاشة الكمبيوتر — شوفها وكمل على أساسها.' };
    }
    if (action === 'read_screen') {
      const j = await bridgeRun('pc', 'read_window', {}, ctx);
      const raw = JSON.stringify(j.result ?? null);
      return raw.length > MAX_OUT ? { result_text: clip(raw), truncated_for_tool_only: true } : { result: j.result ?? null };
    }
    if (action === 'list_windows') {
      const j = await bridgeRun('pc', 'list_windows', {}, ctx);
      const wins = (j.result?.windows ?? []).map((w) => w.title).filter(Boolean);
      return { windows: wins, summary: `${wins.length} نافذة مفتوحة.` };
    }
    if (action === 'focus_window') {
      if (!title?.trim()) throw new ToolError('اكتب عنوان النافذة.');
      const j = await bridgeRun('pc', 'focus_window', { title: title.trim() }, ctx);
      return { focused: j.result?.focused === true, window: j.result?.window ?? null };
    }
    if (action === 'open_app') {
      if (!program?.trim()) throw new ToolError('اكتب اسم البرنامج.');
      await bridgeRun('pc', 'open', { program: program.trim(), args: Array.isArray(args) ? args : [] }, ctx);
      return { opened: program.trim(), summary: `فتحت ${program.trim()} على الكمبيوتر.` };
    }
    if (action === 'open_file') {
      if (!p?.trim()) throw new ToolError('اكتب مسار الملف.');
      await bridgeRun('pc', 'open_file', { path: p.trim() }, ctx);
      return { opened: p.trim() };
    }
    if (action === 'open_url') {
      if (!url?.trim()) throw new ToolError('اكتب الرابط.');
      await bridgeRun('pc', 'open_url', { url: url.trim() }, ctx);
      return { opened: url.trim() };
    }
    if (action === 'click') {
      if (typeof x !== 'number' || typeof y !== 'number') throw new ToolError('النقر يحتاج x و y.');
      await bridgeRun('pc', 'click', { x, y }, ctx);
      return { clicked: [x, y] };
    }
    if (action === 'type_text') {
      if (!text) throw new ToolError('اكتب النص.');
      await bridgeRun('pc', 'type', { text }, ctx);
      return { typed: text.length };
    }
    if (action === 'press_key') {
      if (!keys?.trim()) throw new ToolError('اكتب المفاتيح.');
      await bridgeRun('pc', 'key', { keys: keys.trim() }, ctx);
      return { pressed: keys.trim() };
    }
    if (action === 'scroll') {
      const j = await bridgeRun('pc', 'scroll', { x: x ?? 0, y: y ?? 0, delta: delta ?? -3 }, ctx);
      return { scrolled: true };
    }
    if (action === 'clipboard') {
      if (clip_action === 'set') {
        if (!text) throw new ToolError('اكتب النص.');
        await bridgeRun('pc', 'run_command', { command: `Set-Clipboard -Value '${psQuote(text)}'`, timeout_s: 15 }, ctx);
        return { set: true };
      }
      const j = await bridgeRun('pc', 'run_command', { command: 'Get-Clipboard -Raw', timeout_s: 15 }, ctx);
      return { text: clip(j.result?.stdout, 2000) };
    }
    if (action === 'upload_file') {
      if (!p?.trim() || !dest?.trim()) throw new ToolError('الرفع يحتاج path (ملف الوك سبيس) و dest (مسار ويندوز).');
      const abs = path.resolve(ctx.guard.root, p.trim());
      const r = await sendFileToDevice('pc', abs, dest.trim(), ctx);
      return { ...r, summary: `رفعت الملف لجهازك: ${r.path}` };
    }
    if (action === 'download_file') {
      if (!p?.trim()) throw new ToolError('اكتب مسار الملف على الجهاز.');
      const r = await fetchFileFromDevice('pc', p.trim(), ctx);
      return { ...r, summary: `جبت الملف من جهازك: ${r.path}` };
    }
    throw new ToolError('إجراء غير معروف.');
  },
};

const phoneTool = {
  name: 'phone_bridge',
  description:
    'FULL control of the USER\'S OWN Android phone (تلفوني / جوالي / هاتفي / موبايلي / my phone) through the phone bridge — same powers as his assistant: see the screen, tap and swipe, type, open apps, read the UI, move files both ways, run sh commands. USE THIS — never the server tools — for anything about his phone. Coordinates are full-size screen pixels, or nx/ny fractions 0..1. Actions: "ping"; "screenshot" (see his phone screen — the image comes back to you); "ui_tree" (visible UI elements with text and bounds); "click_text" (text = tap the element with this text); "tap" (x,y); "swipe" (x1,y1,x2,y2); "scroll" (direction: up|down|left|right); "long_press" (x,y); "type_text" (text, submit?); "key" (key: back|home|recents|notifications|enter|clear); "open_app" (app = name or package); "open_url" (url); "list_apps" (query?); "wake"; "clipboard" (clip_action: get|set, text); "list_dir" (path); "run_command" (command = sh on the phone); "upload_file" (path = workspace file, dest = phone path); "download_file" (path = phone path — lands in the workspace). Before tapping, look at a fresh "screenshot" or "ui_tree" first. NEVER type, paste or relay passwords or PINs from the chat — his standing rule. If the phone is not connected, say so in one short Sudanese sentence.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['ping', 'screenshot', 'ui_tree', 'click_text', 'tap', 'swipe', 'scroll', 'long_press', 'type_text', 'key', 'open_app', 'open_url', 'list_apps', 'wake', 'clipboard', 'list_dir', 'run_command', 'upload_file', 'download_file'] },
      path: { type: 'string', description: 'Phone path for list_dir/download_file, or workspace file for upload_file.' },
      dest: { type: 'string', description: 'Phone destination path for upload_file.' },
      command: { type: 'string', description: 'sh command for run_command.' },
      timeout_s: { type: 'number', description: 'run_command timeout in seconds (default 40, max 600).' },
      text: { type: 'string', description: 'Text for type_text/click_text/clipboard set.' },
      submit: { type: 'boolean', description: 'type_text: press enter after.' },
      key: { type: 'string', description: 'back|home|recents|notifications|quick_settings|power_dialog|lock_screen|enter|clear.' },
      app: { type: 'string', description: 'App name or package for open_app.' },
      query: { type: 'string', description: 'Filter for list_apps.' },
      url: { type: 'string' },
      direction: { type: 'string', description: 'up|down|left|right for scroll.' },
      clip_action: { type: 'string', description: 'get or set for clipboard.' },
      x: { type: 'number' }, y: { type: 'number' },
      x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' },
      exact: { type: 'boolean' }, index: { type: 'number' },
    },
    required: ['action'],
  },
  async execute({ action, path: p, dest, command, timeout_s, text, submit, key, app, query, url, direction, clip_action, x, y, x1, y1, x2, y2, exact, index }, ctx) {
    if (action === 'ping') {
      const j = await bridgeRun('phone', 'ping', {}, ctx, { waitSeconds: 20 });
      return { online: true, result: j.result ?? null, summary: 'التلفون متصل.' };
    }
    if (action === 'screenshot') {
      const r = await grabScreenshot('phone', ctx);
      return { ...r, summary: 'أخذت لقطة من شاشة التلفون — شوفها وكمل على أساسها.' };
    }
    if (action === 'upload_file') {
      if (!p?.trim() || !dest?.trim()) throw new ToolError('الرفع يحتاج path (ملف الوك سبيس) و dest (مسار التلفون).');
      const abs = path.resolve(ctx.guard.root, p.trim());
      const r = await sendFileToDevice('phone', abs, dest.trim(), ctx);
      return { ...r, summary: `رفعت الملف لتلفونك: ${r.path}` };
    }
    if (action === 'download_file') {
      if (!p?.trim()) throw new ToolError('اكتب مسار الملف على التلفون.');
      const r = await fetchFileFromDevice('phone', p.trim(), ctx);
      return { ...r, summary: `جبت الملف من تلفونك: ${r.path}` };
    }
    if (action === 'run_command') {
      if (!command?.trim()) throw new ToolError('اكتب الأمر.');
      const tmo = Math.min(Math.max(Number(timeout_s) || 40, 5), 600);
      const j = await bridgeRun('phone', 'run_command', { command, timeout_s: tmo }, ctx, { waitSeconds: tmo + 30 });
      return { exit: j.result?.exit ?? null, stdout: clip(j.result?.stdout), stderr: clip(j.result?.stderr, 1000) };
    }
    if (action === 'list_dir') {
      const j = await bridgeRun('phone', 'list_dir', p?.trim() ? { path: p.trim() } : {}, ctx);
      const raw = JSON.stringify(j.result ?? null);
      return raw.length > MAX_OUT ? { result_text: clip(raw), truncated_for_tool_only: true } : { result: j.result ?? null };
    }
    if (action === 'clipboard') {
      if (clip_action === 'set' && !text) throw new ToolError('اكتب النص.');
      const j = await bridgeRun('phone', 'clipboard', { action: clip_action === 'set' ? 'set' : 'get', ...(text ? { text } : {}) }, ctx);
      return { result: j.result ?? null };
    }
    const PASS = {
      ui_tree: ['ui_tree', {}],
      click_text: ['click_text', { text, exact, index }],
      tap: ['tap', { x, y }],
      swipe: ['swipe', { x1, y1, x2, y2 }],
      scroll: ['scroll', { direction }],
      long_press: ['long_press', { x, y }],
      type_text: ['type', { text, submit }],
      key: ['key', { key }],
      open_app: ['open', { app }],
      open_url: ['open_url', { url }],
      list_apps: ['list_apps', query ? { query } : {}],
      wake: ['wake', {}],
    };
    const spec = PASS[action];
    if (!spec) throw new ToolError('إجراء غير معروف.');
    const clean = Object.fromEntries(Object.entries(spec[1]).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const j = await bridgeRun('phone', spec[0], clean, ctx);
    const raw = JSON.stringify(j.result ?? null);
    return raw.length > MAX_OUT ? { result_text: clip(raw), truncated_for_tool_only: true } : { result: j.result ?? null };
  },
};

export const bridgeTools = [pcTool, phoneTool];
