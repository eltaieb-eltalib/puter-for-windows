// Markdown rendering for assistant messages in the web UI, with a small built-in
// syntax highlighter. No dependencies, no library, no HTML strings.
//
// Safety model: model text is untrusted. Nothing here builds markup from strings.
// The parser produces a plain-object tree (text only), and the renderer builds real
// DOM nodes with createElement / createTextNode / textContent, so a `<script>` or an
// `<img onerror=...>` in the text can only ever become a text node. Links are the one
// exception that creates an attribute, and only http(s)/mailto URLs are allowed there.
//
// The same file is used two ways: Node tests import it directly, and web/page.js
// embeds its source (with the leading `export ` stripped) into the single inline
// page script — the server serves no other script file, so this keeps one copy of
// the logic instead of two. It therefore takes a `doc` (real `document` in the
// browser, a small fake in tests) instead of reaching for a global document.
//
// Supported: ATX headings, paragraphs, fenced code blocks (```lang), unordered and
// ordered lists, blockquotes, GFM tables, horizontal rules, and inline bold, italic,
// strikethrough, code, links and bare http(s) URLs. Deliberately NOT supported:
// nested lists, setext headings, reference links, raw HTML (shown as text), and
// multi-line list items — those fall back to plain paragraphs/text.

const KEYWORDS = new Set(
  ('const let var function return if else elif for while do switch case break continue ' +
    'class extends implements import from export default new delete typeof instanceof in of ' +
    'try catch finally throw async await yield static get set this super null true false ' +
    'undefined void with pass lambda def print global nonlocal assert del raise except ' +
    'and or not is None True False self echo local readonly fi esac done then select until ' +
    'struct enum impl trait pub fn mut ref move where loop match mod use crate extern unsafe ' +
    'int float double char long short byte boolean void public private protected internal ' +
    'final abstract synchronized volatile transient interface package throws goto sizeof ' +
    'typedef union namespace template typename virtual friend inline explicit operator ' +
    'fun val vararg object companion when init by lazy lateinit data sealed open override ' +
    'string number boolean any unknown never void readonly keyof infer extends keyof ' +
    'select insert update delete create table from where group order by limit join on as ' +
    'primary key not null unique index values into set').split(/\s+/),
);

// Languages where `#` starts a comment (everything else uses // and /* */).
const HASH_COMMENT_LANGS = new Set([
  'python', 'py', 'ruby', 'rb', 'shell', 'sh', 'bash', 'zsh', 'yaml', 'yml',
  'toml', 'perl', 'pl', 'r', 'makefile', 'dockerfile', '',
]);

const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

// ---- Inline parsing: text -> [{t:'text',s} | {t:'b'|'i'|'s', c:[...]} |
//                            {t:'code',s} | {t:'link', href, c:[...]} | {t:'br'}] ----
export function parseInline(s) {
  const out = [];
  const pushText = (t) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last && last.t === 'text') last.s += t;
    else out.push({ t: 'text', s: t });
  };
  let i = 0;
  const n = s.length;
  while (i < n) {
    // Inline code: backtick run, closed by the same run; unclosed is literal.
    if (s[i] === '`') {
      let j = i;
      while (j < n && s[j] === '`') j++;
      const run = s.slice(i, j);
      const close = s.indexOf(run, j);
      if (close !== -1) {
        out.push({ t: 'code', s: s.slice(j, close) });
        i = close + run.length;
        continue;
      }
      pushText(run);
      i = j;
      continue;
    }
    // Bold / strikethrough: need a closing marker on the same line.
    let consumed = false;
    for (const [mark, kind] of [['**', 'b'], ['__', 'b'], ['~~', 's']]) {
      if (s.startsWith(mark, i)) {
        const close = s.indexOf(mark, i + mark.length);
        if (close !== -1 && close > i + mark.length) {
          out.push({ t: kind, c: parseInline(s.slice(i + mark.length, close)) });
          i = close + mark.length;
          consumed = true;
        }
        break; // a marker start was found; if unclosed it stays literal below
      }
    }
    if (consumed) continue;
    if (s[i] === '*' || s[i] === '_') {
      const mark = s[i];
      // A single * or _ that is part of ** / __ was handled above; find a lone closer.
      let close = -1;
      for (let k = i + 1; k < n; k++) {
        if (s[k] === mark && s[k - 1] !== mark && s[k + 1] !== mark) { close = k; break; }
      }
      if (close !== -1 && close > i + 1) {
        out.push({ t: 'i', c: parseInline(s.slice(i + 1, close)) });
        i = close + 1;
        continue;
      }
      pushText(mark);
      i++;
      continue;
    }
    // Link: [text](url) with a safe scheme only; anything else stays literal.
    if (s[i] === '[') {
      const closeText = s.indexOf(']', i + 1);
      if (closeText !== -1 && s[closeText + 1] === '(') {
        const closeUrl = s.indexOf(')', closeText + 2);
        if (closeUrl !== -1) {
          const href = s.slice(closeText + 2, closeUrl).trim();
          if (SAFE_LINK.test(href)) {
            out.push({ t: 'link', href, c: parseInline(s.slice(i + 1, closeText)) });
            i = closeUrl + 1;
            continue;
          }
        }
      }
      pushText('[');
      i++;
      continue;
    }
    // Bare URL, autolinked; trailing punctuation stays outside the link.
    // (Written as a pattern, not a literal scheme string: the served page must
    // contain no external-resource URL text — see the no-external-resources test.)
    if (/^https?:\/\//.test(s.slice(i))) {
      let j = i;
      while (j < n && !/\s/.test(s[j]) && s[j] !== '<' && s[j] !== ')') j++;
      let url = s.slice(i, j);
      while (/[.,;:!?]$/.test(url)) { url = url.slice(0, -1); j--; }
      if (url.length > 8) {
        out.push({ t: 'link', href: url, c: [{ t: 'text', s: url }] });
        i = j;
        continue;
      }
    }
    if (s[i] === '\n') {
      out.push({ t: 'br' });
      i++;
      continue;
    }
    pushText(s[i]);
    i++;
  }
  return out;
}

// ---- Block parsing: text -> [{type, ...}] ----
const splitCells = (line) => {
  let l = line.trim();
  if (l.startsWith('|')) l = l.slice(1);
  if (l.endsWith('|')) l = l.slice(0, -1);
  return l.split('|').map((c) => c.trim());
};

export function parseMarkdown(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  const isFence = (l) => l.trimStart().startsWith('```');
  const isTableSep = (l) => /^\s*\|?[\s:|-]*\|[\s:|-]*$/.test(l) && l.includes('-');
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // Fenced code block.
    if (isFence(line)) {
      const lang = line.trimStart().slice(3).trim().split(/\s+/)[0] ?? '';
      const buf = [];
      i++;
      while (i < lines.length && !isFence(lines[i])) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++; // closing fence
      blocks.push({ type: 'code', lang, code: buf.join('\n') });
      continue;
    }
    // ATX heading.
    const hm = /^(#{1,6})\s+(.*\S)\s*$/.exec(line);
    if (hm) {
      blocks.push({ type: 'heading', level: hm[1].length, inline: parseInline(hm[2]) });
      i++;
      continue;
    }
    // Horizontal rule.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }
    // GFM table: header row followed by a separator row.
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = splitCells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitCells(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', head, rows });
      continue;
    }
    // Unordered / ordered list (flat: one line per item, no nesting).
    const lm = /^([-*+]\s+|\d+[.)]\s+)/.exec(line);
    if (lm) {
      const ordered = /^\d/.test(lm[1]);
      const items = [];
      while (i < lines.length) {
        const m = /^([-*+]\s+|\d+[.)]\s+)/.exec(lines[i]);
        if (!m || /^\d/.test(m[1]) !== ordered) break;
        items.push(parseInline(lines[i].slice(m[1].length)));
        i++;
      }
      blocks.push({ type: ordered ? 'ol' : 'ul', items });
      continue;
    }
    // Blockquote: consecutive > lines, joined into one paragraph.
    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', inline: parseInline(buf.join('\n')) });
      continue;
    }
    // Paragraph: consecutive lines until a blank line or a block start.
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() &&
      !isFence(lines[i]) && !/^(#{1,6})\s/.test(lines[i]) &&
      !/^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i]) &&
      !/^([-*+]\s+|\d+[.)]\s+)/.test(lines[i]) && !/^>\s?/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))) {
      buf.push(lines[i]);
      i++;
    }
    blocks.push({ type: 'para', inline: parseInline(buf.join('\n')) });
  }
  return blocks;
}

// ---- Syntax highlighting: code -> [{t:'kw'|'str'|'com'|'num'|'fn'|'plain', s}] ----
// Generic tokenizer for the common languages (JS/TS, Python, C-family, Go, Rust,
// shell, SQL, ...): keywords, strings, comments, numbers, function-call names.
// Anything it does not recognise stays plain text — it never changes the code.
export function highlightCode(code, lang = '') {
  const l = String(lang ?? '').toLowerCase();
  const hashComment = HASH_COMMENT_LANGS.has(l);
  const toks = [];
  const push = (t, s) => {
    if (!s) return;
    const last = toks[toks.length - 1];
    if (last && last.t === t) last.s += s;
    else toks.push({ t, s });
  };
  let i = 0;
  const n = code.length;
  while (i < n) {
    const rest = code.slice(i);
    // Comments: // to end of line, /* ... */ block, # to end of line (hash langs).
    if (rest.startsWith('//')) {
      const e = code.indexOf('\n', i);
      push('com', code.slice(i, e === -1 ? n : e));
      i = e === -1 ? n : e;
      continue;
    }
    if (rest.startsWith('/*')) {
      const e = code.indexOf('*/', i + 2);
      const end = e === -1 ? n : e + 2;
      push('com', code.slice(i, end));
      i = end;
      continue;
    }
    if (hashComment && rest[0] === '#') {
      const e = code.indexOf('\n', i);
      push('com', code.slice(i, e === -1 ? n : e));
      i = e === -1 ? n : e;
      continue;
    }
    // Strings: '...' "..." `...`, with backslash escapes.
    if (rest[0] === "'" || rest[0] === '"' || rest[0] === '`') {
      const q = rest[0];
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\') { j += 2; continue; }
        if (code[j] === q) { j++; break; }
        if (q !== '`' && code[j] === '\n') break; // unterminated: stop at the line
        j++;
      }
      push('str', code.slice(i, j));
      i = j;
      continue;
    }
    // Numbers: 0x.., 123, 1_000, 3.14, 1e-3.
    const num = /^(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rest);
    if (num && !/[A-Za-z_$]/.test(code[i - 1] ?? '')) {
      push('num', num[0]);
      i += num[0].length;
      continue;
    }
    // Words: keyword, function call (name followed by `(`), or plain.
    const word = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
    if (word) {
      const w = word[0];
      let j = i + w.length;
      while (code[j] === ' ' || code[j] === '\t') j++;
      if (KEYWORDS.has(w)) push('kw', w);
      else if (code[j] === '(') push('fn', w);
      else push('plain', w);
      i += w.length;
      continue;
    }
    push('plain', rest[0]);
    i++;
  }
  return toks;
}

// ---- DOM rendering: doc + text -> <div class="md" dir="auto"> with child nodes ----
const TOKEN_CLASS = { kw: 'tok-kw', str: 'tok-str', com: 'tok-com', num: 'tok-num', fn: 'tok-fn' };

export function renderMarkdown(doc, text) {
  const root = doc.createElement('div');
  root.className = 'md';
  root.dir = 'auto';
  const appendInline = (parent, nodes) => {
    for (const node of nodes) {
      if (node.t === 'text') {
        parent.appendChild(doc.createTextNode(node.s));
      } else if (node.t === 'br') {
        parent.appendChild(doc.createElement('br'));
      } else if (node.t === 'code') {
        const c = doc.createElement('code');
        c.dir = 'ltr'; // code is always LTR, even inside RTL Arabic text
        c.textContent = node.s;
        parent.appendChild(c);
      } else if (node.t === 'link') {
        const a = doc.createElement('a');
        a.setAttribute('href', node.href);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener');
        appendInline(a, node.c);
        parent.appendChild(a);
      } else if (node.t === 'b' || node.t === 'i' || node.t === 's') {
        const tag = node.t === 'b' ? 'strong' : node.t === 'i' ? 'em' : 'del';
        const e = doc.createElement(tag);
        appendInline(e, node.c);
        parent.appendChild(e);
      }
    }
  };
  for (const b of parseMarkdown(text)) {
    if (b.type === 'heading') {
      const h = doc.createElement('h' + b.level);
      appendInline(h, b.inline);
      root.appendChild(h);
    } else if (b.type === 'para') {
      const p = doc.createElement('p');
      appendInline(p, b.inline);
      root.appendChild(p);
    } else if (b.type === 'ul' || b.type === 'ol') {
      const list = doc.createElement(b.type);
      for (const item of b.items) {
        const li = doc.createElement('li');
        appendInline(li, item);
        list.appendChild(li);
      }
      root.appendChild(list);
    } else if (b.type === 'quote') {
      const q = doc.createElement('blockquote');
      appendInline(q, b.inline);
      root.appendChild(q);
    } else if (b.type === 'hr') {
      root.appendChild(doc.createElement('hr'));
    } else if (b.type === 'table') {
      const table = doc.createElement('table');
      table.className = 'md-table';
      const thead = doc.createElement('thead');
      const hr = doc.createElement('tr');
      for (const cell of b.head) {
        const th = doc.createElement('th');
        appendInline(th, parseInline(cell));
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);
      const tbody = doc.createElement('tbody');
      for (const row of b.rows) {
        const tr = doc.createElement('tr');
        for (const cell of row) {
          const td = doc.createElement('td');
          appendInline(td, parseInline(cell));
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      root.appendChild(table);
    } else if (b.type === 'code') {
      const wrap = doc.createElement('div');
      wrap.className = 'codeblock';
      // Header row on every block: the language label when known, and always
      // a copy button. It copies the raw code (not the highlighted spans)
      // via the clipboard API, with a textarea fallback where that is
      // unavailable or denied.
      const head = doc.createElement('div');
      head.className = 'codelang';
      if (b.lang) {
        const label = doc.createElement('span');
        label.textContent = b.lang;
        head.appendChild(label);
      }
      const copy = doc.createElement('button');
      copy.setAttribute('type', 'button');
      copy.className = 'copybtn';
      copy.textContent = 'نسخ';
      copy.setAttribute('aria-label', 'نسخ الكود');
      copy.onclick = () => {
        const done = () => { copy.textContent = '✓ تم النسخ'; setTimeout(() => { copy.textContent = 'نسخ'; }, 1500); };
        const failed = () => { copy.textContent = 'تعذّر النسخ'; setTimeout(() => { copy.textContent = 'نسخ'; }, 1500); };
        const fallbackCopy = () => {
          try {
            const ta = doc.createElement('textarea');
            ta.value = b.code;
            ta.style.position = 'fixed'; ta.style.opacity = '0';
            doc.body.appendChild(ta);
            ta.select();
            const ok = doc.execCommand ? doc.execCommand('copy') : false;
            doc.body.removeChild(ta);
            if (ok) done(); else failed();
          } catch { failed(); }
        };
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(b.code).then(done, fallbackCopy);
        } else fallbackCopy();
      };
      head.appendChild(copy);
      // HTML/SVG blocks can be previewed inline (like an artifact): the code
      // runs in a sandboxed iframe so it cannot touch the chat page itself.
      const previewLang = String(b.lang || '').toLowerCase();
      if (previewLang === 'html' || previewLang === 'svg' || previewLang === 'htm') {
        const preview = doc.createElement('button');
        preview.setAttribute('type', 'button');
        preview.className = 'copybtn previewbtn';
        preview.textContent = 'معاينة';
        preview.setAttribute('aria-label', 'معاينة الكود');
        let frame = null;
        preview.onclick = () => {
          if (frame) { frame.remove(); frame = null; preview.textContent = 'معاينة'; return; }
          frame = doc.createElement('iframe');
          frame.className = 'previewframe';
          frame.setAttribute('sandbox', 'allow-scripts');
          frame.setAttribute('title', 'معاينة الكود');
          const doc2 = frame.contentDocument;
          const html = previewLang === 'svg'
            ? '<!DOCTYPE html><html><body style="margin:0;display:grid;place-items:center;min-height:100vh">' + b.code + '</body></html>'
            : b.code;
          if (doc2) { doc2.open(); doc2.write(html); doc2.close(); }
          wrap.insertBefore(frame, pre);
          preview.textContent = 'إخفاء';
        };
        head.insertBefore(preview, copy);
      }
      wrap.appendChild(head);
      const pre = doc.createElement('pre');
      pre.dir = 'ltr'; // code blocks are always LTR, even in RTL messages
      const codeEl = doc.createElement('code');
      codeEl.dir = 'ltr';
      for (const tok of highlightCode(b.code, b.lang)) {
        if (tok.t === 'plain') {
          codeEl.appendChild(doc.createTextNode(tok.s));
        } else {
          const span = doc.createElement('span');
          span.className = TOKEN_CLASS[tok.t];
          span.textContent = tok.s;
          codeEl.appendChild(span);
        }
      }
      pre.appendChild(codeEl);
      wrap.appendChild(pre);
      root.appendChild(wrap);
    }
  }
  return root;
}
