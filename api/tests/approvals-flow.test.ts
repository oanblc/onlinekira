import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, put, call, login, ok, errCode, tokens, db } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
const ADMIN = { 'x-admin-key': 'demo-admin' };
const daily = async (date: string) => { const r = await call('POST', '/admin/jobs/daily', { date }, null, ADMIN); assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json; };
const newFile = (address: string, tp: string, lp: string) => ({
  property: { address, district: 'Üsküdar', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
  landlord: { name: 'Ev Sahibi Test', phone: lp }, tenant: { name: 'Kiracı Test', phone: tp },
});
const ids = async (title: string) => (await db.query(`SELECT l.id AS lease, f.id AS file FROM leases l JOIN properties p ON p.id=l.property_id JOIN agent_files f ON f.lease_id=l.id WHERE p.title=$1`, [title])).rows[0] as { lease: string; file: string };
before(async () => { await resetDb(); T = await tokens(); });
const notes = async (token: string, title: string) => ok(await get('/notifications', token)).filter((n: any) => n.title === title).length;

test('Hatırlatma: 2., 4., 6. günde taraflara bir kez; 7. günde danışmana süre doldu; tekrar çalıştırmak çift bildirim üretmez (O1)', async () => {
  ok(await post('/agent/files', newFile('Hatırlat Sok. 1/1', '05320007501', '05320007502'), T.deniz), 201);
  const { lease, file } = await ids('Hatırlat Sok. 1/1');
  const tenant = await login('05320007501');
  await daily('2026-12-03'); // 1. gün: bu dosya için hatırlatma yok
  assert.equal(await notes(tenant.token, 'Onayınız bekleniyor'), 0);
  assert.equal((await daily('2026-12-04')).approvals.reminded >= 2, true); // 2. gün: iki taraf
  const n1 = await notes(tenant.token, 'Onayınız bekleniyor');
  assert.equal(n1, 1);
  await daily('2026-12-04'); // aynı gün tekrar: çift yok
  assert.equal(await notes(tenant.token, 'Onayınız bekleniyor'), 1);
  await daily('2026-12-06'); assert.equal(await notes(tenant.token, 'Onayınız bekleniyor'), 2);
  await daily('2026-12-08'); assert.equal(await notes(tenant.token, 'Onayınız bekleniyor'), 3);
  const before = await notes(T.deniz, 'Onay süresi doldu');
  const r = await daily('2026-12-09'); assert.ok(r.approvals.expired >= 2);
  assert.equal(await notes(T.deniz, 'Onay süresi doldu'), before + 2);
  await daily('2026-12-12'); assert.equal(await notes(T.deniz, 'Onay süresi doldu'), before + 2);
  // yeniden gönder: süre yeniden başlar, hatırlatmalar tekrar gider
  assert.equal(ok(await post(`/agent/files/${file}/approvals/resend`, {}, T.deniz)).resent, 2);
  await daily('2026-12-04');
  assert.equal(await notes(tenant.token, 'Onayınız bekleniyor'), 5); // 3 hatırlatma + yeniden gönderme bildirimi + yeni 2. gün hatırlatması
  const ev = ok(await get(`/leases/${lease}/events`, T.deniz)).events.map((e: any) => e.label);
  assert.ok(ev.some((l: string) => l.startsWith('Bekleyen onaylar yeniden gönderildi')));
  assert.ok(ev.includes('Kiracı onayının süresi doldu'));
  errCode(await post(`/agent/files/${file}/approvals/resend`, {}, T.burak), 403);
});

test('Şart düzeltme: sürüm açılır, onaylar sıfırlanır, taraflar yeniden onaya çağrılır, aynı şart sürüm açmaz (O2, O3)', async () => {
  ok(await post('/agent/files', newFile('Düzelt Sok. 2/2', '05320007511', '05320007512'), T.deniz), 201);
  const { lease, file } = await ids('Düzelt Sok. 2/2');
  const tenant = await login('05320007511'), landlord = await login('05320007512');
  // iki taraf şartları onaylar, dosya teslim aşamasına geçer
  for (const t of [tenant, landlord]) {
    const ap = ok(await get('/approvals/mine', t.token)).find((a: any) => a.fileId === file);
    ok(await post(`/approvals/${ap.id}/approve`, {}, t.token));
  }
  assert.equal((await db.query('SELECT stage FROM agent_files WHERE id=$1', [file])).rows[0].stage, 'handover');
  // hiçbir şey değişmeyen çağrı: sürüm açmaz
  const same = ok(await put(`/agent/files/${file}/terms`, { rent: 20000 }, T.deniz));
  assert.equal(same.changed, false);
  assert.equal((await db.query(`SELECT stage FROM agent_files WHERE id=$1`, [file])).rows[0].stage, 'handover');
  // kira değişir
  const r = ok(await put(`/agent/files/${file}/terms`, { rent: 21000, increase: { type: 'percent', value: '30' } }, T.deniz));
  assert.equal(r.changed, true); assert.equal(r.version, 2); assert.equal(r.total, 21000 + 630 + 126);
  assert.equal((await db.query('SELECT stage FROM agent_files WHERE id=$1', [file])).rows[0].stage, 'terms');
  const aps = (await db.query(`SELECT party, step, status FROM approvals WHERE file_id=$1 ORDER BY party`, [file])).rows;
  assert.deepEqual(aps, [{ party: 'landlord', step: 'terms', status: 'pending' }, { party: 'tenant', step: 'terms', status: 'pending' }]);
  const l = (await db.query('SELECT rent, fee, tax, total, increase_type, increase_value FROM leases WHERE id=$1', [lease])).rows[0];
  assert.deepEqual(l, { rent: 2100000, fee: 63000, tax: 12600, total: 2175600, increase_type: 'percent', increase_value: '30' });
  assert.equal(await notes(tenant.token, 'Kira şartları değişti'), 1); assert.equal(await notes(landlord.token, 'Kira şartları değişti'), 1);
  const v = ok(await get(`/leases/${lease}/terms-versions`, tenant.token));
  assert.deepEqual(v.map((x: any) => [x.version, x.terms.rent, x.reason]), [[2, 21000, 'Danışman şartları düzeltti'], [1, 20000, 'Dosya açıldı']]);
  const ev = ok(await get(`/leases/${lease}/events`, landlord.token)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Şartlar değişti, onaylar sıfırlandı (sürüm 2)'));
  // geçersiz girdiler ve yetki
  errCode(await put(`/agent/files/${file}/terms`, { startDate: '2028-01-01' }, T.deniz), 400, 'invalid_date'); // bitişten sonra
  errCode(await put(`/agent/files/${file}/terms`, { increase: { type: 'percent', value: '150' } }, T.deniz), 400, 'invalid_increase');
  errCode(await put(`/agent/files/${file}/terms`, {}, T.deniz), 400);
  errCode(await put(`/agent/files/${file}/terms`, { rent: 22000 }, T.burak), 403);
  // aktif kiranın şartı bu uçtan değişmez
  const moda = (await db.query(`SELECT f.id FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE p.title='Moda Cad. 24/6'`)).rows[0].id;
  errCode(await put(`/agent/files/${moda}/terms`, { rent: 25000 }, T.deniz), 409, 'active_lease');
});
