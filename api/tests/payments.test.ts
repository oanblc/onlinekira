import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, login, ok, errCode, tokens, leaseOf, db } from './helpers.ts';
import { addBusinessDays } from '../src/lib/dates.ts';

let T: Awaited<ReturnType<typeof tokens>>;
let lease: string, dec: any, card: any;
before(async () => {
  await resetDb(); T = await tokens(); lease = await leaseOf(T.elif);
  dec = ok(await get(`/leases/${lease}/payments`, T.elif)).find((p: any) => p.period === '2026-12');
  card = ok(await get('/cards', T.elif)).find((c: any) => c.isDefault);
});

test('İş günü hesabı hafta sonunu atlar', () => {
  assert.equal(addBusinessDays('2026-12-01', 3), '2026-12-04');
  assert.equal(addBusinessDays('2026-12-02', 3), '2026-12-07'); // Çar -> Pzt
  assert.equal(addBusinessDays('2026-11-27', 1), '2026-11-30'); // Cuma -> Pazartesi
  assert.equal(addBusinessDays('2026-11-28', 1), '2026-11-30'); // Cumartesi -> Pazartesi
});

test('Aralık ödemesi tasarım tutarlarıyla gelir (18.000 + 540 + 108 = 18.648)', () => {
  assert.equal(dec.rent, 18000); assert.equal(dec.fee, 540); assert.equal(dec.tax, 108); assert.equal(dec.total, 18648);
  assert.equal(dec.status, 'due'); assert.equal(dec.daysLeft, 5); assert.equal(dec.dueDate, '2026-12-07');
});

test('Reddedilen kart: 402 card_declined, ödeme failed, başka kartla yeniden denenebilir', async () => {
  const bad = ok(await post('/cards', { number: '4000 0000 0002 0000', exp: '12/30', holder: 'ELIF KAYA' }, T.elif), 201);
  errCode(await post(`/payments/${dec.id}/pay`, { cardId: bad.id }, T.elif), 402, 'card_declined');
  assert.equal(ok(await get(`/payments/${dec.id}`, T.elif)).status, 'failed');
});

test('Ödeme uçtan uca: pay -> yanlış 3DS -> doğru 3DS -> paid + dekont + payout + bildirimler', async () => {
  const before = ok(await get('/notifications', T.elif)).length;
  const s = ok(await post(`/payments/${dec.id}/pay`, { cardId: card.id }, T.elif));
  assert.equal(s.status, 'requires_3ds'); assert.equal(s.amount, 18648); assert.ok(s.sessionId); assert.ok(s.bank);
  assert.equal(ok(await get(`/payments/${dec.id}`, T.elif)).status, 'processing');
  // mükerrer çağrı (çift dokunma) 409
  errCode(await post(`/payments/${dec.id}/pay`, { cardId: card.id }, T.elif), 409, 'payment_in_progress');
  // yanlış kod
  errCode(await post(`/payments/${dec.id}/3ds`, { sessionId: s.sessionId, code: '000000' }, T.elif), 401, 'three_ds_failed');
  assert.equal(ok(await get(`/payments/${dec.id}`, T.elif)).status, 'processing');
  // başkası oturumu tamamlayamaz
  assert.equal((await post(`/payments/${dec.id}/3ds`, { sessionId: s.sessionId, code: '123456' }, T.burak)).status, 403);
  assert.equal((await post(`/payments/${dec.id}/3ds`, { sessionId: s.sessionId, code: '123456' })).status, 403);
  // doğru kod
  const paid = ok(await post(`/payments/${dec.id}/3ds`, { sessionId: s.sessionId, code: '123456' }, T.elif));
  assert.equal(paid.status, 'paid'); assert.equal(paid.cardLast4, '4821');
  assert.match(paid.receiptNo, /^ANH-4821-0389$/);
  assert.ok(paid.paidAt.startsWith('2026-12-02T'));
  // yeniden ödeme ve yeniden 3DS 409
  errCode(await post(`/payments/${dec.id}/pay`, { cardId: card.id }, T.elif), 409, 'already_paid');
  errCode(await post(`/payments/${dec.id}/3ds`, { sessionId: s.sessionId, code: '123456' }, T.elif), 409, 'already_paid');
  // dekont
  const rc = ok(await get(`/payments/${dec.id}/receipt`, T.elif));
  assert.equal(rc.amount, 18648); assert.equal(rc.landlordName, 'Mehmet Yılmaz'); assert.equal(rc.address, 'Moda Cad. 24/6'); assert.equal(rc.cardLast4, '4821');
  assert.equal(rc.payoutDueBy, '2026-12-07');
  assert.ok(ok(await get(`/payments/${dec.id}`, T.elif)).receipt);
  // payout: kira bedelinin tamamı (hizmet bedeli düşmez), 3 iş günü
  const po = (await db.query(`SELECT * FROM payouts WHERE payment_id=$1`, [dec.id])).rows;
  assert.equal(po.length, 1); assert.equal(po[0].amount, 1800000); assert.equal(po[0].status, 'scheduled'); assert.equal(po[0].due_by, '2026-12-07');
  // bildirimler
  const n = ok(await get('/notifications', T.elif));
  assert.equal(n.length, before + 1); assert.ok(n.some((x: any) => x.link === 'M26'));
  const ln = ok(await get('/notifications', T.mehmet));
  assert.ok(ln.some((x: any) => x.title.includes('Aralık kirası ödendi') && x.body.includes('Moda')));
  // ev sahibi tahsilat ve aktarım görünümü
  const home = ok(await get('/landlord/home', T.mehmet));
  assert.equal(home.paid, 40500); assert.equal(home.pending, 0);
  assert.ok(home.properties.every((p: any) => p.status === 'on_the_way'));
  const pays = ok(await get('/landlord/payouts', T.mehmet));
  assert.equal(pays[0].status, 'scheduled'); assert.equal(pays[0].label, 'Yolda');
  const col = ok(await get('/landlord/collections?month=2026-12', T.mehmet));
  assert.equal(col.items.length, 2); assert.equal(col.prev, '2026-11');
  // yönetim: planlı aktarımlar vadesi gelince gönderilir (bugün vade değil)
  const run = await (await import('./helpers.ts')).call('POST', '/admin/payouts/run', {}, null, { 'x-admin-key': 'demo-admin' });
  assert.equal(run.json.sent, 0);
});

test('3DS: 5 hatalı denemede oturum kilitlenir ve ödeme failed olur', async () => {
  const jan = ok(await get(`/leases/${lease}/payments`, T.elif)).find((p: any) => p.period === '2027-01');
  const s = ok(await post(`/payments/${jan.id}/pay`, { cardId: card.id }, T.elif));
  for (let i = 0; i < 4; i++) errCode(await post(`/payments/${jan.id}/3ds`, { sessionId: s.sessionId, code: '1' }, T.elif), 401, 'three_ds_failed');
  errCode(await post(`/payments/${jan.id}/3ds`, { sessionId: s.sessionId, code: '1' }, T.elif), 429, 'three_ds_locked');
  assert.equal(ok(await get(`/payments/${jan.id}`, T.elif)).status, 'failed');
  // yeniden başlatılabilir
  const s2 = ok(await post(`/payments/${jan.id}/pay`, { cardId: card.id }, T.elif));
  assert.equal(ok(await post(`/payments/${jan.id}/3ds`, { sessionId: s2.sessionId, code: '123456' }, T.elif)).status, 'paid');
});

test('Ödeme bağlantısı (M70): geçerli bağlantı uygulamasız ödenir; süresi dolan 410', async () => {
  // yeni bir ödeme için bağlantı üret (kiracı Burak, Caferağa Ocak)
  const cl = await leaseOf(T.burak);
  const jan = ok(await get(`/leases/${cl}/payments`, T.burak)).find((p: any) => p.period === '2027-01');
  const mk = ok(await post(`/payments/${jan.id}/link`, {}, T.mehmet), 201);
  assert.ok(mk.token.length >= 12);
  assert.equal((await post(`/payments/${jan.id}/link`, {}, T.elif)).status, 403);
  const info = ok(await get(`/payment-links/${mk.token}`));
  assert.equal(info.expired, false); assert.equal(info.landlordFirstName, 'Mehmet'); assert.equal(info.address, 'Caferağa Mah. 12/3');
  assert.equal(info.payment.total, 23310);
  const s = ok(await post(`/payment-links/${mk.token}/pay`, { card: { number: '4111111111111111', exp: '12/29', holder: 'BIRI' } }));
  assert.equal(s.status, 'requires_3ds');
  errCode(await post(`/payment-links/${mk.token}/pay`, { card: { number: '4111111111111111', exp: '12/29', holder: 'BIRI' } }), 409, 'payment_in_progress');
  errCode(await post(`/payments/${jan.id}/3ds`, { sessionId: s.sessionId, code: '999999' }), 401, 'three_ds_failed');
  const paid = ok(await post(`/payments/${jan.id}/3ds`, { sessionId: s.sessionId, code: '123456' }));
  assert.equal(paid.status, 'paid'); assert.equal(paid.cardLast4, '1111');
  assert.equal(ok(await get(`/payment-links/${mk.token}`)).paid, true);
  // seed'deki süresi dolmuş bağlantı
  const ex = ok(await get('/payment-links/demo-link-suresi-doldu'));
  assert.equal(ex.expired, true);
  errCode(await post('/payment-links/demo-link-suresi-doldu/pay', { card: { number: '4111111111111111', exp: '12/29', holder: 'BIRI' } }), 410, 'link_expired');
  assert.equal(ok(await get('/payment-links/demo-link-gecerli')).expired, false);
  assert.equal((await get('/payment-links/yok')).status, 404);
  // reddedilen kart bağlantıda da 402
  const dd = ok(await get(`/leases/${cl}/payments`, T.burak)).find((p: any) => p.period === '2027-02');
  const mk2 = ok(await post(`/payments/${dd.id}/link`, {}, T.burak), 201);
  errCode(await post(`/payment-links/${mk2.token}/pay`, { card: { number: '4000000000020000', exp: '12/29', holder: 'BIRI' } }), 402, 'card_declined');
});

test('Seed ödeme geçmişi: Ekim mükerrer çekim iade, Mart-Kasım ödendi', async () => {
  const all = ok(await get(`/leases/${lease}/payments`, T.elif));
  const refunded = all.filter((p: any) => p.status === 'refunded');
  assert.equal(refunded.length, 1); assert.equal(refunded[0].period, '2026-10'); assert.ok(refunded[0].refundNote.includes('iade'));
  const paid = all.filter((p: any) => p.status === 'paid' && p.kind === 'rent' && p.period <= '2026-11');
  assert.equal(paid.length, 9);
  assert.equal(all.find((p: any) => p.period === '2026-11' && p.kind === 'rent').receiptNo, 'ANH-4821-0388');
});

test('3D Secure\'dan vazgeçme: cancel ödemeyi yeniden ödenebilir yapar; başkası iptal edemez', async () => {
  await resetDb(); T = await tokens(); lease = await leaseOf(T.elif);
  const d = ok(await get(`/leases/${lease}/payments`, T.elif)).find((p: any) => p.period === '2026-12');
  const c = ok(await get('/cards', T.elif)).find((x: any) => x.isDefault);
  const s1 = ok(await post(`/payments/${d.id}/pay`, { cardId: c.id }, T.elif));
  errCode(await post(`/payments/${d.id}/cancel`, {}, T.mehmet), 403);
  assert.equal(ok(await get(`/payments/${d.id}`, T.elif)).status, 'processing');
  assert.equal(ok(await post(`/payments/${d.id}/cancel`, {}, T.elif)).status, 'due');
  errCode(await post(`/payments/${d.id}/3ds`, { sessionId: s1.sessionId, code: '123456' }, T.elif), 409, 'session_expired');
  const s2 = ok(await post(`/payments/${d.id}/pay`, { cardId: c.id }, T.elif));
  assert.equal(ok(await post(`/payments/${d.id}/3ds`, { sessionId: s2.sessionId, code: '123456' }, T.elif)).status, 'paid');
});
