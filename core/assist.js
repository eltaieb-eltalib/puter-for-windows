// Model-assist helpers: make weak (text-only, small) models succeed more often and cost fewer tokens,
// without changing anything a strong model does. Pure functions, no I/O, no model calls.
//   parseLooseJson  - JSON with the usual small-model slips (fences, single quotes, trailing commas,
//                     unquoted keys, True/None, // comments)
//   closestName     - "did you mean" for misspelled tool names
//   coerceArgs      - fix argument shape against the tool schema (aliases, "3" -> 3, "a,b" -> [a,b], ...)
//   usageHint       - one compact line showing how to call a tool correctly (sent only on a bad call)

/** Parse JSON, tolerating common slips. Returns undefined when it cannot be repaired. */
export function parseLooseJson(text) {
  let s = String(text ?? '').trim().replace(/^```(?:json|javascript|js)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(s);
  } catch {
    /* repair below */
  }
  // Walk the text once so quotes inside strings are never touched by the regex repairs.
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let body = '';
      while (j < s.length && s[j] !== ch) {
        if (s[j] === '\\' && j + 1 < s.length) {
          const nx = s[j + 1];
          body += nx === "'" ? "'" : `\\${nx}`;
          j += 2;
          continue;
        }
        body += s[j] === '"' ? '\\"' : s[j] === '\n' ? '\\n' : s[j] === '\r' ? '' : s[j] === '\t' ? '\\t' : s[j];
        j++;
      }
      out += `"${body}"`;
      i = j + 1;
    } else if (ch === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
    } else {
      out += ch;
      i++;
    }
  }
  out = out
    .replace(/,(\s*[}\]])/g, '$1')
    .replace(/([{,]\s*)([A-Za-z_][\w-]*)(\s*:)/g, '$1"$2"$3')
    .replace(/:\s*True\b/g, ': true')
    .replace(/:\s*False\b/g, ': false')
    .replace(/:\s*(None|undefined)\b/g, ': null');
  // Missing closers at the end (output cut off by a token limit).
  const stack = [];
  let inStr = false;
  for (let k = 0; k < out.length; k++) {
    const c = out[k];
    if (inStr) {
      if (c === '\\') k++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
    else if (c === '}' || c === ']') stack.pop();
  }
  if (inStr) out += '"';
  out += stack.reverse().join('');
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

function distance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

/** Best match for a mistyped name among `names`, or null. Tolerates case, '-', ' ', '.', small typos. */
export function closestName(name, names) {
  const list = [...names];
  const n = norm(name);
  if (!n) return null;
  const exact = list.find((x) => norm(x) === n);
  if (exact) return exact;
  let best = null;
  let bestD = Infinity;
  for (const x of list) {
    const d = distance(n, norm(x));
    if (d < bestD) (best = x), (bestD = d);
  }
  const limit = Math.max(1, Math.floor(n.length / 5)); // 1 typo per 5 letters
  return best && bestD <= limit ? best : null;
}

/** A few suggestions for an unknown tool (prefix/substring first, then nearest). */
export function suggestNames(name, names, max = 4) {
  const n = norm(name);
  const list = [...names];
  const hits = list.filter((x) => n.length >= 3 && (norm(x).includes(n) || n.includes(norm(x))));
  const rest = list.map((x) => [x, distance(n, norm(x))]).sort((a, b) => a[1] - b[1]).map(([x]) => x);
  return [...new Set([...hits, ...rest])].slice(0, max);
}

// Names small models commonly use instead of the schema's.
const KEY_ALIASES = {
  path: ['file', 'filename', 'filepath', 'file_path', 'filePath', 'fname', 'dir', 'directory', 'folder', 'location'],
  content: ['text', 'contents', 'body', 'data'],
  command: ['cmd', 'shell', 'script'],
  query: ['q', 'search', 'keywords', 'search_query'],
  url: ['link', 'href', 'uri', 'address'],
  old_text: ['old', 'old_string', 'find', 'search_text'],
  new_text: ['new', 'new_string', 'replace', 'replacement'],
};

const TRUE = new Set(['true', 'yes', '1', 'on']);
const FALSE = new Set(['false', 'no', '0', 'off']);

/**
 * Make `args` fit `schema` where the intent is obvious. Returns { args, fixes } (fixes: short strings).
 * Never invents values and never drops information it cannot map.
 */
export function coerceArgs(schema, args) {
  const fixes = [];
  let a = args;
  if (typeof a === 'string') {
    const parsed = parseLooseJson(a);
    if (parsed && typeof parsed === 'object') (a = parsed), fixes.push('arguments parsed from text');
    else {
      // A bare string for a tool that needs exactly one required string argument.
      const req = schema?.required ?? [];
      if (req.length === 1 && schema.properties?.[req[0]]?.type === 'string') (a = { [req[0]]: a }), fixes.push(`bare value -> ${req[0]}`);
    }
  }
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { args: a, fixes };
  a = { ...a };
  const props = schema?.properties ?? {};

  // Wrong names -> schema names (only when the schema name is absent and the alias is not itself a schema property).
  for (const [real, aliases] of Object.entries(KEY_ALIASES)) {
    if (!(real in props) || a[real] !== undefined) continue;
    const found = aliases.find((k) => a[k] !== undefined && !(k in props));
    if (found) (a[real] = a[found]), delete a[found], fixes.push(`${found} -> ${real}`);
  }
  // Case/format variants of real names (FilePath, file-path).
  for (const key of Object.keys(a)) {
    if (key in props) continue;
    const match = closestName(key, Object.keys(props));
    if (match && a[match] === undefined && norm(match) === norm(key)) (a[match] = a[key]), delete a[key], fixes.push(`${key} -> ${match}`);
  }

  for (const [key, spec] of Object.entries(props)) {
    let v = a[key];
    if (v === undefined || v === null) continue;
    const t = spec.type;
    if ((t === 'number' || t === 'integer') && typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
      v = t === 'integer' && !Number.isInteger(Number(v)) ? Math.round(Number(v)) : Number(v);
      fixes.push(`${key}: "${a[key]}" -> ${v}`);
    } else if (t === 'integer' && typeof v === 'number' && !Number.isInteger(v)) {
      v = Math.round(v);
      fixes.push(`${key}: rounded`);
    } else if (t === 'boolean' && typeof v === 'string' && (TRUE.has(v.toLowerCase()) || FALSE.has(v.toLowerCase()))) {
      v = TRUE.has(v.toLowerCase());
      fixes.push(`${key}: "${a[key]}" -> ${v}`);
    } else if (t === 'boolean' && (v === 0 || v === 1)) {
      v = v === 1;
      fixes.push(`${key}: ${a[key]} -> ${v}`);
    } else if (t === 'string' && (typeof v === 'number' || typeof v === 'boolean') && !['path', 'from', 'to', 'cwd', 'file'].includes(key)) {
      v = String(v);
      fixes.push(`${key}: number -> string`);
    } else if (t === 'array' && typeof v === 'string') {
      const parsed = v.trim().startsWith('[') ? parseLooseJson(v) : undefined;
      if (Array.isArray(parsed)) v = parsed;
      else v = v.split(/\r?\n|,\s*/).map((x) => x.trim()).filter(Boolean);
      fixes.push(`${key}: text -> list`);
    } else if (t === 'array' && v !== null && typeof v !== 'object') {
      v = [v];
      fixes.push(`${key}: single value -> list`);
    } else if (t === 'object' && typeof v === 'string' && v.trim().startsWith('{')) {
      const parsed = parseLooseJson(v);
      if (parsed && typeof parsed === 'object') (v = parsed), fixes.push(`${key}: text -> object`);
    } else if (spec.enum && typeof v === 'string' && !spec.enum.includes(v)) {
      const m = closestName(v, spec.enum.filter((x) => typeof x === 'string'));
      if (m) (v = m), fixes.push(`${key}: "${a[key]}" -> "${m}"`);
    }
    a[key] = v;
  }
  return { args: a, fixes };
}

/** One compact usage line: name(required, optional?). Sent only when a call was wrong. */
export function usageHint(tool) {
  const props = tool.parameters?.properties ?? {};
  const req = new Set(tool.parameters?.required ?? []);
  const label = (k, s) => `${k}${req.has(k) ? '' : '?'}:${s.enum ? s.enum.slice(0, 6).join('|') : s.type ?? 'any'}`;
  return `Usage: ${tool.name}(${Object.entries(props).slice(0, 10).map(([k, s]) => label(k, s)).join(', ')})  (? = optional)`;
}

/**
 * The separate parts of a request: numbered/bulleted lines, or a "do A, then B, then C" sequence.
 * Returns [] unless there are at least 3 parts (shorter requests do not need a checklist).
 */
export function extractChecklist(text) {
  const raw = String(text ?? '').trim();
  const lines = raw.split(/\r?\n/).map((l) => l.trim());
  const listed = lines.filter((l) => /^(?:[-*•]|\d+[.)])\s+/.test(l)).map((l) => l.replace(/^(?:[-*•]|\d+[.)])\s+/, ''));
  let parts = listed;
  if (parts.length < 3) {
    parts = raw
      .split(/\s*(?:,|،|;|؛|\.)?\s+(?:then|and then|after that|finally|next|ثم|بعدين|بعدها|بعد ذلك|و?أخيرا|و?اخيرا)\s+/i)
      .map((p) => p.trim())
      .filter(Boolean);
  }
  if (parts.length < 3 || parts.length > 12) return [];
  return parts.map((p) => (p.length > 90 ? `${p.slice(0, 89)}…` : p));
}

export const checklistFrame = (items) => (items.length ? `\n[parts of this request: ${items.map((p, i) => `${i + 1}) ${p}`).join(' | ')}. Do them in order; finish all.]` : '');

export const checklistConfirm = (items) =>
  `Before you finish: your request had ${items.length} parts: ${items.map((p, i) => `${i + 1}) ${p}`).join(' | ')}. For each part, check from the tool results that it is really done. Do any part not done yet, then reply with one short line per part (done / not done).`;

/** True when the last 6 calls alternate between two signatures (A,B,A,B,A,B): the model is going back and forth. */
export function pingPong(history) {
  if (history.length < 6) return false;
  const h = history.slice(-6);
  return h[0] !== h[1] && h[0] === h[2] && h[2] === h[4] && h[1] === h[3] && h[3] === h[5];
}

/** Shorter tool schemas for weak models: first sentence of each description, no per-argument prose. Same names and types. */
export function slimDefs(defs, maxDesc = 160) {
  const slimProps = (props = {}) => Object.fromEntries(Object.entries(props).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([f]) => f !== 'description'))]));
  return defs.map(({ type, function: f }) => {
    const first = String(f.description).split(/(?<=[.!?])\s/)[0];
    const description = first.length > maxDesc ? `${first.slice(0, maxDesc - 1)}…` : first;
    return { type, function: { name: f.name, description, parameters: f.parameters ? { ...f.parameters, properties: slimProps(f.parameters.properties) } : f.parameters } };
  });
}
