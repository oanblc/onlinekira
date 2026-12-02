import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, patch, del, put, login, ok, errCode, call, DEMO_USERS, db } from './helpers.ts';

before(resetDb);

test('OTP: geçersiz telefon 400, kod isteği devCode döner', async () => {
  errCode(await post('/auth/otp/request', { phone: '0532' }), 400, 'invalid_phone');
  const r = ok(await post('/auth/otp/request', { phone: '0532 000 99 99' }));
  assert.equal(r.devCode, '123456');
});

test('OTP: yanlış kod 401, doğru kod token + isNew', async () => {
  await post('/auth/otp/request', { phone: '05320009999' });
  errCode(await post('/auth/otp/verify', { phone: '05320009999', code: '000000' }), 401, 'otp_invalid');
  const v = ok(await post('/auth/otp/verify', { phone: '05320009999', code: '123456', name: 'Yeni Kişi', role: 'landlord' }));
  assert.equal(v.isNew, true);
  assert.deepEqual(v.user.roles, ['landlord']);
  assert.equal(v.user.name, 'Yeni Kişi');
  assert.ok(v.token.includes('.'));
  const again = await login('05320009999');
  assert.equal(again.isNew, false);
});

test('OTP: 5 yanlış denemede kilit (429), sonra doğru kod da reddedilir', async () => {
  const phone = '05320007777';
  await post('/auth/otp/request', { phone });
  for (let i = 0; i < 4; i++) errCode(await post('/auth/otp/verify', { phone, code: '111111' }), 401, 'otp_invalid');
  errCode(await post('/auth/otp/verify', { phone, code: '111111' }), 429, 'otp_locked');
  errCode(await post('/auth/otp/verify', { phone, code: '123456' }), 429, 'otp_locked');
  errCode(await post('/auth/otp/request', { phone }), 429, 'otp_locked');
});

test('Oturum: token yok / bozuk 401, logout sonrası token iptal', async () => {
  errCode(await get('/me'), 401, 'unauthorized');
  errCode(await get('/me', 'abc.def'), 401);
  const { token, user } = await login(DEMO_USERS.elif);
  const me = ok(await get('/me', token));
  assert.equal(me.name, 'Elif Kaya');
  assert.equal(me.phoneMasked, '0 (5••) ••• •• 21');
  assert.equal(me.id, user.id);
  ok(await post('/auth/logout', {}, token));
  errCode(await get('/me', token), 401);
});

test('Profil: güncelleme, rol ekleme, kimlik doğrulama, bildirim tercihleri', async () => {
  const { token } = await login('05320008001', { name: 'Test Kişi' });
  const u = ok(await patch('/me', { email: 'a@b.co', appLock: true }, token));
  assert.equal(u.email, 'a@b.co'); assert.equal(u.appLock, true);
  errCode(await patch('/me', { email: 'gecersiz' }, token), 400);
  const r = ok(await post('/me/roles', { role: 'landlord' }, token));
  assert.deepEqual(r.roles.sort(), ['landlord', 'tenant']);
  errCode(await post('/me/roles', { role: 'agent' }, token), 400);
  assert.deepEqual(ok(await post('/me/identity', { method: 'nfc', tcMasked: '•••••••••12', birthYear: 1990 }, token)), { verified: true });
  assert.equal(ok(await get('/me', token)).verified, true);
  const prefs = { rentReminders: false, payments: true, tickets: true, messages: false, marketing: true };
  assert.deepEqual(ok(await put('/me/notification-prefs', prefs, token)), prefs);
  assert.deepEqual(ok(await get('/me/notification-prefs', token)), prefs);
  assert.ok(ok(await get('/me/export', token)).user);
});

test('Kartlar: ekle, varsayılan, sil; geçmiş tarih ve geçersiz numara reddedilir', async () => {
  const { token } = await login('05320008002', { name: 'Kart Sahibi' });
  const c1 = ok(await post('/cards', { number: '4111 1111 1111 1111', exp: '12/29', holder: 'KART SAHIBI' }, token), 201);
  assert.equal(c1.last4, '1111'); assert.equal(c1.isDefault, true); assert.equal(c1.brand, 'Visa');
  const c2 = ok(await post('/cards', { number: '5555555555554444', exp: '01/30', holder: 'KART SAHIBI' }, token), 201);
  assert.equal(c2.isDefault, false);
  errCode(await post('/cards', { number: '123', exp: '12/29', holder: 'AB' }, token), 400, 'invalid_card');
  errCode(await post('/cards', { number: '4111111111111111', exp: '01/20', holder: 'AB CD' }, token), 400, 'card_expired');
  ok(await patch(`/cards/${c2.id}`, { isDefault: true }, token));
  const list = ok(await get('/cards', token));
  assert.equal(list.find((c: any) => c.id === c2.id).isDefault, true);
  assert.equal(list.find((c: any) => c.id === c1.id).isDefault, false);
  ok(await del(`/cards/${c2.id}`, token));
  const after = ok(await get('/cards', token));
  assert.equal(after.length, 1); assert.equal(after[0].isDefault, true);
  errCode(await del(`/cards/${c2.id}`, token), 404);
});

test('Hesap silme: açık dosya varsa talep kaydedilir (202), hesap sürer; boş hesap anonimleştirilir', async () => {
  const el = await login(DEMO_USERS.elif);
  const req = await del('/me', el.token);
  assert.equal(req.status, 202); assert.equal(req.json.scheduled, true);
  ok(await get('/me', el.token));
  assert.ok((await db.query('SELECT deletion_requested_at FROM users WHERE phone=$1', [DEMO_USERS.elif])).rows[0].deletion_requested_at);
  const { token, user } = await login('05320008003', { name: 'Silinecek' });
  ok(await del('/me', token));
  errCode(await get('/me', token), 401);
  const row = (await db.query('SELECT name, phone, deleted_at FROM users WHERE id=$1', [user.id])).rows[0];
  assert.equal(row.name, 'Silinmiş kullanıcı'); assert.ok(row.deleted_at);
  const re = await login('05320008003');
  assert.equal(re.isNew, true);
});

test('Bildirimler ve destek', async () => {
  const { token } = await login(DEMO_USERS.elif);
  const n = ok(await get('/notifications', token));
  assert.ok(n.length >= 8);
  const unread = n.filter((x: any) => !x.read);
  assert.ok(unread.length >= 2);
  const one = ok(await post(`/notifications/${unread[0].id}/read`, {}, token));
  assert.equal(one.read, true);
  ok(await post('/notifications/read-all', {}, token));
  assert.equal(ok(await get('/notifications', token)).filter((x: any) => !x.read).length, 0);
  const s = ok(await post('/support', { subject: 'Dekont', message: 'Dekontumu bulamıyorum' }, token), 201);
  assert.match(s.ticketNo, /^DST-\d+$/);
  const faq = ok(await get('/support/faq'));
  assert.ok(faq.length >= 5 && faq[0].q && faq[0].a && faq[0].category);
  ok(await post('/devices', { platform: 'ios', pushToken: 'x' }, token), 201);
});

test('Kartlar: Luhn geçersiz numara ve aynı kartın tekrar eklenmesi reddedilir', async () => {
  const { token } = await login('05320008003', { name: 'Kart Sahibi' });
  errCode(await post('/cards', { number: '1234567890123456', exp: '12/30', holder: 'KART SAHIBI' }, token), 400, 'invalid_card');
  errCode(await post('/cards', { number: '4111111111111111', exp: '13/30', holder: 'KART SAHIBI' }, token), 400, 'invalid_exp');
  ok(await post('/cards', { number: '4111 1111 1111 1111', exp: '12/30', holder: 'KART SAHIBI' }, token), 201);
  errCode(await post('/cards', { number: '4111111111111111', exp: '12/30', holder: 'KART SAHIBI' }, token), 409, 'duplicate_card');
  ok(await post('/cards', { number: '4111111111111111', exp: '11/30', holder: 'KART SAHIBI' }, token), 201);
  // ödeme bağlantısında da aynı kart doğrulaması
  errCode(await post('/payment-links/demo-link-gecerli/pay', { card: { number: '1234567890123456', exp: '12/30', holder: 'BIRI' } }), 400, 'invalid_card');
  errCode(await post('/payment-links/demo-link-gecerli/pay', { card: { number: '4111111111111111', exp: '01/20', holder: 'BIRI' } }), 400, 'card_expired');
});
