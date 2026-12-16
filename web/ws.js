// (277) Minimal RFC 6455 server side (text frames), copied from the bridge relay. No dependencies.
import crypto from 'node:crypto';
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const wsAccept = (key) => crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
export function wsFrame(opcode, payload) {
  const len = payload.length; let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
export function wsParser(onMessage, onControl, onError, maxMessage = 1024 * 1024) {
  let buf = Buffer.alloc(0), frag = [], fragLen = 0;
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = !!(buf[0] & 0x80), op = buf[0] & 0x0f, masked = !!(buf[1] & 0x80);
      let len = buf[1] & 0x7f, off = 2;
      if (!masked) return onError(new Error('unmasked client frame'));
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; const b = buf.readBigUInt64BE(2); if (b > BigInt(maxMessage)) return onError(new Error('too large')); len = Number(b); off = 10; }
      if (len > maxMessage) return onError(new Error('too large'));
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4); const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);
      if (op >= 0x8) { onControl(op, data); continue; }
      if (op === 0x0 || op === 0x1) {
        frag.push(data); fragLen += data.length; if (fragLen > maxMessage) return onError(new Error('too large'));
        if (fin) { const msg = Buffer.concat(frag).toString('utf8'); frag = []; fragLen = 0; onMessage(msg); }
      }
    }
  };
}
