// Minimal pure-Node PNG decode + region pixel-diff. No new dependencies:
// Node's built-in zlib inflates IDAT, so this survives a host replacement
// (unlike a PIL/ImageMagick helper, which would vanish with the apt/pip
// installs). Used to verify a dialog REALLY closed: OCR alone lies — runs
// 23/27 declared Text Services closed while it was still open — so the
// close gate compares pixels of the dialog's region before/after the close
// action. QMP screendumps are 8-bit RGB, non-interlaced; that is all this
// decoder supports, anything else throws a clear error and the caller falls
// back to the OCR-only check.

import zlib from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode an 8-bit RGB/RGBA non-interlaced PNG. Returns { width, height, channels, data } (row-major, no padding). */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width;
  let height;
  let bitDepth;
  let colorType;
  let interlace;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (!width || !height) throw new Error('PNG has no IHDR');
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`unsupported PNG: bitDepth ${bitDepth}, interlace ${interlace} (only 8-bit non-interlaced)`);
  }
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  if (!channels) throw new Error(`unsupported PNG color type ${colorType} (only RGB/RGBA 8-bit)`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error('PNG IDAT too short for its dimensions');
  const data = Buffer.alloc(width * height * channels);
  let p = 0;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const out = data.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`unknown PNG filter ${filter}`);
      out[x] = v;
    }
    prev = Buffer.from(out);
  }
  return { width, height, channels, data };
}

/**
 * Fraction of pixels inside `region` ({x, y, w, h} in screen pixels) whose
 * max per-channel difference exceeds `delta` (default 24 — ignores JPEG-like
 * noise and a moved mouse cursor, catches any real content change).
 * Returns { fraction, changed, total }. Throws on size/channel mismatch or
 * an empty region.
 */
export function regionDiff(a, b, { x, y, w, h, delta = 24 } = {}) {
  if (a.width !== b.width || a.height !== b.height) throw new Error('PNG sizes differ');
  if (a.channels !== b.channels) throw new Error('PNG channel counts differ');
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(a.width, x + w);
  const y1 = Math.min(a.height, y + h);
  const ch = a.channels;
  let changed = 0;
  let total = 0;
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      total++;
      const o = (py * a.width + px) * ch;
      let maxd = 0;
      for (let c = 0; c < ch; c++) {
        const d = Math.abs(a.data[o + c] - b.data[o + c]);
        if (d > maxd) maxd = d;
      }
      if (maxd > delta) changed++;
    }
  }
  if (!total) throw new Error('empty diff region');
  return { fraction: changed / total, changed, total };
}
