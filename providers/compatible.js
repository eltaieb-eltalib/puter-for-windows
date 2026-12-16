import { AgentError, ErrorKind, classifyError, registerSecret } from '../utils/errors.js';

// OpenAI Chat Completions adapter for gateways that explicitly implement this protocol.
/**
 * Sanitize one message's content for a Chat Completions call. Strings pass
 * through; an array of parts keeps only text and image_url parts (image
 * input — Savant sees screenshots this way); anything else becomes a string
 * (null -> ''). Unknown part shapes are dropped, never stringified into
 * "[object Object]".
 */
export function toChatCompletionsContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' || p.type === 'input_text') parts.push({ type: 'text', text: String(p.text ?? '') });
      else if (p.type === 'image_url' || p.type === 'input_image') {
        const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
        if (typeof url === 'string' && url) parts.push({ type: 'image_url', image_url: { url } });
      } else if (p.type === 'image' && p.source) {
        // Anthropic-native image block carried over when switching providers.
        if (p.source.type === 'base64' && p.source.data) {
          parts.push({ type: 'image_url', image_url: { url: `data:${p.source.media_type || 'image/png'};base64,${p.source.data}` } });
        } else if (p.source.type === 'url' && p.source.url) {
          parts.push({ type: 'image_url', image_url: { url: String(p.source.url) } });
        }
      } else if (typeof p.text === 'string') parts.push({ type: 'text', text: p.text });
    }
    return parts.length ? parts : '';
  }
  return content == null ? '' : String(content);
}

/** Flatten provider-neutral content (string or parts array) to plain text. */
export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const out = [];
    for (const p of content) {
      if (typeof p === 'string') { if (p) out.push(p); continue; }
      if (!p || typeof p !== 'object') continue;
      if (typeof p.text === 'string' && p.text) out.push(p.text);
      else if (p.type === 'image_url' || p.type === 'input_image' || p.type === 'image') out.push('[image]');
    }
    return out.join('\n');
  }
  return content == null ? '' : String(content);
}

export class CompatibleProvider {
  #client;
  constructor({ name, apiKey, baseURL, defaultModel, envKey, timeoutMs = 120000, defaultMaxTokens = undefined, headers } = {}) {
    this.name = name;
    this.defaultModel = defaultModel;
    this.envKey = envKey;
    // Chat Completions image input: this adapter carries image_url parts
    // through (see toChatCompletionsContent). The MODEL must still be a
    // vision model (e.g. SubQ Savant) — a text-only model will reject the
    // image part, and the error surfaces to the user.
    this.supportsImageInput = true;
    const key = apiKey ?? (envKey ? process.env[envKey] : undefined) ?? (name === 'ollama' || name === 'lmstudio' ? 'local-no-key' : undefined);
    if (!key) throw new AgentError(`Missing ${envKey}. Add it to .env.`, { kind: ErrorKind.AUTH });
    registerSecret(key);
    this.apiKey = key;
    this.baseURL = baseURL;
    this.timeoutMs = timeoutMs;
    // Output-token cap used when settings.tokens.maxOutput is unset (core/agent.js).
    // High for providers whose models write long files (e.g. Savant writing Remotion scenes).
    this.defaultMaxTokens = defaultMaxTokens;
    this.headers = headers;
  }
  async connect() {
    let OpenAI;
    try { ({ default: OpenAI } = await import('openai')); }
    catch (err) { throw new AgentError(`Could not load the OpenAI-compatible SDK (${err.message}). Run npm install.`, { kind: ErrorKind.UNKNOWN, cause: err }); }
    this.#client = new OpenAI({ apiKey: this.apiKey, baseURL: this.baseURL, timeout: this.timeoutMs, maxRetries: 0, defaultHeaders: this.headers });
  }
  async listModels() {
    try {
      const page = await this.#client.models.list();
      const models = [];
      for await (const m of page) if (m.id) models.push({ id: String(m.id), provider: this.name });
      if (models.length) return models.sort((a,b) => a.id.localeCompare(b.id));
    } catch { /* Some gateways disable model discovery; curated defaults remain selectable. */ }
    return (PROVIDER_PRESETS[this.name]?.models ?? [this.defaultModel]).map(id => ({ id, provider: this.name }));
  }
  /**
   * Embeddings for Vector Memory (core/vector-memory.js): POST /v1/embeddings
   * through the same OpenAI-compatible SDK client. `texts` is embedded in one
   * call; returns one number[] per text, in order. Throws a clear error when
   * the provider is not connected, and a classified error when the gateway
   * has no embeddings endpoint (the vector layer then stays dormant).
   * The model is the caller's choice (settings.memory.vector.embeddingModel);
   * the default is OpenAI's small model — override it for gateways that
   * serve a different embedding model (e.g. nomic-embed-text on Ollama).
   */
  async embed(texts, { model = 'text-embedding-3-small' } = {}) {
    if (!this.#client) throw new AgentError('Embeddings need a connected provider. Call connect() first.', { kind: ErrorKind.UNKNOWN });
    const input = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? ''));
    if (!input.length) return [];
    try {
      const res = await this.#client.embeddings.create({ model, input });
      return (res.data ?? []).map((d) => d.embedding);
    } catch (err) {
      throw classifyError(err);
    }
  }
  async chat({ model, messages = [], tools = [], signal, responseFormat, onDelta, maxTokens } = {}) {
    if (signal?.aborted) throw new AgentError('Request cancelled.', { kind: ErrorKind.ABORTED });
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const params = {
      model: model || this.defaultModel,
      messages: messages.filter(m => ['system','user','assistant','tool'].includes(m.role)).map(m => ({
        role: m.role, content: toChatCompletionsContent(m.content),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
      })),
      ...(tools.length ? { tools: tools.filter(t => t?.type === 'function').map(t => ({ type: 'function', function: t.function })) } : {}),
      ...(responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    };
    try {
      if (onDelta && this.stream !== false) {
        try {
          return await this.#streamChat(params, combined, onDelta);
        } catch (err) {
          // Gateways without streaming / stream_options support: remember it and use a normal request.
          if (signal?.aborted || timeout.aborted || !/stream/i.test(String(err?.message ?? ''))) throw err;
          this.stream = false;
        }
      }
      const result = await this.#client.chat.completions.create(params, { signal: combined });
      const msg = result.choices?.[0]?.message ?? {};
      return toReply(msg.content, msg.tool_calls ?? [], result.usage);
    } catch (err) {
      if (signal?.aborted) throw new AgentError('Request cancelled.', { kind: ErrorKind.ABORTED, cause: err });
      if (timeout.aborted) throw new AgentError(`${this.name} request timed out after ${this.timeoutMs} ms.`, { kind: ErrorKind.TIMEOUT, cause: err });
      throw classifyError(err);
    }
  }

  /** Streaming request: text deltas go to onDelta; tool-call fragments are assembled by index. */
  async #streamChat(params, signal, onDelta) {
    const stream = await this.#client.chat.completions.create({ ...params, stream: true, stream_options: { include_usage: true } }, { signal });
    let content = '';
    let usage;
    const calls = [];
    for await (const chunk of stream) {
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        content += delta.content;
        onDelta(delta.content, content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].function.name += tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
    }
    return toReply(content, calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` })), usage);
  }
}

/** Build the provider-neutral reply from Chat Completions content + tool_calls. */
export function toReply(content, rawCalls, usage) {
  const text = String(content ?? '');
  const toolCalls = rawCalls.map((call) => {
    const rawArguments = call.function?.arguments || '{}';
    let args = {};
    let parseError;
    try { args = JSON.parse(rawArguments); } catch (err) { parseError = `Tool arguments were not valid JSON (${err.message}).`; }
    return { id: call.id, name: call.function?.name, arguments: args, rawArguments, parseError };
  });
  return { content: text, toolCalls, message: { role: 'assistant', content: text, ...(rawCalls.length ? { tool_calls: rawCalls } : {}) }, usage };
}

/**
 * نماذج OpenCode المجانية للشات من كتالوج /inference/v1/models الحي (سعر 0، أدوات + reasoning)، تحقق 2026-12-12.
 * مصدر واحد يستخدمه preset المزود وسعر core/cost.js.
 */
export const OPENCODE_FREE_CHAT_MODELS = ['big-pickle','deepseek-v4.1-flash-free','flint-v1.1-free','hy4-flash-free','iceman-free','mimo-v2.6-flash-free','muse-ember-1.1-free','nemotron-3.5-lightning-free','nemotron-3.5-super-vl-free','subq-savant-1.4-free'];

export const PROVIDER_PRESETS = {
  anyapi: { envKey:'ANYAPI_API_KEY', baseURL:'https://api.anyapi.ai/v1', defaultModel:'google/gemini-2.5-flash-lite', models:['google/gemini-2.5-flash-lite'] },
  deepseek: { envKey:'DEEPSEEK_API_KEY', baseURL:'https://api.deepseek.com/v1', defaultModel:'deepseek-chat', models:['deepseek-chat','deepseek-reasoner'] },
  openrouter: { envKey:'OPENROUTER_API_KEY', baseURL:'https://openrouter.ai/api/v1', defaultModel:'deepseek/deepseek-chat-v3.1', models:['deepseek/deepseek-chat-v3.1','anthropic/claude-sonnet-4','openai/gpt-4.1'] },
  groq: { envKey:'GROQ_API_KEY', baseURL:'https://api.groq.com/openai/v1', defaultModel:'llama-3.3-70b-versatile', models:['llama-3.3-70b-versatile','openai/gpt-oss-120b'] },
  mistral: { envKey:'MISTRAL_API_KEY', baseURL:'https://api.mistral.ai/v1', defaultModel:'mistral-large-latest', models:['mistral-large-latest','codestral-latest'] },
  xai: { envKey:'XAI_API_KEY', baseURL:'https://api.x.ai/v1', defaultModel:'grok-3', models:['grok-3','grok-3-mini'] },
  cerebras: { envKey:'CEREBRAS_API_KEY', baseURL:'https://api.cerebras.ai/v1', defaultModel:'llama-3.3-70b', models:['llama-3.3-70b'] },
  together: { envKey:'TOGETHER_API_KEY', baseURL:'https://api.together.xyz/v1', defaultModel:'meta-llama/Llama-3.3-70B-Instruct-Turbo', models:['meta-llama/Llama-3.3-70B-Instruct-Turbo'] },
  fireworks: { envKey:'FIREWORKS_API_KEY', baseURL:'https://api.fireworks.ai/inference/v1', defaultModel:'accounts/fireworks/models/llama-v3p3-70b-instruct', models:['accounts/fireworks/models/llama-v3p3-70b-instruct'] },
  nvidia: { envKey:'NVIDIA_API_KEY', baseURL:'https://integrate.api.nvidia.com/v1', defaultModel:'meta/llama-3.3-70b-instruct', models:['meta/llama-3.3-70b-instruct'] },
  perplexity: { envKey:'PERPLEXITY_API_KEY', baseURL:'https://api.perplexity.ai', defaultModel:'sonar-pro', models:['sonar-pro','sonar'] },
  zai: { envKey:'ZAI_API_KEY', baseURL:'https://api.z.ai/api/paas/v4', defaultModel:'glm-4.5', models:['glm-4.5','glm-4.5-air'] },
  moonshot: { envKey:'MOONSHOT_API_KEY', baseURL:'https://api.moonshot.ai/v1', defaultModel:'kimi-k2-0905-preview', models:['kimi-k2-0905-preview'] },
  qwen: { envKey:'DASHSCOPE_API_KEY', baseURL:'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', defaultModel:'qwen-plus', models:['qwen-plus','qwen-max'] },
  ollama: { envKey:'OLLAMA_API_KEY', baseURL:'http://127.0.0.1:11434/v1', defaultModel:'qwen2.5-coder:7b', models:['qwen2.5-coder:7b'] },
  lmstudio: { envKey:'LMSTUDIO_API_KEY', baseURL:'http://127.0.0.1:1234/v1', defaultModel:'local-model', models:['local-model'] },
  // gpt2api: خادم محلي متوافق مع OpenAI (مثلاً gpt2api-node) يعمل افتراضياً على المنفذ 3000 ويتطلب مفتاح API من لوحة الإدارة.
  gpt2api: { envKey:'GPT2API_API_KEY', baseURL:'http://127.0.0.1:3000/v1', defaultModel:'gpt-5.1', models:['gpt-5.1','gpt-5.1-codex','gpt-5.1-codex-mini','gpt-5.2','gpt-5.2-codex','gpt-5.3-codex'] },
  // SubQ (subq.ai): بوابة متوافقة مع OpenAI؛ Savant سياق 4M توكن، $0.10 دخل / $0.50 خرج / $0.01 كاش لكل 1M توكن.
  // المثال الرسمي يستخدم Responses API، لكن Chat Completions موجود أيضاً (401 بمفتاح وهمي = الـ endpoint موجود، تحقق 2026-12-07).
  // استدعاء الدوال الأصلي والرؤية (vision) غير متحقق منهما لـ Savant — بروتوكولات json/prompt + الإصلاح للنماذج الضعيفة تنطبق.
  // Chat completions تبقى على Savant فقط: ممنوع Snap كـ cheap model (قرار المستخدم 8 Dec 2026 —
  // Snap ما انبنى للشات، واداؤه مع استدعاء الأدوات غير موثوق). مهلة 10 دقائق و64K توكن خرج:
  // Savant بيكتب ملفات مشاهد طويلة (Remotion) وبيرد على صور مرجعية، فانقطع الرد عند الحدود
  // الافتراضية (120s / بدون max_tokens) في التجربة الحية.
  subq: { envKey:'SUBQ_API_KEY', baseURL:'https://api.subq.ai/v1', defaultModel:'subq-savant-latest', models:['subq-savant-1.4','subq-savant-latest','subq-snap-1.1','subq-snap-1.2','subq-snap-1.3','subq-snap-latest','subq-snap-preview'],
    timeoutMs: 600000, defaultMaxTokens: 65536 },
  // OpenCode Console (opencode.ai): بوابة متوافقة مع OpenAI. الكتالوج الحي https://opencode.ai/inference/v1/models
  // (تحقق 2026-12-12: /inference/openai/v1/chat/completions يرد 401 بمفتاح وهمي = الـ endpoint موجود).
  // القائمة هنا = نماذج الشات المجانية ($0 دخل/خرج في الكتالوج الحي) فقط — قرار المستخدم: لا مدفوعات،
  // فالنماذج المدفوعة ونماذج اشتراك Go غير مضافة وغير مفعّلة. الافتراضي iceman-free (طلب المستخدم 12 Dec 2026؛
  // الاسم الذي لصقه المستخدم iceman-contributor-free غير موجود في الكتالوج، والموجود هو iceman-free).
  opencode: { envKey:'OPENCODE_API_KEY', baseURL:'https://opencode.ai/inference/openai/v1', defaultModel:'iceman-free', models: OPENCODE_FREE_CHAT_MODELS },
};
