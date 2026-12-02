import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, put, call, login, ok, errCode, tokens, leaseOf, db } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
const ADMIN = { 'x-admin-key': 'demo-admin' };
const daily = async (date: string) => ok(await call('POST', '/admin/jobs/daily', { date }, null, ADMIN));
const notes = async (token: string, title: string) => ok(await get('/notifications', token)).filter((n: any) => n.title === title).length;
const stateOf = async (lease: string) => (await db.query('SELECT file_state s FROM leases WHERE id=$1', [lease])).rows[0].s as string;
const fileOf = async (lease: string) => (await db.query('SELECT id FROM agent_files WHERE lease_id=$1', [lease])).rows[0].id as string;
before(async () => { await resetDb(); T = await tokens(); });

test('Bitişe 60 gün kala dosya "bitiyor" olur, danışman ve taraflar bilgilendirilir, tekrar çalıştırınca çift bildirim yok (D8)', async () => {
  const lease = await leaseOf(T.elif); // Moda: bitiş 2027-02-28
  await daily('2026-12-29'); assert.equal(await stateOf(lease), 'active'); // 61 gün
  await daily('2026-12-30'); assert.equal(await stateOf(lease), 'ending'); // 60 gün
  assert.equal(await notes(T.elif, 'Kira sözleşmeniz bitişe yaklaşıyor'), 1); assert.equal(await notes(T.mehmet, 'Kira sözleşmeniz bitişe yaklaşıyor') >= 1, true);
  assert.equal(await notes(T.deniz, 'Kira bitişe yaklaşıyor') >= 1, true);
  await daily('2026-12-31'); assert.equal(await notes(T.elif, 'Kira sözleşmeniz bitişe yaklaşıyor'), 1);
  const ev = ok(await get(`/leases/${lease}/events`, T.elif)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Durum: Aktif → Bitiyor (Bitişe 60 gün kaldı)'));
});

test('Süre uzatma: yeni dönemler açılır, şart sürümü kaydedilir, dosya yeniden aktif olur; geçersiz tarih ve yetki reddedilir', async () => {
  const lease = await leaseOf(T.elif), file = await fileOf(lease);
  errCode(await post(`/agent/files/${file}/extend`, { endDate: '2027-02-28' }, T.deniz), 400, 'invalid_date');
  errCode(await post(`/agent/files/${file}/extend`, { endDate: '2040-01-01' }, T.deniz), 400, 'invalid_date');
  errCode(await post(`/agent/files/${file}/extend`, { endDate: '2027-05-31' }, T.burak), 403);
  const r = ok(await post(`/agent/files/${file}/extend`, { endDate: '2027-05-31' }, T.deniz));
  assert.equal(r.periodsAdded, 3);
  assert.equal(await stateOf(lease), 'active');
  const pays = ok(await get(`/leases/${lease}/payments`, T.elif)).filter((p: any) => p.kind === 'rent');
  assert.deepEqual(pays.slice(0, 3).map((p: any) => [p.period, p.status === 'upcoming' || p.status === 'due']), [['2027-05', true], ['2027-04', true], ['2027-03', true]]);
  const v = ok(await get(`/leases/${lease}/terms-versions`, T.elif));
  assert.equal(v[0].terms.endDate, '2027-05-31'); assert.equal(v[0].reason, 'Süre uzatıldı');
  assert.ok(await notes(T.elif, 'Kira süresi uzatıldı') >= 1);
});

test('Erken fesih: iki taraf onaylar, sonraki dönemlerin ödemesi kapanır; ret öneriyi iptal eder; aynı anda tek öneri (D9)', async () => {
  const lease = await leaseOf(T.elif), file = await fileOf(lease);
  errCode(await post(`/agent/files/${file}/terminate`, { endDate: '2026-11-01', reason: 'geçmiş tarih' }, T.deniz), 400, 'invalid_date');
  errCode(await post(`/agent/files/${file}/terminate`, { endDate: '2027-03-31', reason: 'x' }, T.deniz), 400);
  ok(await post(`/agent/files/${file}/terminate`, { endDate: '2027-03-31', reason: 'Taşınma nedeniyle' }, T.deniz), 201);
  errCode(await post(`/agent/files/${file}/terminate`, { endDate: '2027-04-30', reason: 'ikinci öneri' }, T.deniz), 409, 'termination_pending');
  assert.equal(ok(await get(`/leases/${lease}/termination`, T.elif)).termination.status, 'pending');
  errCode(await post(`/leases/${lease}/termination/approve`, {}, T.burak), 403);
  assert.equal(ok(await post(`/leases/${lease}/termination/reject`, {}, T.elif)).status, 'cancelled');
  errCode(await post(`/leases/${lease}/termination/approve`, {}, T.mehmet), 404); // iptal olmuş
  // yeni öneri, iki taraf onaylar
  ok(await post(`/agent/files/${file}/terminate`, { endDate: '2027-03-31', reason: 'Taşınma nedeniyle' }, T.deniz), 201);
  assert.equal(ok(await post(`/leases/${lease}/termination/approve`, {}, T.elif)).status, 'pending');
  const done = ok(await post(`/leases/${lease}/termination/approve`, {}, T.mehmet));
  assert.equal(done.status, 'approved'); assert.equal(done.cancelledPayments, 2); // 2027-04 ve 2027-05
  const pays = ok(await get(`/leases/${lease}/payments`, T.elif)).filter((p: any) => p.kind === 'rent');
  assert.equal(pays[0].period, '2027-03');
  assert.equal((await db.query('SELECT end_date FROM leases WHERE id=$1', [lease])).rows[0].end_date, '2027-03-31');
  assert.equal(await stateOf(lease), 'ending');
  const ev = ok(await get(`/leases/${lease}/events`, T.elif)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Fesih onaylandı (2027-03-31), 2 dönemin ödemesi kapatıldı'));
});

test('Kapanış: ödenmemiş dönem, bekleyen aktarım ve depozito iadesi eksikse kapanmaz; tamamlanınca dosya kapanır ve mülk yeniden kiralanabilir (D8, D1)', async () => {
  const lease = await leaseOf(T.burak), file = await fileOf(lease); // Caferağa
  errCode(await post(`/agent/files/${file}/close`, {}, T.deniz), 409, 'not_ended'); // bitiş 2027-02-28
  await db.query(`UPDATE leases SET end_date='2026-12-01' WHERE id=$1`, [lease]);
  errCode(await post(`/agent/files/${file}/close`, {}, T.deniz), 409, 'unpaid_payments');
  await db.query(`DELETE FROM payments WHERE lease_id=$1 AND status IN ('upcoming','due')`, [lease]);
  errCode(await post(`/agent/files/${file}/close`, {}, T.deniz), 409, 'payouts_pending'); // Aralık aktarımı yolda
  await db.query(`UPDATE payouts SET status='paid', sent_at='2026-12-02' WHERE lease_id=$1`, [lease]);
  errCode(await post(`/agent/files/${file}/close`, {}, T.deniz), 409, 'deposit_refund_missing');
  errCode(await post(`/agent/files/${file}/deposit-refund`, { note: 'ab' }, T.deniz), 400);
  errCode(await post(`/agent/files/${file}/deposit-refund`, { note: 'Havale ile iade edildi' }, T.burak), 403);
  ok(await post(`/agent/files/${file}/deposit-refund`, { note: 'Havale ile iade edildi' }, T.deniz));
  errCode(await post(`/agent/files/${file}/deposit-refund`, { note: 'Havale ile iade edildi' }, T.deniz), 409, 'already_refunded');
  ok(await post(`/agent/files/${file}/close`, {}, T.deniz));
  assert.equal(await stateOf(lease), 'closed');
  errCode(await post(`/agent/files/${file}/close`, {}, T.deniz), 409, 'file_closed');
  const ev = ok(await get(`/leases/${lease}/events`, T.burak)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Dosya kapandı')); assert.ok(ev.includes('Depozito iadesi kaydedildi: Havale ile iade edildi'));
  // kapanan dosyanın mülkü yeniden kiralanabilir
  ok(await post('/agent/files', {
    property: { address: 'Caferağa Mah. 12/3', district: 'Kadıköy', type: 'Konut' }, terms: { rent: 25000, deposit: 50000, startDate: '2027-03-01', endDate: '2028-02-29', payDay: 1 },
    landlord: { name: 'Mehmet Yılmaz', phone: '05320000047' }, tenant: { name: 'Yeni Kiracı Üç', phone: '05320007999' },
  }, T.deniz), 201);
  // kapanmış dosyada şart değiştirilemez, yeni ödeme açılamaz
  errCode(await put(`/agent/files/${file}/terms`, { rent: 1 }, T.deniz), 409);
});
