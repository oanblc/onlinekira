/** Küçük bir DER (ASN.1) okuyucu: yalnızca kimlik çipi imza kontrolü için gereken yapıları çözer. */
export interface Tlv { tag: number; start: number; hdr: number; end: number; buf: Buffer }
export function readTlv(buf: Buffer, off = 0): Tlv {
  if (off >= buf.length) throw new Error('der_truncated');
  let p = off, tag = buf[p++]!;
  if ((tag & 0x1f) === 0x1f) { let b: number; do { b = buf[p++]!; tag = tag * 256 + b; } while (b & 0x80); }
  let len = buf[p++]!;
  if (len & 0x80) { const n = len & 0x7f; if (n === 0 || n > 4) throw new Error('der_length'); len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[p++]!; }
  if (p + len > buf.length) throw new Error('der_truncated');
  return { tag, start: off, hdr: p - off, end: p + len, buf };
}
export const content = (t: Tlv) => t.buf.subarray(t.start + t.hdr, t.end);
export const raw = (t: Tlv) => t.buf.subarray(t.start, t.end);
export function children(t: Tlv): Tlv[] {
  const out: Tlv[] = []; const c = content(t);
  let p = 0;
  while (p < c.length) { const x = readTlv(c, p); out.push(x); p = x.end; }
  return out;
}
export function oid(t: Tlv): string {
  const b = content(t); const parts: number[] = [Math.floor(b[0]! / 40), b[0]! % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i]! & 0x7f); if (!(b[i]! & 0x80)) { parts.push(v); v = 0; } }
  return parts.join('.');
}
export const int = (t: Tlv) => { const b = content(t); let v = 0; for (const x of b) v = v * 256 + x; return v; };
