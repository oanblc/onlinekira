import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.UPLOADS_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'anahtar-up-'));
const { createApp } = await import('../src/app.ts');
const { makePool } = await import('../src/db/pool.ts');
const { wipe, migrate } = await import('../src/db/migrate.ts');
const { seed, DEMO_USERS } = await import('../src/seed.ts');

export { DEMO_USERS };
export const db = makePool(process.env.DATABASE_URL!);
export const app = createApp(db);
export async function resetDb() { await wipe(db); await migrate(db); await seed(db); }

export interface Res { status: number; json: any; }
export async function call(method: string, p: string, body?: unknown, token?: string | null, headers: Record<string, string> = {}): Promise<Res> {
  const res = await app.request(p, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}
export const get = (p: string, t?: string | null) => call('GET', p, undefined, t);
export const post = (p: string, b: unknown, t?: string | null) => call('POST', p, b, t);
export const put = (p: string, b: unknown, t?: string | null) => call('PUT', p, b, t);
export const patch = (p: string, b: unknown, t?: string | null) => call('PATCH', p, b, t);
export const del = (p: string, t?: string | null) => call('DELETE', p, undefined, t);

export async function login(phone: string, extra: Record<string, unknown> = {}): Promise<{ token: string; user: any; isNew: boolean }> {
  const r = await post('/auth/otp/request', { phone });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const v = await post('/auth/otp/verify', { phone, code: '123456', ...extra });
  assert.equal(v.status, 200, JSON.stringify(v.json));
  return v.json;
}
export const ok = (r: Res, status = 200) => { assert.equal(r.status, status, `${r.status} ${JSON.stringify(r.json)}`); return r.json; };
export const errCode = (r: Res, status: number, code?: string) => { assert.equal(r.status, status, `${r.status} ${JSON.stringify(r.json)}`); if (code) assert.equal(r.json?.error?.code, code); return r.json; };
export async function tokens() {
  const [elif, mehmet, deniz, burak] = await Promise.all([DEMO_USERS.elif, DEMO_USERS.mehmet, DEMO_USERS.deniz, DEMO_USERS.burak].map((p) => login(p)));
  return { elif: elif!.token, mehmet: mehmet!.token, deniz: deniz!.token, burak: burak!.token };
}
export async function leaseOf(token: string) { const l = ok(await get('/leases', token)); return l[0].id as string; }
