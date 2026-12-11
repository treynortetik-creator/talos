// A tiny zip writer for tests, so the upload route meets real crafted archives: any raw name bytes, stored or deflated data, a mode that says
// "symbolic link", sizes that lie, many entries. Nothing here is a general zip library.
import { deflateRawSync } from 'node:zlib';

export interface ZEntry {
  name: string | Buffer;
  data?: Buffer | string;
  /** Unix mode in the high half of the external attributes (default 0o100644); 0o120777 is a symbolic link. */
  mode?: number;
  /** 0 = stored, 8 = deflate (default 8). */
  method?: 0 | 8;
  /** What the headers SAY the sizes are, when they should lie. */
  declaredSize?: number;
  declaredCompressed?: number;
  /** Raw, already compressed bytes to use instead of compressing `data` (for a stream that inflates to more than it declares). */
  rawCompressed?: Buffer;
  /** The system the zip says made it (3 = Unix, 0 = DOS, 19 = OS X); default 3. */
  host?: number;
}

const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export const crc32 = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export function makeZip(entries: ZEntry[]): Buffer {
  const parts: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '', 'utf8');
    const method = e.method ?? 8;
    const comp = e.rawCompressed ?? (method === 8 ? deflateRawSync(data) : data);
    const crc = crc32(data);
    const usize = e.declaredSize ?? data.length;
    const csize = e.declaredCompressed ?? comp.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(csize, 18); lh.writeUInt32LE(usize, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(((e.host ?? 3) << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(csize, 20); ch.writeUInt32LE(usize, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** A multipart/form-data body from parts: { name, filename?, data }. */
export function multipart(parts: { name: string; filename?: string; data: Buffer | string }[], boundary = 'XXXXnyxboundary'): { body: Buffer; type: string } {
  const out: Buffer[] = [];
  for (const p of parts) {
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename.replace(/"/g, '%22')}"` : ''}\r\n${p.filename !== undefined ? 'Content-Type: application/octet-stream\r\n' : ''}\r\n`;
    out.push(Buffer.from(head, 'utf8'), Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data, 'utf8'), Buffer.from('\r\n'));
  }
  out.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(out), type: `multipart/form-data; boundary=${boundary}` };
}
