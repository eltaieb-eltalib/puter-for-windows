// (234) Minimal QR encoder — byte mode, ECC level L, versions 1-10, mask 0.
// Zero-dependency (the repo ships no node_modules); enough for pairing codes.
// Returns { size, modules: Uint8Array (row-major, 1 = dark) }.
const ECC_PER_BLOCK_L = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18];
const NUM_BLOCKS_L = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

function gfTables() {
  const exp = new Uint8Array(512), log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) { exp[i] = x; log[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  return { exp, log };
}
const GF = gfTables();
const gmul = (a, b) => (a && b ? GF.exp[GF.log[a] + GF.log[b]] : 0);

function rsGenerator(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) { next[j] ^= gmul(poly[j], GF.exp[i]); next[j + 1] ^= poly[j]; }
    poly = next;
  }
  return poly;
}
function rsRemainder(data, deg) {
  const gen = rsGenerator(deg);
  const rem = new Array(deg).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < deg; i++) rem[i] ^= gmul(gen[deg - 1 - i], factor); // gen is ascending-order
  }
  return rem;
}

const cap = (v) => [19, 34, 55, 80, 108, 136, 156, 194, 232, 274][v - 1]; // data codewords, ECC L

export function encodeQr(text) {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v <= 10; v++) {
    const dataCw = cap(v);
    if (2 + bytes.length <= dataCw) { version = v; break; }
  }
  if (!version) throw new Error('QR: text too long');
  const size = version * 4 + 17;
  const dataCwTotal = cap(version);
  // bit stream: mode(0100) + len(8) + data + terminator + pad
  const bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0b0100, 4); push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  const capacityBits = dataCwTotal * 8;
  push(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const PAD = [0xec, 0x11];
  for (let i = 0; data.length < dataCwTotal; i++) data.push(PAD[i % 2]);
  // blocks + ECC
  const nBlocks = NUM_BLOCKS_L[version - 1], eccLen = ECC_PER_BLOCK_L[version - 1];
  const shortLen = Math.floor(dataCwTotal / nBlocks);
  const blocks = [];
  let k = 0;
  for (let i = 0; i < nBlocks; i++) {
    const len = shortLen + (i >= nBlocks - (dataCwTotal % nBlocks) ? 1 : 0);
    const d = data.slice(k, k + len); k += len;
    blocks.push({ data: d, ecc: rsRemainder(d, eccLen) });
  }
  // interleave
  const all = [];
  const maxD = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxD; i++) for (const b of blocks) if (i < b.data.length) all.push(b.data[i]);
  for (let i = 0; i < eccLen; i++) for (const b of blocks) all.push(b.ecc[i]);
  // matrix
  const m = Array.from({ length: size }, () => new Array(size).fill(-1)); // -1 unset
  const finder = (r, c) => { for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) { const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue; m[rr][cc] = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))) ? 1 : 0; } };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) { m[6][i] = i % 2 === 0 ? 1 : 0; m[i][6] = i % 2 === 0 ? 1 : 0; }
  for (const ar of ALIGN[version - 1]) for (const ac of ALIGN[version - 1]) {
    if (m[ar]?.[ac] !== -1 && m[ar]?.[ac] !== undefined) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) m[ar + dr][ac + dc] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0;
  }
  m[size - 8][8] = 1; // dark module
  // reserve format info areas
  for (let i = 0; i <= 8; i++) { if (i !== 6) { if (m[8][i] === -1) m[8][i] = 0; if (m[i][8] === -1) m[i][8] = 0; } }
  for (let i = 0; i < 8; i++) { if (m[8][size - 1 - i] === -1) m[8][size - 1 - i] = 0; if (m[size - 1 - i][8] === -1) m[size - 1 - i][8] = 0; }
  // data placement, mask 0: (r + c) % 2 === 0 flips
  let bitIdx = 0; const allBits = [];
  for (const b of all) for (let i = 7; i >= 0; i--) allBits.push((b >> i) & 1);
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col = 5;
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (const cc of [col, col - 1]) {
        if (m[row][cc] === -1) {
          let bit = allBits[bitIdx++] ?? 0;
          if ((row + cc) % 2 === 0) bit ^= 1;
          m[row][cc] = bit;
        }
      }
    }
    upward = !upward;
  }
  // format info: ECC L = 01, mask 0 -> data 01000, BCH, XOR 101010000010010
  let fmt = 0b01000 << 10;
  const g = 0b10100110111;
  let rem = fmt;
  for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= g << (i - 10);
  fmt = (((0b01000 << 10) | rem) ^ 0b101010000010010) & 0x7fff;
  const fbits = [];
  for (let i = 14; i >= 0; i--) fbits.push((fmt >> i) & 1);
  for (let i = 0; i <= 5; i++) m[8][i] = fbits[i];
  m[8][7] = fbits[6]; m[8][8] = fbits[7]; m[7][8] = fbits[8];
  for (let i = 9; i <= 14; i++) m[14 - i][8] = fbits[i];
  for (let i = 0; i < 8; i++) m[size - 1 - i][8] = fbits[i];
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = (fmt >> i) & 1; // horizontal copy is LSB-first
  m[size - 8][8] = 1;
  return { size, modules: m.map((row) => row.map((v) => (v === 1 ? 1 : 0))) };
}

export function qrSvg(text, { scale = 6, margin = 4 } = {}) {
  const { size, modules } = encodeQr(text);
  const dim = (size + margin * 2) * scale;
  let rects = '';
  modules.forEach((row, r) => row.forEach((v, c) => { if (v) rects += `<rect x="${(c + margin) * scale}" y="${(r + margin) * scale}" width="${scale}" height="${scale}"/>`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}"><rect width="${dim}" height="${dim}" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
}
