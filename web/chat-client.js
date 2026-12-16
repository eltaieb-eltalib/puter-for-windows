import { renderMarkdown } from './markdown.js';

const $ = id => document.getElementById(id);
const form = $('form'), input = $('input'), log = $('log');
const send = $('send'), stop = $('stop'), status = $('status'), error = $('error');
const providers = $('providersel'), models = $('modelsel'), defaultModel = $('defaultmodel');
const sessions = [], maxSessions = 24;
const catalogs = new Map();
let current, number = 0, request, loading = false, follow = true, connected = false;
const pending = []; // Attached images waiting to be sent: { data: base64, mime, name }.
const maxImages = 4, maxImageBytes = 8 * 1024 * 1024;
const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function api(path, data, signal) {
  const options = data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal,
  };
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'تعذّر الاتصال.');
  return body;
}

function read(storage, key) {
  try { return window[storage].getItem(key); } catch { return null; }
}
function write(storage, key, value) {
  try { window[storage].setItem(key, value); } catch { /* Keep current page usable. */ }
}
const showError = (text = '') => { error.textContent = text; error.hidden = !text; };
const defaultKey = name => 'puter-local-model:' + name;
function preferred({ provider, model, models }) {
  const saved = read('sessionStorage', defaultKey(provider));
  return models.includes(saved) ? saved : (model || '');
}

function chooseOptions(select, values, selected) {
  select.replaceChildren(...values.map(value => new Option(value, value, false, value === selected)));
}

function updateControls() {
  const busy = !!request || loading;
  const ready = connected && !!current?.model;
  input.disabled = !ready || busy;
  send.disabled = input.disabled || (!input.value.trim() && !pending.length);
  $('attach').disabled = input.disabled || pending.length >= maxImages;
  providers.disabled = !connected || busy || providers.options.length < 2;
  models.disabled = !ready || busy || models.options.length < 2;
  defaultModel.disabled = !ready || busy || defaultModel.options.length < 2;
  $('newsession').disabled = !ready || busy || sessions.length >= maxSessions;
  stop.hidden = !request;
  status.classList.toggle('busy', busy);
  status.textContent = request ? 'جاري انتظار الرد…' : loading ? 'جاري تحميل النماذج…' : ready ? 'متصل' : 'غير متصل';
  document.querySelectorAll('.sess button').forEach(button => { button.disabled = busy; });
}

function bubble(role, text, images) {
  const node = element('div', '', 'msg ' + role);
  node.dir = 'auto';
  for (const image of images || []) {
    const picture = element('img', '', 'msg-img');
    picture.src = 'data:' + image.mime + ';base64,' + image.data;
    picture.alt = image.name || 'صورة مرفقة';
    node.append(picture);
  }
  if (role === 'assistant') node.append(renderMarkdown(document, text));
  else if (text) node.append(element('span', text));
  log.append(node);
  if (follow) log.scrollTop = log.scrollHeight;
  return node;
}

function renderPending() {
  const preview = $('attach-preview');
  preview.replaceChildren();
  preview.hidden = !pending.length;
  pending.forEach((image, index) => {
    const thumb = element('div', '', 'thumb');
    const picture = element('img');
    picture.src = 'data:' + image.mime + ';base64,' + image.data;
    picture.alt = image.name || 'صورة مرفقة';
    const remove = element('button', '×', '');
    remove.type = 'button';
    remove.title = 'إزالة الصورة';
    remove.setAttribute('aria-label', 'إزالة الصورة');
    remove.onclick = () => { pending.splice(index, 1); renderPending(); input.focus(); };
    thumb.append(picture, remove);
    preview.append(thumb);
  });
}

function addImages(files) {
  const list = [...files].filter(file => imageTypes.includes(file.type));
  if (list.length < [...files].length) showError('الصيغ المدعومة للصور: PNG أو JPEG أو GIF أو WebP.');
  for (const file of list) {
    if (pending.length >= maxImages) { showError('أقصى عدد للصور في الرسالة الواحدة: ' + maxImages + '.'); break; }
    if (file.size > maxImageBytes) { showError('الصورة «' + file.name + '» أكبر من 8 ميجابايت.'); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result).split(',')[1] || '';
      pending.push({ data, mime: file.type, name: file.name });
      renderPending();
      updateControls();
    };
    reader.readAsDataURL(file);
  }
}

function applyTheme(theme) {
  const light = theme === 'light';
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  $('themesel').value = light ? 'light' : 'dark';
  const title = light ? 'السمة الداكنة' : 'السمة الفاتحة';
  $('theme').title = title;
  $('theme').setAttribute('aria-label', title);
  write('localStorage', 'puter-theme', light ? 'light' : 'dark');
}
applyTheme(read('localStorage', 'puter-theme'));
$('theme').onclick = () => applyTheme($('themesel').value === 'light' ? 'dark' : 'light');
$('themesel').onchange = () => applyTheme($('themesel').value);
$('follow').onclick = () => {
  follow = !follow;
  const button = $('follow');
  button.setAttribute('aria-pressed', String(follow));
  button.textContent = follow ? 'متابعة ✓' : 'متابعة';
  button.classList.toggle('off', !follow);
  if (follow) log.scrollTop = log.scrollHeight;
};

function setDrawer(open) {
  $('sessions').classList.toggle('open', open);
  $('drawer-backdrop').hidden = !open;
  $('menubtn').setAttribute('aria-expanded', String(open));
}
// Hide the off-canvas controls from keyboard navigation when the drawer is shut.
const narrow = matchMedia('(max-width: 800px)');
function syncDrawer(open = false) {
  setDrawer(open && narrow.matches);
  $('sessions').inert = narrow.matches && !open;
}
syncDrawer();
narrow.addEventListener('change', () => syncDrawer());
$('menubtn').onclick = () => {
  const open = !$('sessions').classList.contains('open');
  syncDrawer(open);
  if (open) ($('newsession').disabled ? $('settingsbtn') : $('newsession')).focus();
};
$('drawer-backdrop').onclick = () => { syncDrawer(); $('menubtn').focus(); };
function settings(open) {
  $('settings-overlay').hidden = !open;
  document.querySelector('header').inert = document.querySelector('main').inert = open;
  if (open) $('settings-close').focus();
  else $('settingsbtn').focus();
}
$('settingsbtn').onclick = () => settings(true);
$('settings-close').onclick = () => settings(false);
$('settings-overlay').onclick = event => { if (event.target === $('settings-overlay')) settings(false); };
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!$('settings-overlay').hidden) settings(false);
  else if ($('sessions').classList.contains('open')) { syncDrawer(); $('menubtn').focus(); }
});

function renderSessions() {
  $('sessionslist').replaceChildren();
  $('archivedlist').replaceChildren();
  for (const session of [...sessions].reverse()) {
    const row = element('div', '', 'sess' + (session === current ? ' active' : ''));
    const pick = element('button', '', 'pick');
    pick.type = 'button'; pick.setAttribute('aria-current', String(session === current));
    const title = element('div', session.name, 'nm'); title.dir = 'auto';
    pick.append(title, element('div', session.messages.length ? `${session.messages.length} رسائل` : 'فارغة', 'mt'));
    pick.onclick = () => { selectSession(session); syncDrawer(); input.focus(); };
    const acts = element('div', '', 'acts');
    const archive = element('button', session.archived ? '↶' : '⌄');
    archive.type = 'button';
    archive.title = session.archived ? 'استعادة الجلسة' : 'أرشفة الجلسة';
    archive.setAttribute('aria-label', archive.title + ': ' + session.name);
    archive.onclick = () => { session.archived = !session.archived; renderSessions(); updateControls(); };
    const remove = element('button', '×');
    remove.type = 'button'; remove.title = 'حذف الجلسة';
    remove.setAttribute('aria-label', 'حذف الجلسة: ' + session.name);
    remove.onclick = () => {
      if (session.messages.length && !window.confirm('تحذف الجلسة دي؟')) return;
      sessions.splice(sessions.indexOf(session), 1);
      if (session === current) {
        const next = [...sessions].reverse().find(item => !item.archived);
        if (next) selectSession(next);
        else newSession(session.provider);
      } else { renderSessions(); updateControls(); }
    };
    acts.append(archive, remove); row.append(pick, acts);
    $(session.archived ? 'archivedlist' : 'sessionslist').append(row);
  }
  $('archived').hidden = !sessions.length;
}

function renderModels() {
  const catalog = catalogs.get(current.provider);
  providers.value = current.provider;
  chooseOptions(models, catalog.models, current.model);
  chooseOptions(defaultModel, catalog.models, preferred(catalog));
}

function selectSession(session) {
  if (current) current.draft = input.value;
  current = session;
  input.value = current.draft;
  showError();
  log.replaceChildren();
  for (const entry of session.messages) bubble(entry.role, entry.content);
  renderModels();
  renderSessions();
  updateControls();
}

function newSession(provider) {
  if (sessions.length >= maxSessions) { showError('وصلت للحد الأقصى للجلسات. احذف جلسة قبل فتح واحدة جديدة.'); return; }
  const session = { name: `جلسة ${++number}`, provider, model: preferred(catalogs.get(provider)), messages: [], draft: '', archived: false };
  sessions.push(session);
  selectSession(session);
}
$('newsession').onclick = () => { newSession(current.provider); syncDrawer(); input.focus(); };

async function loadCatalog(provider) {
  if (!catalogs.has(provider)) {
    const catalog = await api('/api/models', { provider });
    if (!catalog.models.length) throw new Error('ما في نماذج نصية متاحة للمزوّد ده.');
    catalogs.set(provider, catalog);
  }
}

providers.onchange = async () => {
  const name = providers.value;
  const session = current;
  loading = true;
  showError();
  updateControls();
  try {
    await loadCatalog(name);
    // Never send existing chat history to another provider on a picker change.
    if (session.messages.length) newSession(name);
    else { session.provider = name; session.model = preferred(catalogs.get(name)); }
    renderModels();
  } catch (err) { renderModels(); showError(err.message); }
  finally { loading = false; updateControls(); }
};
models.onchange = () => { current.model = models.value; input.focus(); };
defaultModel.onchange = () => write('sessionStorage', defaultKey(current.provider), defaultModel.value);
stop.onclick = () => request?.abort();
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit(); }
});
input.addEventListener('input', () => updateControls());
input.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.items || [])]
    .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
    .map(item => item.getAsFile())
    .filter(Boolean);
  if (files.length) { event.preventDefault(); addImages(files); }
});
$('attach').onclick = () => $('file').click();
$('file').onchange = event => { addImages(event.target.files); event.target.value = ''; };

function recentMessages(history, user) {
  const messages = [user], bytes = new TextEncoder();
  for (let i = history.length - 2; i >= 0 && messages.length < 19; i -= 2) {
    const pair = history.slice(i, i + 2);
    if (bytes.encode(JSON.stringify({ messages: [...pair, ...messages] })).length > 240 * 1024) break;
    messages.unshift(...pair);
  }
  return messages;
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const text = input.value.trim(), session = current;
  const images = pending.splice(0, pending.length);
  if (!connected || !session?.model || (!text && !images.length) || request || loading) return;
  showError();
  const content = images.length
    ? [...(text ? [{ type: 'text', text }] : []), ...images.map(image => ({ type: 'image_url', image_url: { url: 'data:' + image.mime + ';base64,' + image.data } }))]
    : text;
  const user = { role: 'user', content };
  const sent = bubble('user', text, images);
  renderPending();
  input.value = '';
  request = new AbortController();
  updateControls();
  try {
    const reply = await api('/api/chat', { provider: session.provider, model: session.model, messages: recentMessages(session.messages, user) }, request.signal);
    session.messages.push(user, { role: 'assistant', content: reply.text });
    // Keep page memory bounded. Nothing is written to disk or browser storage.
    session.messages.splice(0, Math.max(0, session.messages.length - 40));
    bubble('assistant', reply.text);
    if (log.childElementCount > 40) log.removeChild(log.firstElementChild);
    if (log.childElementCount > 40) log.removeChild(log.firstElementChild);
    renderSessions();
  } catch (err) {
    sent.remove();
    input.value = text;
    showError(err.name === 'AbortError' ? 'تم إيقاف الرد.' : err.message);
  } finally {
    request = undefined;
    updateControls();
    input.focus();
  }
});

function takeEntryToken() {
  const token = location.hash.slice(1);
  if (token) window.history.replaceState(null, '', '/');
  return token;
}
// Reopening the printed URL in an already active tab is a fragment-only
// navigation; remove it there too instead of leaving it in the address bar.
window.addEventListener('hashchange', takeEntryToken);
try {
  const token = takeEntryToken();
  let config;
  try { config = await api('/api/status'); }
  catch (error) {
    if (!token) throw error;
    await api('/api/session', { token });
    config = await api('/api/status');
  }
  chooseOptions(providers, config.providers, config.provider);
  loading = true;
  updateControls();
  await loadCatalog(config.provider);
  connected = true;
  newSession(config.provider);
} catch (err) { showError(err.message); }
finally { loading = false; updateControls(); }
if (connected) input.focus();
