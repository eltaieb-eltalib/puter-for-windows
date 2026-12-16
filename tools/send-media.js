// send_media: show the user an image, video, audio file or downloadable file
// from the workspace as a real bubble in the web chat. The tool validates the
// path (inside the workspace, not a hidden internal path, exists, non-empty,
// <= 50 MB), builds a same-origin URL served by the local web server (/api/shot
// for .puter-screens screenshots, /api/file otherwise) and emits a `media`
// event so the live page renders it immediately. The small JSON result is
// stored as the tool message, so the web server maps it back to a `media`
// bubble after a reload or session switch (see mapSessionMessages).
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { display } from './helpers.js';

export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg', 'ico']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba']);

export function mediaKindOf(filePath) {
  const ext = path.extname(String(filePath ?? '')).toLowerCase().replace(/^\./, '');
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'file';
}

// /api/shot serves ONLY lowercase .puter-screens/*.png; anything else goes through
// /api/file (which serves the rest of the workspace, including uppercase .PNG).
const SHOT_ROUTE = /^\.puter-screens\/[^/]+\.png$/;
const SHOT_ALLOWED = /^\.puter-screens\/[^/]+\.png$/i;

export function mediaUrlFor(relPath) {
  const clean = String(relPath ?? '').replace(/\\/g, '/');
  if (SHOT_ROUTE.test(clean)) return '/api/shot?path=' + encodeURIComponent(clean);
  return '/api/file?path=' + encodeURIComponent(clean);
}

const sendMediaTool = {
  name: 'send_media',
  description:
    'Show the user a file from the workspace as a real media bubble in the chat: images render inline (click opens a fullscreen gallery with left/right navigation), videos and audio get players, other files get a download card. USE THIS whenever the user asks to see/show/send a picture, screenshot, chart, video, audio or file, or when something you produced or downloaded (image, video, document) should be shown to them. The file must already exist inside the workspace — generate or download it first, then pass its path here. Do not just paste a path or a Markdown link when the user wants to see the media: call send_media so it actually appears.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path of an existing file inside the workspace (relative to the workspace root, or an absolute path inside it).' },
      caption: { type: 'string', description: 'Optional short caption to show under the media, in the user language.' },
    },
    required: ['path'],
  },
  async execute(args, ctx) {
    const input = typeof args?.path === 'string' ? args.path.trim() : '';
    if (!input) throw new ToolError('send_media needs a file path.');
    let resolved;
    try {
      resolved = ctx.guard.resolve(input);
    } catch (err) {
      throw new ToolError(String(err?.message ?? err));
    }
    if (!resolved.inside) {
      throw new ToolError(
        `send_media can only show files inside the workspace (${ctx.guard.root}); "${input}" is outside it. Copy or download the file into the workspace first.`,
      );
    }
    const rel = display(ctx, resolved.real);
    const segments = rel.split('/');
    const isShot = SHOT_ALLOWED.test(rel);
    const hidden = segments.some((seg, i) => seg.startsWith('.') && !(isShot && i === 0));
    if (hidden) {
      throw new ToolError(`"${rel}" is a hidden internal path and cannot be sent to the chat.`);
    }
    let stat;
    try {
      stat = await fs.stat(resolved.real);
    } catch {
      throw new ToolError(`File not found: ${rel}. Create or download it first, then call send_media.`);
    }
    if (!stat.isFile()) throw new ToolError(`"${rel}" is not a file.`);
    if (stat.size <= 0) throw new ToolError(`"${rel}" is empty (0 bytes), so there is nothing to show.`);
    if (stat.size > MAX_MEDIA_BYTES) {
      throw new ToolError(
        `"${rel}" is ${(stat.size / (1024 * 1024)).toFixed(1)} MB — over the 50 MB limit for send_media. Compress or split it first.`,
      );
    }
    const kind = mediaKindOf(rel);
    const name = path.basename(rel);
    const caption = typeof args?.caption === 'string' ? args.caption.trim().slice(0, 500) : '';
    const url = mediaUrlFor(rel);
    const payload = { path: rel, url, kind, name, caption, bytes: stat.size };
    if (typeof ctx?.emit === 'function') ctx.emit({ type: 'media', ...payload });
    const summary = `Sent ${kind} to the chat: ${name}${caption ? ` — ${caption}` : ''}`;
    return { sent: true, ...payload, summary };
  },
};

export const sendMediaTools = [sendMediaTool];
