import fs from 'node:fs/promises';
import path from 'node:path';

// Pending screenshot for vision input (Savant / Chat Completions image input).
//
// screen_capture saves a PNG and records its workspace-relative path here;
// the agent loop sends it as an image_url part with every model call while
// it is current, as its own user message at the END of the history — the
// latest turn, where a vision model actually looks. (An image attached to
// the original user message was received by the gateway but ignored by
// Savant in a live run: the model never looked back at it.) The message
// is removed right after each call, so the image never lingers in the
// stored history or the session file. A newer capture replaces the path;
// a screen_act clears it (the screen changed, the shot is stale).
// Dependency-free on purpose: tools/computer.js writes, core/agent-loop.js
// reads, and neither may import the other.
//
// Privacy: a screenshot is only ever attached after the computer-observe
// approval (screen_capture asks for it), and only to a provider that
// declares Chat Completions image input (provider.supportsImageInput).

let pending = null;

export function setPendingScreenshot(relativePath) {
  pending = String(relativePath ?? '').trim() || null;
}

/** Peek at the current screenshot without consuming it (the loop re-reads it every call while it is current). */
export function getPendingScreenshot() {
  return pending;
}

export function takePendingScreenshot() {
  const p = pending;
  pending = null;
  return p;
}

export function clearPendingScreenshot() {
  pending = null;
}

/**
 * A tool just ran: a screen_act changed the screen, so the current
 * screenshot is stale and must not be sent again. Any other tool leaves
 * it alone (a fresh screen_capture replaces it by setting a new path).
 */
export function noteToolExecuted(name) {
  if (name === 'screen_act') pending = null;
}

/** Text that rides with the image so the model knows what it is looking at. */
export const SCREENSHOT_TEXT = 'Screenshot of the current screen (attached image): describe what you see before acting on it.';

/**
 * Append the screenshot as its own user message, at the end of the
 * history — the LATEST turn, where a vision model actually looks. Returns
 * the message object, so the loop can remove it right after the call.
 * The text part tells the model what the image is.
 */
export function appendScreenshotMessage(messages, imagePart) {
  const m = { role: 'user', content: [{ type: 'text', text: SCREENSHOT_TEXT }, imagePart] };
  messages.push(m);
  return m;
}

/** Remove an ephemeral screenshot message the loop appended (by identity). */
export function removeMessage(messages, message) {
  const i = (messages ?? []).indexOf(message);
  if (i >= 0) messages.splice(i, 1);
}

/**
 * Read a pending screenshot file as a Chat Completions image_url part
 * (base64 data URL). Never reads outside the workspace root; null when the
 * file is missing, empty or over maxBytes (default 8 MiB — a full-screen
 * PNG is normally well under that).
 */
export async function readScreenshotPart(root, relativePath, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const base = path.resolve(root);
  const abs = path.resolve(base, relativePath);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  const buf = await fs.readFile(abs).catch(() => null);
  if (!buf || !buf.length || buf.length > maxBytes) return null;
  return { type: 'image_url', image_url: { url: `data:image/png;base64,${buf.toString('base64')}` } };
}
