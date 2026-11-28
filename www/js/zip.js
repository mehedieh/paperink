// Minimal ZIP reader using the browser's native DecompressionStream (no library needed).
export class Zip {
  static async open(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    const z = new Zip(buf);
    z.readCentralDirectory();
    return z;
  }

  constructor(buf) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.entries = new Map(); // name -> { offset, csize, usize, method }
    this.lower = new Map();
  }

  readCentralDirectory() {
    const v = this.view;
    let eocd = -1;
    for (let i = this.buf.length - 22; i >= Math.max(0, this.buf.length - 65557); i--) {
      if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip archive');
    const count = v.getUint16(eocd + 10, true);
    let p = v.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    for (let i = 0; i < count; i++) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip directory');
      const method = v.getUint16(p + 10, true);
      const csize = v.getUint32(p + 20, true);
      const usize = v.getUint32(p + 24, true);
      const nlen = v.getUint16(p + 28, true);
      const elen = v.getUint16(p + 30, true);
      const clen = v.getUint16(p + 32, true);
      const offset = v.getUint32(p + 42, true);
      const name = dec.decode(this.buf.subarray(p + 46, p + 46 + nlen));
      this.entries.set(name, { offset, csize, usize, method });
      if (!this.lower.has(name.toLowerCase())) this.lower.set(name.toLowerCase(), name);
      p += 46 + nlen + elen + clen;
    }
  }

  resolve(name) {
    if (this.entries.has(name)) return name;
    return this.lower.get(name.toLowerCase()) || null;
  }

  has(name) { return this.resolve(name) !== null; }
  size(name) { const n = this.resolve(name); return n ? this.entries.get(n).usize : 0; }

  async bytes(name) {
    const n = this.resolve(name);
    if (!n) return null;
    const e = this.entries.get(n);
    const v = this.view;
    const nlen = v.getUint16(e.offset + 26, true);
    const elen = v.getUint16(e.offset + 28, true);
    const start = e.offset + 30 + nlen + elen;
    const data = this.buf.subarray(start, start + e.csize);
    if (e.method === 0) return data;
    if (e.method !== 8) throw new Error('Unsupported compression in ' + name);
    const ds = new DecompressionStream('deflate-raw');
    const out = new Response(new Blob([data]).stream().pipeThrough(ds));
    return new Uint8Array(await out.arrayBuffer());
  }

  async text(name) {
    const b = await this.bytes(name);
    if (!b) return null;
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
    return new TextDecoder('utf-8').decode(b).replace(/^﻿/, '');
  }

  async blob(name, type) {
    const b = await this.bytes(name);
    return b ? new Blob([b], { type: type || 'application/octet-stream' }) : null;
  }
}
