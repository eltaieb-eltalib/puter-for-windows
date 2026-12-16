// Gmail integration (v1): read, search, send and manage mail in the user's own
// Gmail account through the official Gmail REST API with OAuth 2.0.
//
// Auth is the user's own configured connection, the same convention as every
// other provider key: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET come from a Google
// Cloud OAuth client the user creates (Desktop app type), and the refresh token
// is obtained ONCE through the `gmail_auth` tool (Authorization Code + PKCE flow
// with a local loopback redirect) and saved to a local credentials file outside
// the workspace. The refresh token is exchanged for a short-lived access token
// on every call; nothing is ever printed, logged or returned to the model.
//
// Scopes requested are the least that make the tools work: gmail.readonly,
// gmail.send, gmail.modify (labels, mark read, trash).
//
// Sending and other writes are approval-gated through the normal permission
// flow (action 'gmailWrite'), like GitHub writes: the user sees the recipient
// and subject before anything leaves the machine.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { requireApproval } from './helpers.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://gmail.googleapis.com/gmail/v1';
const USER_AGENT = 'puter-agent';

// Least privilege: read, send, and label/read-state changes (no full-mailbox scope).
export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.modify',
];

/** OAuth client id/secret from the environment (never logged). */
export function googleClient(env = process.env) {
  const id = env.GOOGLE_CLIENT_ID?.trim();
  const secret = env.GOOGLE_CLIENT_SECRET?.trim();
  return { id: id || null, secret: secret || null };
}

/** Default location of the saved refresh token: outside the workspace, user-only. */
export function credentialsPath(env = process.env) {
  const custom = env.GMAIL_CREDENTIALS_FILE?.trim();
  if (custom) return custom;
  const base = process.env.APPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'puter-agent', 'gmail-credentials.json');
}

/** base64url without padding (RFC 4648 §5), as Google expects. */
export function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** RFC 2047 encoded-word for a header value when it is not plain ASCII. */
export function encodeHeader(value) {
  const s = String(value ?? '');
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/**
 * Build a raw RFC 5322 message, base64url-encoded for the Gmail API.
 * Body is sent as UTF-8 text/plain (or text/html when html is true), so Arabic
 * and any other script survive intact.
 */
export function buildRawMessage({ to, subject, body, cc, bcc, from, html = false, inReplyTo, references }) {
  const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (!recipients.length) throw new ToolError('"to" is required: give at least one recipient address.');
  const headers = [
    `To: ${recipients.join(', ')}`,
    ...(cc ? [`Cc: ${(Array.isArray(cc) ? cc : [cc]).join(', ')}`] : []),
    ...(bcc ? [`Bcc: ${(Array.isArray(bcc) ? bcc : [bcc]).join(', ')}`] : []),
    ...(from ? [`From: ${from}`] : []),
    `Subject: ${encodeHeader(subject ?? '')}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(references ? [`References: ${references}`] : []),
    'MIME-Version: 1.0',
    `Content-Type: ${html ? 'text/html' : 'text/plain'}; charset=UTF-8`,
    'Content-Transfer-Encoding: 8bit',
    '',
    String(body ?? ''),
  ];
  return b64url(headers.join('\r\n'));
}

/** Decode a base64url Gmail body part to UTF-8 text. */
export function decodeBody(data) {
  if (!data) return '';
  return Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

/** Flatten a Gmail message payload into readable text (prefers text/plain, falls back to html). */
export function extractText(payload) {
  if (!payload) return '';
  const walk = (part, acc) => {
    if (!part) return acc;
    const mime = part.mimeType || '';
    if (part.body?.data && (mime === 'text/plain' || mime === 'text/html')) {
      acc.push({ mime, text: decodeBody(part.body.data) });
    }
    for (const child of part.parts || []) walk(child, acc);
    return acc;
  };
  const parts = walk(payload, []);
  const plain = parts.find((p) => p.mime === 'text/plain');
  const html = parts.find((p) => p.mime === 'text/html');
  const text = plain?.text ?? html?.text ?? '';
  return html && !plain ? text.replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim() : text;
}

/** Header lookup, case-insensitive, from a Gmail message's payload.headers. */
export function header(message, name) {
  const h = (message?.payload?.headers || []).find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value ?? '';
}

/** Saved credentials (refresh token + scopes), or null. Never throws on a missing/corrupt file. */
export function loadCredentials(file = credentialsPath()) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data?.refresh_token ? data : null;
  } catch {
    return null;
  }
}

async function saveCredentials(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
}

// PKCE: a random verifier and its S256 challenge.
export function pkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/**
 * The one-time authorization flow: open the consent URL in the user's browser,
 * wait for Google to redirect to the loopback server, exchange the code for a
 * refresh token and save it. Bounded by `timeoutMs` so it can never hang a run.
 */
export async function authorize({ client, file = credentialsPath(), openBrowser, fetchImpl = globalThis.fetch, timeoutMs = 5 * 60 * 1000, port = 0 } = {}) {
  if (!client?.id || !client?.secret) {
    throw new ToolError(
      'No Google OAuth client is configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env from a Google Cloud "Desktop app" OAuth client (https://console.cloud.google.com/apis/credentials) and enable the Gmail API for that project.',
    );
  }
  const { verifier, challenge } = pkcePair();
  const state = b64url(crypto.randomBytes(16));

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const redirectPort = server.address().port;
  const redirectUri = `http://127.0.0.1:${redirectPort}`;

  const authUrl = `${AUTH_URL}?${new URLSearchParams({
    client_id: client.id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })}`;

  const codePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ToolError(`Gmail authorization timed out after ${Math.round(timeoutMs / 1000)}s: open gmail_auth again and finish the consent in the browser.`)), timeoutMs);
    server.on('request', (req, res) => {
      const url = new URL(req.url, redirectUri);
      if (url.pathname !== '/') return res.end('Not found');
      const code = url.searchParams.get('code');
      const err = url.searchParams.get('error');
      const gotState = url.searchParams.get('state');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(err
        ? '<h2>Authorization failed</h2><p>You can close this tab and try again.</p>'
        : '<h2>Gmail connected ✓</h2><p>You can close this tab and go back to the chat.</p>');
      clearTimeout(timer);
      server.close();
      if (err) reject(new ToolError(`Gmail authorization was declined: ${err}`));
      else if (gotState !== state) reject(new ToolError('OAuth state mismatch: the redirect does not belong to this authorization request. Run gmail_auth again.'));
      else if (code) resolve(code);
      else reject(new ToolError('Gmail authorization returned no code. Run gmail_auth again.'));
    });
  });

  if (typeof openBrowser === 'function') await openBrowser(authUrl);
  else {
    const { exec } = await import('node:child_process');
    const cmd = process.platform === 'win32' ? `start "" "${authUrl}"` : process.platform === 'darwin' ? `open "${authUrl}"` : `xdg-open "${authUrl}"`;
    exec(cmd);
  }

  const code = await codePromise;
  const token = await tokenRequest({ grant_type: 'authorization_code', code, client_id: client.id, client_secret: client.secret, redirect_uri: redirectUri, code_verifier: verifier }, fetchImpl);
  if (!token.refresh_token) {
    throw new ToolError('Google did not return a refresh token. Remove this app\'s access at https://myaccount.google.com/permissions and authorize again (the flow always asks for consent).');
  }
  const data = {
    refresh_token: token.refresh_token,
    scopes: String(token.scope || '').split(' ').filter(Boolean),
    client_id: client.id,
    saved_at: new Date().toISOString(),
  };
  await saveCredentials(file, data);
  return { ok: true, savedTo: file, scopes: data.scopes };
}

async function tokenRequest(params, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error_description || data.error || `HTTP ${res.status}`;
    throw new ToolError(`Google token request failed: ${msg}${data.error === 'invalid_grant' ? ' (the saved authorization expired or was revoked: run gmail_auth again)' : ''}`);
  }
  return data;
}

/** Exchange the saved refresh token for a short-lived access token. */
export async function accessToken({ env = process.env, file = credentialsPath(), fetchImpl = globalThis.fetch } = {}) {
  const client = googleClient(env);
  const creds = loadCredentials(file);
  if (!creds) throw new ToolError('Gmail is not connected yet: run the gmail_auth tool once to sign in with your Google account.');
  const clientId = client.id || creds.client_id;
  if (!clientId || !client.secret) {
    throw new ToolError('GOOGLE_CLIENT_SECRET is not set in .env: the OAuth client that authorized Gmail must still be configured to refresh the token.');
  }
  const token = await tokenRequest({ grant_type: 'refresh_token', refresh_token: creds.refresh_token, client_id: clientId, client_secret: client.secret }, fetchImpl);
  return token.access_token;
}

/** One Gmail API call with a fresh access token; error bodies surface Google's own message. */
export async function gmailApi(pathname, { token, method = 'GET', body = null, fetchImpl = globalThis.fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${API}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': USER_AGENT,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    throw new ToolError(`Gmail ${method} ${pathname} failed: ${err.message} (is the network reachable?)`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.error?.message ?? `HTTP ${res.status}`;
    throw new ToolError(`Gmail ${method} ${pathname} failed (${res.status}): ${msg}`);
  }
  return data;
}

/** Short summary of one message: id, subject, from, date, snippet. */
export function summarize(message) {
  return {
    id: message.id,
    threadId: message.threadId,
    from: header(message, 'From'),
    to: header(message, 'To'),
    subject: header(message, 'Subject'),
    date: header(message, 'Date'),
    snippet: message.snippet ?? '',
    labels: message.labelIds ?? [],
  };
}

function requireText(v, what) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new ToolError(`"${what}" is required.`);
  return s;
}

// Tool specs in the short form { description, args, run(ctx, args) }.
// The registry wants an array of { name, description, parameters, execute(args, ctx) },
// so gmailTools (below) maps each spec into that shape.
const gmailSpecs = {
  gmail_auth: {
    description:
      'Connect the user\'s Gmail account once (OAuth 2.0): opens Google consent in the browser, waits for the redirect, saves the refresh token locally. Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env. After this, the other gmail_* tools work.',
    args: {
      port: { type: 'number', description: 'Optional fixed loopback port for the redirect (default: any free port).' },
    },
    async run(ctx, { port } = {}) {
      await requireApproval(ctx, 'gmailAuth', 'Connect Gmail with the user\'s Google account (OAuth consent opens in the browser)?');
      const out = await authorize({ client: googleClient(), port: Number(port) || 0 });
      return `Gmail connected ✓ (scopes: ${out.scopes.join(', ')}). Credentials saved to ${out.savedTo}`;
    },
  },

  gmail_status: {
    description: 'Check whether Gmail is connected (saved OAuth credentials present and the token can be refreshed) and show the connected account address.',
    args: {},
    async run(ctx) {
      const creds = loadCredentials();
      if (!creds) return 'Gmail is NOT connected. Run gmail_auth once to sign in with the Google account.';
      const token = await accessToken();
      const profile = await gmailApi('/users/me/profile', { token });
      return `Gmail connected ✓ as ${profile.emailAddress} (${profile.messagesTotal ?? '?'} messages, ${profile.threadsTotal ?? '?'} threads). Scopes: ${(creds.scopes || []).join(', ') || 'unknown'}`;
    },
  },

  gmail_search: {
    description:
      'Search the Gmail mailbox with Gmail query syntax (e.g. "from:someone subject:invoice is:unread newer_than:7d") and return matching messages (id, from, subject, date, snippet). Use gmail_read with an id to read one in full.',
    args: {
      query: { type: 'string', description: 'Gmail search query (same syntax as the Gmail search box). Empty = newest messages.' },
      max: { type: 'number', description: 'Maximum results (default 10, max 50).' },
    },
    async run(ctx, { query = '', max = 10 } = {}) {
      const token = await accessToken();
      const limit = Math.min(Math.max(Number(max) || 10, 1), 50);
      const list = await gmailApi(`/users/me/messages?maxResults=${limit}${query ? `&q=${encodeURIComponent(query)}` : ''}`, { token });
      const ids = (list.messages || []).map((m) => m.id);
      if (!ids.length) return `No messages found${query ? ` for "${query}"` : ''}.`;
      const items = [];
      for (const id of ids) {
        const msg = await gmailApi(`/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`, { token });
        items.push(summarize(msg));
      }
      return items;
    },
  },

  gmail_read: {
    description: 'Read one email in full (headers and plain-text body) by message id, optionally including its attachment filenames.',
    args: {
      id: { type: 'string', description: 'Gmail message id (from gmail_search).' },
    },
    async run(ctx, { id } = {}) {
      requireText(id, 'id');
      const token = await accessToken();
      const msg = await gmailApi(`/users/me/messages/${encodeURIComponent(id)}?format=full`, { token });
      const attachments = [];
      const walk = (part) => {
        if (!part) return;
        if (part.filename && part.body?.attachmentId) attachments.push({ filename: part.filename, mimeType: part.mimeType, size: part.body.size });
        for (const child of part.parts || []) walk(child);
      };
      walk(msg.payload);
      return {
        ...summarize(msg),
        body: extractText(msg.payload),
        attachments,
      };
    },
  },

  gmail_send: {
    description: 'Send an email from the connected Gmail account (the user approves the recipient and subject first). Supports cc/bcc and HTML bodies; Arabic text is fine.',
    args: {
      to: { type: 'string', description: 'Recipient address (comma-separated for several).' },
      subject: { type: 'string', description: 'Subject line.' },
      body: { type: 'string', description: 'Message body (plain text, or HTML when html is true).' },
      cc: { type: 'string', description: 'Optional Cc addresses, comma-separated.' },
      bcc: { type: 'string', description: 'Optional Bcc addresses, comma-separated.' },
      html: { type: 'boolean', description: 'Send the body as HTML (default false: plain text).' },
      replyToMessageId: { type: 'string', description: 'Optional Gmail message id to reply to (sets In-Reply-To/References and keeps the thread).' },
    },
    async run(ctx, { to, subject, body, cc, bcc, html = false, replyToMessageId } = {}) {
      const recipients = String(to || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!recipients.length) throw new ToolError('"to" is required: give at least one recipient address.');
      await requireApproval(ctx, 'gmailWrite', `Send an email with Gmail:\n    To: ${recipients.join(', ')}\n    Subject: ${subject || '(no subject)'}`);
      const token = await accessToken();
      let threadId;
      let inReplyTo;
      let references;
      if (replyToMessageId) {
        const orig = await gmailApi(`/users/me/messages/${encodeURIComponent(replyToMessageId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`, { token });
        threadId = orig.threadId;
        inReplyTo = header(orig, 'Message-ID');
        references = [header(orig, 'References'), inReplyTo].filter(Boolean).join(' ');
      }
      const raw = buildRawMessage({
        to: recipients,
        cc: cc ? String(cc).split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        bcc: bcc ? String(bcc).split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        subject,
        body,
        html: Boolean(html),
        inReplyTo,
        references,
      });
      const sent = await gmailApi('/users/me/messages/send', { token, method: 'POST', body: { raw, ...(threadId ? { threadId } : {}) } });
      return `Email sent ✓ (message id ${sent.id}${sent.threadId ? `, thread ${sent.threadId}` : ''}) to ${recipients.join(', ')}.`;
    },
  },

  gmail_labels: {
    description: 'List the mailbox labels (name and id) of the connected Gmail account.',
    args: {},
    async run(ctx) {
      const token = await accessToken();
      const data = await gmailApi('/users/me/labels', { token });
      return (data.labels || []).map((l) => ({ id: l.id, name: l.name, type: l.type }));
    },
  },

  gmail_modify: {
    description: 'Change labels of one or more messages: e.g. mark read/unread (remove/add UNREAD), star (STARRED), move to a label, or trash (add "TRASH" / remove "INBOX").',
    args: {
      ids: { type: 'string', description: 'Message id or comma-separated ids.' },
      add: { type: 'string', description: 'Comma-separated label ids to add (e.g. STARRED, UNREAD, TRASH, or a custom label id).' },
      remove: { type: 'string', description: 'Comma-separated label ids to remove (e.g. UNREAD, INBOX).' },
    },
    async run(ctx, { ids, add, remove } = {}) {
      const idList = String(ids || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!idList.length) throw new ToolError('"ids" is required: give a message id or comma-separated ids.');
      const addLabels = String(add || '').split(',').map((s) => s.trim()).filter(Boolean);
      const removeLabels = String(remove || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!addLabels.length && !removeLabels.length) throw new ToolError('Give at least one label in "add" or "remove".');
      await requireApproval(ctx, 'gmailWrite', `Modify Gmail messages ${idList.join(', ')}:${addLabels.length ? ` add ${addLabels.join(', ')}` : ''}${removeLabels.length ? ` remove ${removeLabels.join(', ')}` : ''}`);
      const token = await accessToken();
      const results = [];
      for (const id of idList) {
        const data = await gmailApi(`/users/me/messages/${encodeURIComponent(id)}/modify`, {
          token,
          method: 'POST',
          body: { addLabelIds: addLabels, removeLabelIds: removeLabels },
        });
        results.push({ id: data.id, labels: data.labelIds || [] });
      }
      return results;
    },
  },
};

export const gmailTools = Object.entries(gmailSpecs).map(([name, spec]) => ({
  name,
  description: spec.description,
  parameters: { type: 'object', properties: spec.args ?? {} },
  execute: (args, ctx) => spec.run(ctx, args),
}));
