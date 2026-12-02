import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, put, login, ok, errCode, tokens, DEMO_USERS, call } from './helpers.ts';
import { validateIban, makeTrIban, maskIban } from '../src/lib/iban.ts';

let T: Awaited<ReturnType<typeof tokens>>;
before(async () => { await resetDb(); T = await tokens(); });

test('IBAN mod-97 doğrulaması', () => {
  const good = makeTrIban('0006200000012345678901');
  assert.ok(validateIban(good));
  assert.ok(validateIban(good.replace(/(.{4})/g, '$1 ')));
  assert.ok(!validateIban(good.slice(0, -1) + (good.endsWith('0') ? '1' : '0')));
  assert.ok(!validateIban('TR00 0000 0000 0000 0000 0000 00'));
  assert.ok(!validateIban('DE89370400440532013000'));
  assert.ok(!validateIban('TR12'));
  assert.equal(maskIban(makeTrIban('0006200000000000482166')), 'TR•• •••• •••• •••• •••• 4821 66');
});

test('Ev sahibi IBAN: seed hesabı doğrulanmış, geçersiz IBAN 422, başka isim 422, değişiklik beklemeye alınır', async () => {
  const a = ok(await get('/landlord/account', T.mehmet));
  assert.equal(a.ibanMasked, 'TR•• •••• •••• •••• •••• 4821 66'); assert.equal(a.verified, true); assert.equal(a.pending, null);
  errCode(await put('/landlord/account', { holder: 'Mehmet Yılmaz', iban: 'TR000000000000000000000000' }, T.mehmet), 422, 'invalid_iban');
  const newIban = makeTrIban('0001000000000000903420');
  errCode(await put('/landlord/account', { holder: 'Başka Kişi', iban: newIban }, T.mehmet), 422, 'iban_holder_mismatch');
  const r = ok(await put('/landlord/account', { holder: 'mehmet yılmaz', iban: newIban }, T.mehmet));
  assert.equal(r.pending.ibanMasked, 'TR•• •••• •••• •••• •••• 9034 20'); assert.equal(r.pending.verifyBy, '2026-12-04');
  assert.equal(r.ibanMasked, 'TR•• •••• •••• •••• •••• 4821 66');
  const v = ok(await post('/landlord/account/demo-verify', {}, T.mehmet));
  assert.equal(v.ibanMasked, 'TR•• •••• •••• •••• •••• 9034 20'); assert.equal(v.pending, null);
  const nl = await login('05320008200', { name: 'Ali Veli', role: 'landlord' });
  assert.equal(ok(await get('/landlord/account', nl.token)), null);
  const f = ok(await put('/landlord/account', { holder: 'Ali Veli', iban: makeTrIban('0006200000000000111122') }, nl.token));
  assert.equal(f.verified, true);
  errCode(await put('/landlord/account', { holder: 'Ali Veli' }, nl.token), 400);
  assert.equal((await put('/landlord/account', { holder: 'x y', iban: newIban }, T.burak)).status, 403);
});

test('Mülk ekle -> kiracı davet -> davet karşılama -> kabul -> kira dosyası -> sözleşme -> aktif', async () => {
  const ll = await login('05320008300', { name: 'Zeki Ev Sahibi', role: 'landlord' });
  const p = ok(await post('/properties', { address: 'Acıbadem Cad. 5/2', district: 'Üsküdar', type: 'Konut', rent: 12000, deposit: 24000, payDay: 10, rooms: '2+1' }, ll.token), 201);
  assert.equal(p.rent, 12000);
  errCode(await post('/properties', { address: 'Acıbadem Cad. 5/2', district: 'Üsküdar', rent: 12000.555, payDay: 10 }, ll.token), 400);
  errCode(await post('/properties', { address: 'Acıbadem Cad. 5/2', district: 'Üsküdar', rent: -5, payDay: 10 }, ll.token), 400);
  const inv = ok(await post(`/properties/${p.id}/invite`, { name: 'Selma Davetli', phone: '0532 000 83 01' }, ll.token), 201);
  assert.match(inv.inviteCode, /^DAVET-/);
  const info = ok(await get(`/invites/${inv.inviteCode}`));
  assert.equal(info.valid, true); assert.equal(info.landlordFirstName, 'Zeki'); assert.equal(info.address, 'Acıbadem Cad. 5/2'); assert.equal(info.rent, 12000);
  assert.equal((await post(`/invites/${inv.inviteCode}/accept`, {}, ll.token)).status, 403);
  const wrong = await login('05320008302', { name: 'Yanlış Kişi' });
  const mm = errCode(await post(`/invites/${inv.inviteCode}/accept`, {}, wrong.token), 403, 'invite_mismatch');
  assert.ok(mm.error.question);
  errCode(await post(`/invites/${inv.inviteCode}/accept`, { district: 'Beşiktaş' }, wrong.token), 403, 'invite_mismatch');
  const ten = await login('05320008301', { name: 'Selma Davetli' });
  const acc = ok(await post(`/invites/${inv.inviteCode}/accept`, {}, ten.token));
  assert.ok(acc.leaseId);
  errCode(await post(`/invites/${inv.inviteCode}/accept`, {}, ten.token), 410, 'invite_invalid');
  assert.equal(ok(await get(`/invites/${inv.inviteCode}`)).valid, false);
  const leases = ok(await get('/leases', ten.token));
  assert.equal(leases.length, 1); assert.equal(leases[0].address, 'Acıbadem Cad. 5/2'); assert.equal(leases[0].status, 'draft');
  assert.equal(ok(await get('/tenant/home', ten.token)).lease.landlordName, 'Zeki Ev Sahibi');
  const props = ok(await get('/properties', ll.token));
  assert.equal(props[0].tenantName, 'Selma Davetli');
  errCode(await post(`/properties/${p.id}/invite`, { name: 'Başka Kişi', phone: '05320008399' }, ll.token), 409, 'property_occupied');
  assert.ok(ok(await get('/notifications', ll.token)).some((n: any) => n.title === 'Davet kabul edildi'));
  assert.equal(ok(await post(`/properties/${p.id}/contract`, { fileName: 'sozlesme.pdf', pages: 6 }, ll.token), 201).contractStatus, 'uploaded');
  assert.equal(ok(await get(`/properties/${p.id}/contract-status`, ll.token)).status, 'uploaded');
  ok(await call('POST', `/admin/leases/${acc.leaseId}/verify-contract`, {}, null, { 'x-admin-key': 'demo-admin' }));
  assert.equal(ok(await get(`/leases/${acc.leaseId}`, ten.token)).status, 'active');
  assert.ok(ok(await get(`/leases/${acc.leaseId}/payments`, ten.token)).length >= 12);
});

test('Davet: süresi dolmuş, bana ait değil (reddet), olmayan kod', async () => {
  const ex = ok(await get('/invites/DAVET-SURESI-DOLDU'));
  assert.equal(ex.valid, false); assert.equal(ex.reason, 'expired'); assert.equal(ex.address, 'Caferağa Mah. 12/3'); assert.equal(ex.sentAt, '2026-11-18'); assert.equal(ex.validDays, 7);
  const u = await login('05320008400', { name: 'Biri' });
  errCode(await post('/invites/DAVET-SURESI-DOLDU/accept', {}, u.token), 410, 'invite_invalid');
  assert.equal(ok(await get('/invites/DAVET-BANA-AIT-DEGIL')).inviterName, 'Kerem Sönmez');
  ok(await post('/invites/DAVET-BANA-AIT-DEGIL/reject', {}));
  assert.equal(ok(await get('/invites/DAVET-BANA-AIT-DEGIL')).reason, 'cancelled');
  errCode(await post('/invites/DAVET-BANA-AIT-DEGIL/reject', {}), 409);
  assert.equal((await get('/invites/YOK-YOK')).status, 404);
  assert.equal((await post('/invites/DAVET-BOSTANCI/accept', {})).status, 401);
});

test('Boş durumlar: yeni kiracı / ev sahibi / danışman uçları boş ama hatasız', async () => {
  const t = await login('05320008500', { name: 'Yeni Kiracı', role: 'tenant' });
  const h = ok(await get('/tenant/home', t.token));
  assert.equal(h.lease, null); assert.equal(h.nextPayment, null); assert.deepEqual(h.recentPayments, []);
  assert.deepEqual(ok(await get('/leases', t.token)), []);
  assert.deepEqual(ok(await get('/cards', t.token)), []);
  assert.deepEqual(ok(await get('/conversations', t.token)), []);
  assert.deepEqual(ok(await get('/approvals/mine', t.token)), []);
  const l = await login('05320008501', { name: 'Yeni Ev Sahibi', role: 'landlord' });
  const lh = ok(await get('/landlord/home', l.token));
  assert.equal(lh.expected, 0); assert.deepEqual(lh.properties, []); assert.equal(lh.lastThreeMonthsPayout, 0);
  assert.deepEqual(ok(await get('/properties', l.token)), []);
  assert.deepEqual(ok(await get('/landlord/payouts', l.token)), []);
  assert.deepEqual(ok(await get('/landlord/collections', l.token)).items, []);
  const bosDan = await login(DEMO_USERS.bosDanisman);
  const ah = ok(await get('/agent/home', bosDan.token));
  assert.deepEqual(ah.files, []); assert.equal(ah.stats.open, 0);
  assert.equal(ok(await get('/tenant/home', (await login(DEMO_USERS.bosKiraci)).token)).lease, null);
});
