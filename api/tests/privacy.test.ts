import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, del, call, login, ok, errCode, tokens, db, DEMO_USERS } from './helpers.ts';
import { decryptTc, encryptTc } from '../src/services/privacy.ts';

let T: Awaited<ReturnType<typeof tokens>>;
let bosDan: string;
const ADMIN = { 'x-admin-key': 'demo-admin' };
const admin = (m: string, p: string, b?: unknown) => call(m, p, b, null, ADMIN);
const newFile = (address: string, tp: string, lp: string, tn: string, ln: string) => ({
  property: { address, district: 'Üsküdar', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
  landlord: { name: ln, phone: lp }, tenant: { name: tn, phone: tp },
});
const ids = async (title: string) => (await db.query(`SELECT l.id AS lease, f.id AS file FROM leases l JOIN properties p ON p.id=l.property_id JOIN agent_files f ON f.lease_id=l.id WHERE p.title=$1`, [title])).rows[0] as { lease: string; file: string };
const chip = (token: string, tc: string, given: string, surname: string) => post('/me/identity/demo', { tcNo: tc, givenNames: given, surname, birthDate: '1990-01-15' }, token);
before(async () => { await resetDb(); T = await tokens(); bosDan = (await login(DEMO_USERS.bosDanisman)).token; });

test('Kimlik numarası şifreli saklanır: düz metin veritabanında yok, geri çözülebilir', async () => {
  const blob = encryptTc('10000000146');
  assert.ok(!blob.includes('10000000146')); assert.equal(decryptTc(blob), '10000000146');
  assert.notEqual(encryptTc('10000000146'), blob); // her seferinde farklı (rastgele IV)
  assert.equal(decryptTc(blob.slice(0, -4) + 'AAAA'), null); // bozulmuş veri çözülmez
});

test('Taraflar kimlik numarasını tam görür, yabancı göremez; kapanıp 90 gün geçince maskelenir ve danışman arşive düşer (G1, G2)', async () => {
  ok(await post('/agent/files', newFile('Gizli Sok. 1/1', '05320008101', '05320008102', 'Ali Veli Kaya', 'Ayşe Nur Demir'), T.deniz), 201);
  const { lease, file } = await ids('Gizli Sok. 1/1');
  const t = await login('05320008101'), l = await login('05320008102');
  ok(await chip(t.token, '10000000146', 'ALI VELI', 'KAYA')); ok(await chip(l.token, '10000000238', 'AYSE NUR', 'DEMIR'));
  for (const tok of [t.token, l.token, T.deniz]) {
    const p = ok(await get(`/leases/${lease}/parties`, tok));
    assert.deepEqual(p.map((x: any) => [x.role, x.tcNo, x.identityStatus]), [['tenant', '10000000146', 'verified'], ['landlord', '10000000238', 'verified']]);
  }
  errCode(await get(`/leases/${lease}/parties`, T.burak), 403);
  assert.ok(!JSON.stringify((await db.query('SELECT * FROM users WHERE phone=$1', ['05320008101'])).rows[0]).includes('10000000146')); // düz metin yok
  // dosya kapanır; 30 gün sonra hâlâ tam görünür
  ok(await admin('POST', `/admin/leases/${lease}/state`, { to: 'closed', reason: 'Test kapanışı' }));
  await db.query(`UPDATE file_events SET created_at='2026-11-02' WHERE lease_id=$1 AND kind='state_changed' AND data->>'to'='closed'`, [lease]);
  assert.equal(ok(await get(`/leases/${lease}/parties`, t.token))[1].tcNo, '10000000238');
  // 123 gün sonra: taraflara maskeli, danışmana arşiv
  await db.query(`UPDATE file_events SET created_at='2026-08-01' WHERE lease_id=$1 AND kind='state_changed' AND data->>'to'='closed'`, [lease]);
  const m = ok(await get(`/leases/${lease}/parties`, t.token));
  assert.deepEqual(m.map((x: any) => [x.tcNo, x.tcHidden]), [['•••••••••46', true], ['•••••••••38', true]]);
  errCode(await get(`/leases/${lease}/parties`, T.deniz), 403, 'archived');
  errCode(await get(`/agent/files/${file}`, T.deniz), 403, 'archived');
  errCode(await get(`/leases/${lease}/payments`, T.deniz), 403, 'archived');
  ok(await get(`/leases/${lease}/events`, T.deniz)); ok(await get(`/leases/${lease}/terms-versions`, T.deniz)); // sözleşme kaydı okunur
  ok(await get(`/leases/${lease}/payments`, t.token)); // kiracı kendi geçmişini okumaya devam eder
});

test('Hesap silme talebi: açık dosya varken kaydedilir, dosya kapanıp arşiv süresi dolunca anonimleştirilir (K17, G5)', async () => {
  ok(await post('/agent/files', newFile('Silme Sok. 2/2', '05320008111', '05320008112', 'Kiracı Silinecek', 'Ev Sahibi Kalan'), T.deniz), 201);
  const { lease } = await ids('Silme Sok. 2/2');
  const t = await login('05320008111');
  ok(await chip(t.token, '10000000329', 'KIRACI', 'SILINECEK'));
  const r = await del('/me', t.token); assert.equal(r.status, 202); assert.equal(r.json.scheduled, true);
  ok(await get('/me', t.token)); // hesap şimdi sürer
  const run = async (date: string) => ok(await admin('POST', '/admin/jobs/daily', { date })).anonymized;
  assert.equal(await run('2026-12-02'), 0); // dosya açık
  ok(await admin('POST', `/admin/leases/${lease}/state`, { to: 'closed', reason: 'Test kapanışı' }));
  await db.query(`UPDATE file_events SET created_at='2026-11-02' WHERE lease_id=$1 AND kind='state_changed' AND data->>'to'='closed'`, [lease]);
  assert.equal(await run('2026-12-02'), 0); // kapanalı 30 gün: arşiv süresi dolmadı
  await db.query(`UPDATE file_events SET created_at='2026-08-01' WHERE lease_id=$1 AND kind='state_changed' AND data->>'to'='closed'`, [lease]);
  assert.equal(await run('2026-12-02'), 1);
  errCode(await get('/me', t.token), 401);
  const u = (await db.query(`SELECT name, tc_hash, tc_enc, tc_last4, chip_name, deleted_at FROM users WHERE phone LIKE 'deleted-%' AND name='Silinmiş kullanıcı' ORDER BY deleted_at DESC LIMIT 1`)).rows[0];
  assert.deepEqual([u.tc_hash, u.tc_enc, u.tc_last4, u.chip_name], [null, null, null, null]); assert.ok(u.deleted_at);
  assert.equal(await run('2026-12-02'), 0); // yeniden çalışınca bir şey olmaz
});

test('Danışman askıya alma: yeni işlem yapamaz, taraflar ve erişimleri sürer, dosyalar toplu devredilir, yeniden açılabilir (D4)', async () => {
  errCode(await admin('POST', `/admin/agents/${(await db.query('SELECT id FROM users WHERE phone=$1', [DEMO_USERS.elif])).rows[0].id}/suspend`, { reason: 'Danışman değil' }), 404);
  const deniz = (await db.query('SELECT id FROM users WHERE phone=$1', [DEMO_USERS.deniz])).rows[0].id;
  errCode(await call('POST', `/admin/agents/${deniz}/suspend`, { reason: 'Lisans iptali' }, null), 403);
  ok(await admin('POST', `/admin/agents/${deniz}/suspend`, { reason: 'Lisans iptali' }));
  errCode(await get('/agent/home', T.deniz), 403, 'agent_suspended');
  errCode(await post('/agent/files', newFile('Askı Sok. 3/3', '05320008121', '05320008122', 'A B', 'C D'), T.deniz), 403, 'agent_suspended');
  const lease = (await db.query(`SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title='Moda Cad. 24/6'`)).rows[0].id;
  ok(await get(`/leases/${lease}/events`, T.elif)); // taraflar etkilenmez
  assert.ok(ok(await get('/notifications', T.elif)).some((n: any) => n.title === 'Danışmanınız değişecek'));
  assert.ok(ok(await get(`/leases/${lease}/events`, T.elif)).events.some((e: any) => e.label === 'Danışman hesabı askıya alındı'));
  const before = ok(await get('/agent/files', bosDan)).length;
  const r = ok(await admin('POST', `/admin/agents/${deniz}/transfer-all`, { toPhone: DEMO_USERS.bosDanisman }));
  assert.ok(r.transferred >= 3);
  assert.equal(ok(await get('/agent/files', bosDan)).length, before + r.transferred);
  ok(await get(`/leases/${lease}/events`, bosDan));
  ok(await admin('POST', `/admin/agents/${deniz}/reinstate`, {}));
  ok(await get('/agent/home', T.deniz));
  errCode(await admin('POST', `/admin/agents/${deniz}/reinstate`, {}), 404);
});
