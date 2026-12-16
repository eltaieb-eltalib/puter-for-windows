// Turns the screen into TEXT so that any model (no vision, no native computer-use) can drive the computer.
// Sources, best first: 'uia' (Windows UI Automation), 'atspi' (Linux accessibility), 'ocr' (tesseract words/lines).

/** Parse `tesseract <img> stdout tsv` into text lines with boxes (confidence-filtered). */
export function parseTesseractTsv(tsv, { minConf = 40, scale = 1 } = {}) {
  const lines = new Map();
  const rows = String(tsv).split(/\r?\n/).slice(1);
  for (const row of rows) {
    const c = row.split('\t');
    if (c.length < 12) continue;
    const [level, , block, par, line, , left, top, width, height, conf] = c.map((v, i) => (i < 11 ? Number(v) : v));
    const text = c.slice(11).join('\t').trim();
    if (level !== 5 || !text || conf < minConf) continue;
    const key = `${block}.${par}.${line}`;
    const e = lines.get(key) ?? { words: [], l: Infinity, t: Infinity, r: 0, b: 0 };
    e.words.push(text);
    (e.boxes ??= []).push({ text, x: left, y: top, w: width, h: height });
    e.l = Math.min(e.l, left); e.t = Math.min(e.t, top);
    e.r = Math.max(e.r, left + width); e.b = Math.max(e.b, top + height);
    lines.set(key, e);
  }
  return [...lines.values()].map((e) => ({
    role: 'text',
    name: e.words.join(' '),
    x: Math.round(e.l * scale), y: Math.round(e.t * scale),
    w: Math.round((e.r - e.l) * scale), h: Math.round((e.b - e.t) * scale),
    words: (e.boxes ?? []).map((b) => ({ text: b.text, x: Math.round(b.x * scale), y: Math.round(b.y * scale), w: Math.round(b.w * scale), h: Math.round(b.h * scale) })),
  }));
}

const cap = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s ?? ''));
const bounds = (e) => `(${e.x},${e.y})-(${e.x + e.w},${e.y + e.h})`;

export function renderElement(e, maxName = 80, { compact = false } = {}) {
  const extra = [e.value ? `value="${cap(e.value, 60)}"` : '', e.enabled === false ? 'disabled' : ''].filter(Boolean).join(' ');
  if (compact) return `[${e.id}] ${e.role || 'element'} "${cap(e.name, maxName)}" @(${e.cx},${e.cy})${extra ? ` ${extra}` : ''}`;
  return `[${e.id}] ${e.role || 'element'} "${cap(e.name, maxName)}" bounds=${bounds(e)} size=${e.w}x${e.h} center=(${e.cx},${e.cy})${extra ? ` ${extra}` : ''}`;
}

/** Smallest element containing a screen point (hit-test), or null. */
export function elementAt(elements, px, py) {
  let best = null;
  for (const e of elements) {
    if (px >= e.x && px < e.x + e.w && py >= e.y && py < e.y + e.h && (!best || e.w * e.h < best.w * best.h)) best = e;
  }
  return best;
}

/**
 * Keeps element ids STABLE across observations of the same screen: an element that is still there (same role+name,
 * nearest position) keeps its id; new elements get new ids. Ids are only valid for the latest observation.
 */
export class ScreenState {
  constructor() {
    this.reset();
  }

  reset() {
    this.observation = 0;
    this.elements = [];
    this.raw = null;
    this.nextId = 1;
  }

  get has() {
    return this.observation > 0;
  }

  get(id) {
    return this.elements.find((e) => e.id === id) ?? null;
  }

  /** raw = { source, screen:{w,h,dpi?}, windows:[{title,active}], elements:[{role,name,value,x,y,w,h,enabled}] } */
  ingest(raw, { maxElements = 150 } = {}) {
    const usable = (raw.elements ?? [])
      .map((e) => ({ ...e, x: Math.round(e.x), y: Math.round(e.y), w: Math.round(e.w), h: Math.round(e.h) }))
      .filter((e) => Number.isFinite(e.x) && Number.isFinite(e.y) && e.w > 0 && e.h > 0)
      .filter((e) => (e.name && String(e.name).trim()) || e.value || /button|edit|check|combo|list|menu|link|tab|radio|slider/i.test(e.role ?? ''))
      .sort((a, b) => Math.round(a.y / 12) - Math.round(b.y / 12) || a.x - b.x);
    const shown = usable.slice(0, maxElements);
    const free = new Map();
    for (const p of this.elements) {
      const k = `${p.role}|${p.name}`;
      free.set(k, [...(free.get(k) ?? []), p]);
    }
    const elements = shown.map((e) => {
      const cx = Math.round(e.x + e.w / 2), cy = Math.round(e.y + e.h / 2);
      const cands = free.get(`${e.role}|${e.name}`) ?? [];
      let bi = -1, bd = 250;
      cands.forEach((c, i) => {
        const d = Math.hypot(c.cx - cx, c.cy - cy);
        if (d < bd) { bd = d; bi = i; }
      });
      let id;
      if (bi >= 0) id = cands.splice(bi, 1)[0].id;
      else id = this.nextId++;
      return { ...e, id, cx, cy };
    });
    const previous = this.elements;
    const prevRaw = this.raw;
    this.observation++;
    this.elements = elements;
    this.raw = raw;
    this.truncated = usable.length - shown.length;
    return { elements, previous, prevRaw };
  }

  render({ maxName = 80, compact = false } = {}) {
    const raw = this.raw;
    const active = (raw.windows ?? []).find((w) => w.active);
    const out = [];
    out.push(`Screen ${raw.screen?.w ?? '?'}x${raw.screen?.h ?? '?'} px${raw.screen?.dpi ? ` (DPI ${raw.screen.dpi}, ${Math.round((raw.screen.dpi / 96) * 100)}% scaling; all coordinates below are real screen pixels)` : ' (all coordinates are real screen pixels, origin top-left)'} | source: ${raw.source} | observation #${this.observation}${active ? ` | active window: "${cap(active.title, 100)}"` : ''}`);
    if (raw.windows?.length) out.push(`Windows: ${raw.windows.slice(0, 20).map((w) => `"${cap(w.title, 60)}"${w.active ? ' (active)' : ''}`).join(', ')}`);
    out.push(raw.source === 'ocr' ? 'Elements = OCR text lines (acting on an id clicks the center of the line):' : 'Elements (act with element=<id>, or with exact x,y pixels):');
    for (const e of this.elements) out.push(renderElement(e, compact ? 60 : maxName, { compact }));
    if (this.truncated > 0) out.push(`... ${this.truncated} more elements not shown. Focus the right window or scroll, then observe again.`);
    if (!this.elements.length) out.push('(no elements found; use screen_observe with ocr=true or screen_zoom on a region)');
    return out.join('\n');
  }
}

/** Text diff between two observations: what appeared, disappeared or changed. */
export function diffObservations(prev, next, prevRaw, nextRaw) {
  const lines = [];
  const pa = (prevRaw?.windows ?? []).find((w) => w.active)?.title;
  const na = (nextRaw?.windows ?? []).find((w) => w.active)?.title;
  if (pa !== na) lines.push(`Active window: "${cap(pa, 60)}" -> "${cap(na, 60)}"`);
  const pm = new Map(prev.map((e) => [e.id, e]));
  const nm = new Map(next.map((e) => [e.id, e]));
  const added = next.filter((e) => !pm.has(e.id));
  const removed = prev.filter((e) => !nm.has(e.id));
  const changed = [];
  for (const e of next) {
    const o = pm.get(e.id);
    if (!o) continue;
    const bits = [];
    if ((o.value ?? '') !== (e.value ?? '')) bits.push(`value "${cap(o.value, 40)}" -> "${cap(e.value, 40)}"`);
    if (o.enabled !== e.enabled) bits.push(`enabled ${o.enabled} -> ${e.enabled}`);
    if (Math.abs(o.x - e.x) > 3 || Math.abs(o.y - e.y) > 3 || Math.abs(o.w - e.w) > 3 || Math.abs(o.h - e.h) > 3) bits.push(`moved/resized ${bounds(o)} -> ${bounds(e)}`);
    if (bits.length) changed.push(`[${e.id}] ${e.role} "${cap(e.name, 40)}": ${bits.join('; ')}`);
  }
  const lim = 25;
  if (added.length) lines.push(`Appeared (${added.length}):`, ...added.slice(0, lim).map((e) => `  ${renderElement(e, 50)}`), ...(added.length > lim ? [`  ... ${added.length - lim} more`] : []));
  if (removed.length) lines.push(`Disappeared (${removed.length}):`, ...removed.slice(0, lim).map((e) => `  [${e.id}] ${e.role} "${cap(e.name, 50)}" was at ${bounds(e)}`), ...(removed.length > lim ? [`  ... ${removed.length - lim} more`] : []));
  if (changed.length) lines.push(`Changed (${changed.length}):`, ...changed.slice(0, lim).map((c) => `  ${c}`));
  const same = !lines.length;
  return { text: same ? 'NO VISIBLE CHANGE in the screen description. The action may not have had any effect: verify before assuming it worked.' : lines.join('\n'), same };
}

const RISKY_LABEL = /\b(send|submit|delete|remove|erase|pay|purchase|buy|order|confirm|place|transfer|install|uninstall|format|sign ?out|log ?out|publish|post|reset|empty|clear|yes|ok|allow|accept|agree)\b|حذف|مسح|دفع|شراء|ارسال|إرسال|ارسل|تأكيد|تثبيت|موافق|نشر|تحويل/i;
const RISKY_KEY = /^(enter|return|delete|backspace)$|(^|\+)(alt|win|cmd|command|meta)\+|ctrl\+(w|q|d|s|shift\+delete)$|alt\+f4|^f4$/i;

/** Why an action needs the stricter per-action confirmation, or null. */
export function riskReason(action, { element, text, keys } = {}) {
  if (action === 'type') return 'types text into the focused field';
  if (action === 'key') return RISKY_KEY.test(String(keys ?? '').replace(/\s/g, '')) ? `presses ${keys}` : null;
  if ((action === 'click' || action === 'double_click' || action === 'right_click') && element && RISKY_LABEL.test(`${element.name ?? ''}`)) {
    return `clicks "${cap(element.name, 40)}", which looks like a confirm/send/delete style button`;
  }
  return null;
}
