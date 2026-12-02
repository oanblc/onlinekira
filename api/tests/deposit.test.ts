import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, call, login, ok, errCode, tokens, db } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
before(async () => { await resetDb(); T = await tokens(); });

test('Depozito sistemden ödenir: hizmet bedeli uygulanır, tutar ev sahibine iletilir, kira dönemleri etkilenmez, danışman payı yazılır (D10)', async () => {
  ok(await post('/agent/files', {
    property: { address: 'Depozito Sok. 3/3', district: 'Üsküdar', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
    landlord: { name: 'Ev Sahibi Dep', phone: '05320007901' }, tenant: { name: 'Kiracı Dep', phone: '05320007902' },
  }, T.deniz), 201);
  const lease = (await db.query(`SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title='Depozito Sok. 3/3'`)).rows[0].id;
  const tenant = await login('05320007902'), landlord = await login('05320007901');
  errCode(await post(`/leases/${lease}/deposit/payment`, {}, landlord.token), 403); // yalnız kiracı öder
  errCode(await post(`/leases/${lease}/deposit/payment`, {}, T.burak), 403);
  const p = ok(await post(`/leases/${lease}/deposit/payment`, {}, tenant.token), 201);
  assert.equal(p.kind, 'deposit'); assert.equal(p.periodLabel, 'Depozito'); assert.equal(p.rent, 40000); assert.equal(p.fee, 1200); assert.equal(p.tax, 240); assert.equal(p.total, 41440);
  assert.equal(ok(await post(`/leases/${lease}/deposit/payment`, {}, tenant.token)).id, p.id); // yinelenen çağrı aynı ödemeyi döner
  const card = ok(await post('/cards', { number: '4111111111111111', exp: '12/30', holder: 'KIRACI DEP' }, tenant.token), 201);
  const s = ok(await post(`/payments/${p.id}/pay`, { cardId: card.id }, tenant.token));
  const paid = ok(await post(`/payments/${p.id}/3ds`, { sessionId: s.sessionId, code: '123456' }, tenant.token));
  assert.equal(paid.status, 'paid'); assert.match(paid.receiptNo, /^ANH-1111-/);
  const l = (await db.query('SELECT deposit_status, deposit_method, deposit_reference FROM leases WHERE id=$1', [lease])).rows[0];
  assert.equal(l.deposit_status, 'received'); assert.equal(l.deposit_method, 'Sistem üzerinden kart'); assert.equal(l.deposit_reference, paid.receiptNo);
  errCode(await post(`/leases/${lease}/deposit/payment`, {}, tenant.token), 409, 'already_paid');
  // ev sahibine kira gibi iletilir: tutar depozito, hizmet bedeli düşmez
  const po = (await db.query(`SELECT amount, kind, status FROM payouts WHERE payment_id=$1`, [p.id])).rows[0];
  assert.deepEqual(po, { amount: 4000000, kind: 'deposit', status: 'scheduled' });
  const lp = ok(await get('/landlord/payouts', landlord.token)).find((x: any) => x.amount === 40000);
  assert.ok(lp.desc.startsWith('Depozito')); 
  assert.ok((await get('/notifications', landlord.token)).json.some((n: any) => n.title === 'Depozito ödendi'));
  // dekont ve geçmiş
  const rc = ok(await get(`/payments/${p.id}/receipt`, tenant.token));
  assert.equal(rc.kind, 'deposit'); assert.equal(rc.periodLabel, 'Depozito'); assert.equal(rc.amount, 41440);
  const hist = ok(await get(`/leases/${lease}/payments`, tenant.token));
  assert.equal(hist.filter((x: any) => x.kind === 'deposit').length, 1);
  // danışman payı hizmet bedelinden (1.200 ₺ * 0,5 = 600 ₺)
  assert.equal(ok(await get('/agent/earnings', T.deniz)).items.find((e: any) => e.kind === 'deposit').amount, 600);
  // kira dönemleri depozito yüzünden eksik oluşmaz: dosya etkinleşince 12 dönem açılır
  const { activateLease } = await import('../src/services/files.ts');
  await activateLease(db, lease);
  assert.equal((await db.query(`SELECT count(*)::int n FROM payments WHERE lease_id=$1 AND kind='rent'`, [lease])).rows[0].n, 12);
});

test('Depozitosu olmayan veya kaydedilmiş kirada depozito ödemesi açılmaz', async () => {
  const mod = (await db.query(`SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title='Moda Cad. 24/6'`)).rows[0].id;
  errCode(await post(`/leases/${mod}/deposit/payment`, {}, T.elif), 409, 'already_paid'); // seed'de depozito alınmış
  await db.query(`UPDATE leases SET deposit_amount=0, deposit_status='pending' WHERE id=$1`, [mod]);
  errCode(await post(`/leases/${mod}/deposit/payment`, {}, T.elif), 409, 'no_deposit');
});
