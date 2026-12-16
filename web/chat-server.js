import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { classifyError, ErrorKind, scrub } from '../utils/errors.js';
import { OPENCODE_FREE_CHAT_MODELS } from '../providers/compatible.js';

const HOST = '127.0.0.1';
const MAX_BODY = 32 * 1024 * 1024;
const MAX_IMAGES = 4;
const MAX_IMAGE_CHARS = 8 * 1024 * 1024; // Base64 characters per image (~6 MB decoded).
const IMAGE_MIME = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_MESSAGES = 19;
const MAX_INPUT = 8000;
const MAX_REPLY = 16000;
const MAX_MODELS = 500;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,199}$/;
const NON_TEXT = /(?:^|[-_./:])(?:embed(?:ding|dings)?|rerank|moderation|whisper|tts|transcribe|image|audio|realtime|computer-use)(?:$|[-_./:])/i;
const SAFE_ERRORS = {
  [ErrorKind.AUTH]: 'المزوّد رفض بيانات الدخول. راجع إعداداته على جهازك.',
  [ErrorKind.PAYMENT]: 'المزوّد رفض الطلب بسبب الرصيد أو حصة الاستخدام.',
  [ErrorKind.NETWORK]: 'تعذّر الاتصال بمزوّد النموذج. جرّب تاني.',
  [ErrorKind.TIMEOUT]: 'المزوّد اتأخر في الرد. جرّب تاني.',
  [ErrorKind.RATE_LIMIT]: 'وصلت لحد الطلبات عند المزوّد. انتظر شوية.',
  [ErrorKind.MODEL_NOT_FOUND]: 'المزوّد لم يجد النموذج. اختَر نموذجاً آخر.',
};

function validModel(name, id) {
  return typeof id === 'string' && MODEL_ID.test(id) && scrub(id) === id && !NON_TEXT.test(id) &&
    (name !== 'opencode' || OPENCODE_FREE_CHAT_MODELS.includes(id));
}

async function getModels(name, connection) {
  // A catalog may be unavailable; keep the locally configured default usable.
  // OpenCode is explicitly free-only, even if a gateway advertises paid models.
  let source = [];
  if (name === 'opencode') source = OPENCODE_FREE_CHAT_MODELS;
  else {
    try { source = await connection.provider.listModels?.() || []; }
    catch { /* A valid configured default remains selectable. */ }
  }
  const ids = new Set(connection.model ? [connection.model] : []);
  for (const item of Array.isArray(source) ? source : []) {
    if (ids.size >= MAX_MODELS) break;
    const id = typeof item === 'string' ? item : item?.id;
    if (validModel(name, id)) ids.add(id);
  }
  return [...ids];
}
const assets = new Map([
  ['/', ['text/html; charset=utf-8', './chat.html']],
  ['/chat-client.js', ['text/javascript; charset=utf-8', './chat-client.js']],
  ['/chat.css', ['text/css; charset=utf-8', './chat.css']],
  ['/markdown.js', ['text/javascript; charset=utf-8', './markdown.js']],
].map(([route, [type, file]]) => [route, [type, readFileSync(new URL(file, import.meta.url))]]));

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readJson(req) {
  let size = 0;
  const body = [];
  // Keep the connection open long enough to return 413 rather than resetting it.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      req.on('error', () => {});
      req.resume();
      throw new RequestError(413, 'الرسالة طويلة. اختصر النص وجرب تاني.');
    }
    body.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(body).toString('utf8')); }
  catch { throw new RequestError(400, 'الطلب غير صالح.'); }
}

function normalizeContent(role, content) {
  if (typeof content === 'string') {
    if (!content.trim() || content.length > (role === 'user' ? MAX_INPUT : MAX_REPLY)) {
      throw new RequestError(400, 'المحادثة غير صالحة أو النص طويل.');
    }
    return content;
  }
  // Images are accepted only from the user, as text + image_url parts.
  if (role !== 'user' || !Array.isArray(content) || !content.length || content.length > MAX_IMAGES * 2 + 1) {
    throw new RequestError(400, 'المحادثة غير صالحة.');
  }
  let images = 0, textLength = 0;
  const parts = content.map(part => {
    if (part?.type === 'text' && typeof part.text === 'string') {
      textLength += part.text.length;
      return { type: 'text', text: part.text };
    }
    if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') {
      const url = part.image_url.url;
      if (++images > MAX_IMAGES || url.length > MAX_IMAGE_CHARS || !IMAGE_MIME.test(url)) {
        throw new RequestError(400, 'الصورة غير صالحة أو كبيرة جداً.');
      }
      return { type: 'image_url', image_url: { url } };
    }
    throw new RequestError(400, 'المحادثة غير صالحة.');
  });
  if (textLength > MAX_INPUT || (!images && !textLength)) throw new RequestError(400, 'المحادثة غير صالحة أو النص طويل.');
  return parts;
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES || messages.length % 2 === 0) {
    throw new RequestError(400, 'المحادثة غير صالحة.');
  }
  return messages.map((entry, i) => {
    const role = i % 2 ? 'assistant' : 'user';
    if (entry?.role !== role) throw new RequestError(400, 'المحادثة غير صالحة.');
    const content = normalizeContent(role, entry.content);
    // Never forward extra fields, model overrides, or requested tools.
    return { role, content };
  });
}

export async function startWebServer({ provider, model, configured = new Map(), port = 8787 }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid --web-port. Use a number from 1 to 65535.');
  let entryToken = randomBytes(32).toString('base64url');
  const session = randomBytes(32).toString('base64url');
  const cookie = 'puter_local_' + randomBytes(8).toString('hex');
  let origin;
  let active = false;
  const defaultName = provider.name;
  const providerNames = [defaultName, ...configured.keys()];
  const primary = { provider, model };
  const defaultModel = (name, id) => {
    if (validModel(name, id)) return id;
    if (name === 'opencode') return 'iceman-free';
    return null;
  };
  const initialModel = defaultModel(defaultName, model);
  const connections = new Map([[defaultName, Promise.resolve({ ...primary, model: initialModel })]]);
  const catalogs = new Map();
  function connectionFor(name) {
    if (!providerNames.includes(name)) throw new RequestError(400, 'المزوّد غير مهيّأ.');
    if (!connections.has(name)) {
      connections.set(name, Promise.resolve().then(configured.get(name)).then(conn => ({ ...conn, model: defaultModel(name, conn.model) })).catch(error => {
        connections.delete(name);
        throw error;
      }));
    }
    return connections.get(name);
  }
  function catalogFor(name, connection) {
    if (!catalogs.has(name)) {
      catalogs.set(name, getModels(name, connection).catch(error => {
        catalogs.delete(name);
        throw error;
      }));
    }
    return catalogs.get(name);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const json = (status, value) => {
      if (!res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
    };
    const authorized = (req.headers.cookie || '').split(';').some(part => part.trim() === `${cookie}=${session}`);
    try {
      if (`http://${req.headers.host}` !== origin) throw new RequestError(403, 'العنوان غير مسموح.');
      if (req.method === 'GET' && assets.has(req.url)) {
        const [type, contents] = assets.get(req.url);
        res.writeHead(200, { 'Content-Type': type }).end(contents);
        return;
      }
      if (req.method === 'GET' && req.url === '/api/status') {
        if (!authorized) throw new RequestError(401, 'افتح الرابط الكامل من الطرفية.');
        return json(200, { provider: defaultName, model: initialModel, providers: providerNames });
      }
      if (req.method === 'POST' && ['/api/session', '/api/models', '/api/chat'].includes(req.url)) {
        if (req.headers.origin !== origin) throw new RequestError(403, 'مصدر الطلب غير مسموح.');
        if (req.headers['content-type'] !== 'application/json') throw new RequestError(415, 'نوع الطلب غير مدعوم.');
        if (req.url === '/api/session') {
          const data = await readJson(req);
          if (!entryToken || data?.token !== entryToken) throw new RequestError(401, 'الرابط غير صالح أو تم استخدامه.');
          entryToken = null;
          res.setHeader('Set-Cookie', `${cookie}=${session}; HttpOnly; SameSite=Strict; Path=/api`);
          return json(200, { ok: true });
        }
        if (!authorized) throw new RequestError(401, 'افتح الرابط الكامل من الطرفية.');
        const data = await readJson(req);
        const name = data?.provider ?? defaultName;
        const messages = req.url === '/api/chat' ? normalizeMessages(data?.messages) : null;
        const connection = await connectionFor(name);
        if (req.url === '/api/models') {
          const models = await catalogFor(name, connection);
          return json(200, { provider: name, model: connection.model ?? models[0] ?? null, models });
        }
        let chosenModel = connection.model;
        if (data?.model !== undefined || !chosenModel) {
          const models = await catalogFor(name, connection);
          chosenModel = data?.model ?? models[0];
          if (!models.includes(chosenModel)) throw new RequestError(400, 'النموذج غير متاح لهذا المزوّد.');
        }
        if (active) throw new RequestError(409, 'في رد شغال. انتظر أو أوقفه.');
        const controller = new AbortController();
        if (res.destroyed) return;
        res.once('close', () => controller.abort());
        active = true;
        try {
          // Direct text inference, with no Agent.run(), registry, tools, file access, or bridges.
          const reply = await connection.provider.chat({ model: chosenModel, messages, signal: controller.signal, maxTokens: 2048 });
          if (typeof reply?.content !== 'string' || !reply.content.trim()) throw new RequestError(502, 'المزود ما رجّع رد نصي.');
          json(200, { text: scrub(reply.content).slice(0, MAX_REPLY) });
        } finally { active = false; }
        return;
      }
      json(404, { error: 'الصفحة غير موجودة.' });
    } catch (err) {
      const status = err instanceof RequestError ? err.status : 502;
      json(status, { error: err instanceof RequestError ? err.message : (SAFE_ERRORS[classifyError(err).kind] ?? 'تعذّر إكمال الطلب عند مزوّد النموذج.') });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => { server.removeListener('error', reject); resolve(); });
  });
  origin = `http://${HOST}:${server.address().port}`;
  return { server, url: `${origin}/#${entryToken}` };
}
