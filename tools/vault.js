// (213) Puter's خزنة — an encrypted credential vault only the bot can read.
//
// - AES-256-GCM at rest. The 32-byte key lives SEPARATE from the data:
//   PUTER_VAULT_KEY (env, hex) on the server, else a 0600 file in the home
//   dir (~/.puter-vault-key) — never in the repo, never in the workspace.
// - Data: <workspace>/.puter-agent/vault.json.enc (0600), inside the
//   .puter-agent dir the Telegram send paths already exclude (rule 177).
// - Generated passwords are never shown in chat: vault_save generates and
//   stores; vault_get returns the secret to the MODEL only for typing into a
//   page (browser signup flow); the reply never repeats it.
// - Chat-typed secrets are never accepted: vault_save has no password field.
//   His own existing passwords go in through the one-time secure intake link
//   (vault_intake — needs the server's public URL; reported separately).
// - Owner copy: vault_copy sends the secret to his Telegram and deletes the
//   message after 60 seconds — time-limited, one-time in practice.
// - Audit: .puter-agent/vault-audit.log records action/site/time, never secrets.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { ToolError } from '../utils/errors.js';

const COPY_TTL_MS = 60e3;

function keyMaterial() {
  const hex = String(process.env.PUTER_VAULT_KEY ?? '').trim();
  if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
  const p = path.join(os.homedir(), '.puter-vault-key');
  try {
    const b = fs.readFileSync(p);
    if (b.length === 32) return b;
  } catch { /* first use: create below */ }
  const b = crypto.randomBytes(32);
  fs.writeFileSync(p, b, { mode: 0o600 });
  return b;
}

function paths(ctx) {
  const root = ctx?.guard?.root;
  if (!root) throw new ToolError('No workspace is active.');
  return { data: path.join(root, '.puter-agent', 'vault.json.enc'), audit: path.join(root, '.puter-agent', 'vault-audit.log') };
}

function audit(ctx, action, site, extra = '') {
  try {
    fs.mkdirSync(path.dirname(paths(ctx).audit), { recursive: true });
    fs.appendFileSync(paths(ctx).audit, `${new Date().toISOString()} ${action} site=${site || '-'} ${extra}\n`);
  } catch { /* audit failure never blocks the vault */ }
}

function load(ctx) {
  const { data } = paths(ctx);
  try {
    const raw = fs.readFileSync(data);
    const nonce = raw.subarray(0, 12), tag = raw.subarray(12, 28), body = raw.subarray(28);
    const d = crypto.createDecipheriv('aes-256-gcm', keyMaterial(), nonce);
    d.setAuthTag(tag);
    const j = JSON.parse(Buffer.concat([d.update(body), d.final()]).toString('utf8'));
    return Array.isArray(j) ? j : [];
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new ToolError('الخزنة ما انفتحت — المفتاح غلط أو الملف اتلف.');
  }
}

function saveAll(ctx, items) {
  const { data } = paths(ctx);
  fs.mkdirSync(path.dirname(data), { recursive: true });
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyMaterial(), nonce);
  const body = Buffer.concat([c.update(JSON.stringify(items), 'utf8'), c.final()]);
  fs.writeFileSync(data, Buffer.concat([nonce, c.getAuthTag(), body]), { mode: 0o600 });
}

const norm = (site) => String(site ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

/** 20 chars, every class present, no ambiguous glyphs. */
export function generatePassword() {
  const sets = ['abcdefghjkmnpqrstuvwxyz', 'ABCDEFGHJKMNPQRSTUVWXYZ', '23456789', '!#$%&*+-=?@_'];
  const all = sets.join('');
  const pick = (s) => s[crypto.randomInt(s.length)];
  const chars = sets.map(pick);
  while (chars.length < 20) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

/** (276) Vaults are per workspace root: a member's root is users/<chatId>, so each member has his OWN vault
 *  (own file, same server-side key) and can never reach another member's or the owner's. */
function ownerOnly(ctx) {
  if (!ctx?.guard?.root) throw new ToolError('No workspace is active.');
}

/** (276) For the browser tool only: the secret goes from the vault straight into a page field and never into
 *  the model's context or a reply. Returns null when nothing is saved for the site. */
export function vaultSecret(ctx, site) {
  const host = norm(site);
  const found = load(ctx).find((c) => norm(c.site) === host);
  if (!found) return null;
  audit(ctx, 'fill', host);
  return { username: found.username, password: found.password };
}

/** (276) The email the bot signs up with: the member's own account email (owner: OWNER_GOOGLE_EMAIL). */
export function signupIdentity(ctx) {
  const chatId = ctx?.telegram?.chatId;
  const web = globalThis.__puterWeb?.store;
  const tg = ctx?.telegram;
  const isOwner = tg?.ownerId && String(chatId) === String(tg.ownerId);
  if (isOwner) return process.env.OWNER_GOOGLE_EMAIL ? { email: process.env.OWNER_GOOGLE_EMAIL, name: null } : null;
  const u = chatId != null ? web?.userByTelegram?.(chatId) : null;
  return u?.email ? { email: u.email, name: u.name ?? null } : null;
}

const needSite = (site) => {
  const host = norm(site);
  if (!host) throw new ToolError('حدّد الموقع (مثل example.com).');
  return host;
};

/** (214) Dashboard feed: site+username list for a workspace, no secrets. */
export function vaultNames(workspace) {
  const ctx = { guard: { root: workspace } };
  return load(ctx).map((c) => ({ site: c.site, username: c.username }));
}

/** (223) Owner-panel removal by site name. Never returns or logs the secret. */
export function vaultRemove(workspace, site) {
  const ctx = { guard: { root: workspace } };
  const host = norm(site);
  const items = load(ctx);
  const kept = items.filter((c) => norm(c.site) !== host);
  if (kept.length === items.length) return false;
  saveAll(ctx, kept);
  audit(ctx, 'panel-delete', host);
  return true;
}

export const vaultTools = [
  {
    name: 'signup_identity',
    description: 'The email address to use when signing up on a site for THIS user (his own account email) and his name. Use it for the signup form instead of asking him. Returns {email, name}; if none is known, ask him once which email to use.',
    parameters: { type: 'object', properties: {} },
    async execute(_a, ctx) {
      const id = signupIdentity(ctx);
      if (!id) throw new ToolError('ما عندي إيميلك المسجّل. اسأله مرة واحدة: بأي إيميل تسجّل؟');
      return { ok: true, email: id.email, name: id.name, summary: 'email ready' };
    },
  },
  {
    name: 'vault_save',
    description:
      'Save login credentials in the encrypted vault (خزنة), one private vault per user. ALWAYS generates the password itself — there is no password field: a password or PIN the user typed in chat is never accepted or stored. The generated password is NOT returned to you: type it into the signup form with browser_fill_secret.',
    parameters: {
      type: 'object',
      properties: {
        site: { type: 'string', description: 'Site host, e.g. "example.com".' },
        username: { type: 'string', description: 'Login name/email.' },
      },
      required: ['site', 'username'],
    },
    async execute({ site, username }, ctx) {
      ownerOnly(ctx);
      const host = needSite(site);
      if (!username?.trim()) throw new ToolError('حدّد اسم المستخدم أو الإيميل.');
      const password = generatePassword();
      const items = load(ctx).filter((c) => c.site !== host);
      items.push({ site: host, username: username.trim(), password, createdAt: new Date().toISOString() });
      saveAll(ctx, items);
      audit(ctx, 'save', host, `user=${username.trim()}`);
      // The password is NOT returned: the model never sees it. browser_fill_secret types it into the page.
      return { ok: true, summary: `انحفظت في الخزنة: ${host}.`, site: host, username: username.trim(), password_saved: true, note: 'Fill the password field with browser_fill_secret (site + ref). Never ask for or show the password.' };
    },
  },
  {
    name: 'vault_get',
    description:
      'Check what is saved for a site: returns the username and whether a password exists, NEVER the password. To type the password into a login/signup form use browser_fill_secret. If the user asks to SEE his password, use vault_copy.',
    parameters: { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] },
    async execute({ site }, ctx) {
      ownerOnly(ctx);
      const host = needSite(site);
      const found = load(ctx).find((c) => c.site === host);
      if (!found) throw new ToolError(`ما في بيانات محفوظة لـ ${host}.`);
      audit(ctx, 'get', host);
      return { ok: true, site: host, username: found.username, password_saved: !!found.password, note: 'The password is typed with browser_fill_secret; it is never shown to you.' };
    },
  },
  {
    name: 'vault_list',
    description: 'List what the vault holds: site and username only, never passwords.',
    parameters: { type: 'object', properties: {} },
    async execute(_args, ctx) {
      ownerOnly(ctx);
      const items = load(ctx);
      audit(ctx, 'list', '');
      return { ok: true, summary: items.length ? `${items.length} موقع في الخزنة.` : 'الخزنة فاضية.', accounts: items.map((c) => ({ site: c.site, username: c.username })) };
    },
  },
  {
    name: 'vault_copy',
    description:
      'The owner asked to see a saved password: send it to his Telegram chat and DELETE the message after 60 seconds (time-limited, one-time viewing). Only ever for the owner\'s own allow-listed chat. Audit-logged.',
    parameters: { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] },
    async execute({ site }, ctx) {
      ownerOnly(ctx);
      const host = needSite(site);
      const tg = ctx?.telegram;
      if (!tg?.bot || !tg?.chatId) throw new ToolError('النسخ بيكون بس من دردشة تلغرام بتاعتو.');
      const found = load(ctx).find((c) => c.site === host);
      if (!found) throw new ToolError(`ما في بيانات محفوظة لـ ${host}.`);
      const sent = await tg.bot.sendText(tg.chatId, `🔐 ${host}\nالمستخدم: ${found.username}\nكلمة السر: ${found.password}\n(بتتحذف بعد دقيقة)`);
      const first = Array.isArray(sent) ? sent[0] : sent; // sendText returns one result per chunk
      const mid = first?.message_id;
      if (mid) setTimeout(() => { tg.bot.call('deleteMessage', { chat_id: tg.chatId, message_id: mid }).catch(() => {}); }, COPY_TTL_MS).unref?.();
      audit(ctx, 'copy', host, `msg=${mid ?? '?'}`);
      return { ok: true, summary: `بعتها ليك وبتحذف بعد دقيقة.`, site: host };
    },
  },
];
