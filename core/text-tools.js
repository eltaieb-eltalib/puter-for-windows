/**
 * Fallback for weaker models that print their tool calls as JSON text instead of using
 * native function calling, e.g.  {"tool":"web_search","args":{"query":"..."}}
 * We recognise those objects (only for tools that really exist), run them like normal
 * tool calls and remove them from the visible text.
 */

import { parseLooseJson, closestName, suggestNames } from './assist.js';

function balancedEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

export function extractTextToolCalls(content, registry) {
  if (!content || !content.includes('{')) return { calls: [], text: content ?? '', unknown: [] };
  const calls = [];
  const unknown = [];
  const spans = [];
  let i = 0;
  while (i < content.length) {
    const open = content.indexOf('{', i);
    if (open === -1) break;
    const end = balancedEnd(content, open);
    if (end === -1) break;
    let obj = null;
    try {
      obj = JSON.parse(content.slice(open, end + 1));
    } catch {
      obj = parseLooseJson(content.slice(open, end + 1)) ?? null; // single quotes, trailing commas, ...
      if (obj && typeof obj !== 'object') obj = null;
    }
    let name = obj && (obj.tool ?? obj.name ?? obj.function?.name);
    // A misspelled tool name in an explicit {"tool": ...} object is repaired, not lost.
    if (obj && typeof name === 'string' && !registry.has(name) && (obj.tool || obj.function?.name) && registry.list) {
      const near = closestName(name, registry.list().map((t) => t.name));
      if (near) name = near;
    }
    if (obj && typeof name === 'string' && registry.has(name)) {
      let args = obj.args ?? obj.arguments ?? obj.parameters ?? obj.input ?? obj.function?.arguments ?? {};
      if (typeof args === 'string') {
        args = parseLooseJson(args) ?? {};
      }
      // Flat-args shape: {"tool":"create_file","path":"...","content":"..."} — a weak model that
      // puts the arguments next to the tool name instead of inside "args". Without this the call
      // parses with arguments {} and fails validation, so lift the remaining keys into args.
      if ((!args || (typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0)) && obj && typeof obj === 'object') {
        const RESERVED = new Set(['tool', 'name', 'function', 'args', 'arguments', 'parameters', 'input']);
        const flat = {};
        for (const [k, v] of Object.entries(obj)) if (!RESERVED.has(k)) flat[k] = v;
        if (Object.keys(flat).length) args = flat;
      }
      const rawArguments = JSON.stringify(args);
      calls.push({ id: `txt_${Date.now()}_${calls.length}`, name, arguments: args, rawArguments });
      spans.push([open, end + 1]);
      i = end + 1;
    } else {
      // An explicit {"tool": "..."} object naming a tool that does not exist: do NOT swallow it
      // as final text. Report it so the loop can send a repair hint instead of ending silently.
      // Only when it really looks like a call: an explicit "tool" key, an "args" key, or a name
      // one typo away from a real tool (a plain {"name": "John"} in an answer is not a call).
      if (obj && typeof name === 'string' && registry.list) {
        const names = registry.list().map((t) => t.name);
        const looksLikeCall = obj.tool !== undefined || obj.args !== undefined || obj.arguments !== undefined || closestName(name, names) !== null;
        if (looksLikeCall) {
          unknown.push({ name, suggestions: suggestNames(name, names) });
          spans.push([open, end + 1]);
        }
      }
      i = open + 1;
    }
  }
  if (!calls.length && !unknown.length) return { calls, text: content, unknown };
  let text = '';
  let last = 0;
  for (const [a, b] of spans) {
    text += content.slice(last, a);
    last = b;
  }
  text += content.slice(last);
  text = text.replace(/```[a-z]*\s*```/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  return { calls, text, unknown };
}
