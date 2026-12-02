import crypto from 'node:crypto';
import { config } from '../config.ts';
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
export function signToken(payload: { sid: string; uid: string; exp: number }): string {
  const body = b64(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', config.secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}
export function verifyToken(t: string): { sid: string; uid: string; exp: number } | null {
  const [body, sig] = t.split('.');
  if (!body || !sig) return null;
  const exp = crypto.createHmac('sha256', config.secret).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(exp);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.sid || !p.uid || typeof p.exp !== 'number' || p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}
