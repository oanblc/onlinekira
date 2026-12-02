import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, patch, put, del, login, ok, errCode, call, tokens, leaseOf, DEMO_USERS, db } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
let modaLease: string, cafeLease: string;
before(async () => { await resetDb(); T = await tokens(); modaLease = await leaseOf(T.elif); cafeLease = await leaseOf(T.burak); });

const forbiddenish = (s: number) => assert.ok(s === 403 || s === 404, `beklenen 403/404, gelen ${s}`);

test('Kiracı başkasının kira dosyasını okuyamaz (IDOR)', async () => {
  for (const suffix of ['', '/payments', '/contract', '/deposit', '/inventory', '/handover', '/handover/compare', '/tickets', '/messages', '/rent-increase', '/timeline', '/file-summary']) {
    const r = await get(`/leases/${modaLease}${suffix}`, T.burak);
    forbiddenish(r.status);
  }
  // kendi dosyası çalışır
  ok(await get(`/leases/${cafeLease}`, T.burak));
});

test('Ödeme, dekont ve ödeme başlatma başka kullanıcıya kapalı', async () => {
  const pays = ok(await get(`/leases/${modaLease}/payments`, T.elif));
  const dec = pays.find((p: any) => p.period === '2026-12');
  forbiddenish((await get(`/payments/${dec.id}`, T.burak)).status);
  const nov = pays.find((p: any) => p.period === '2026-11');
  forbiddenish((await get(`/payments/${nov.id}/receipt`, T.burak)).status);
  const bcard = ok(await get('/cards', T.burak))[0];
  forbiddenish((await post(`/payments/${dec.id}/pay`, { cardId: bcard.id }, T.burak)).status);
  // başkasının kartıyla ödeme
  const ecard = ok(await get('/cards', T.elif))[0];
  const cafePay = ok(await get(`/leases/${cafeLease}/payments`, T.burak)).find((p: any) => p.period === '2027-01');
  const r = await post(`/payments/${cafePay.id}/pay`, { cardId: ecard.id }, T.burak);
  forbiddenish(r.status);
  // ev sahibi ödeme başlatamaz
  assert.equal((await post(`/payments/${dec.id}/pay`, { cardId: ecard.id }, T.mehmet)).status, 403);
});

test('Rol kısıtları: kiracı ev sahibi/danışman uçlarına giremez', async () => {
  errCode(await get('/landlord/home', T.burak), 403, 'forbidden');
  errCode(await get('/properties', T.burak), 403);
  errCode(await get('/agent/home', T.burak), 403);
  errCode(await get('/agent/files', T.burak), 403);
  errCode(await get('/tenant/home', T.mehmet), 403);
  errCode(await get('/landlord/home', T.deniz), 403);
});

test('Ev sahibi başka ev sahibinin mülkünü göremez/değiştiremez', async () => {
  const other = await login('05320008100', { name: 'Başka Ev Sahibi', role: 'landlord' });
  const mehmetProps = ok(await get('/properties', T.mehmet));
  const p = mehmetProps[0];
  forbiddenish((await get(`/properties/${p.id}`, other.token)).status);
  forbiddenish((await patch(`/properties/${p.id}`, { rent: 1 }, other.token)).status);
  forbiddenish((await post(`/properties/${p.id}/invite`, { name: 'Ali Veli', phone: '05320008101' }, other.token)).status);
  forbiddenish((await get(`/landlord/inventory/${p.id}`, other.token)).status);
  forbiddenish((await post(`/properties/${p.id}/contract`, { fileName: 'x.pdf', pages: 3 }, other.token)).status);
  const inv = ok(await get(`/landlord/inventory/${p.id}`, T.mehmet))[0];
  forbiddenish((await patch(`/inventory/${inv.id}`, { status: 'Bozuk' }, other.token)).status);
  assert.deepEqual(ok(await get('/properties', other.token)), []);
  // kiracı demirbaşı değiştiremez (yalnız ev sahibi)
  const elifInv = ok(await get(`/leases/${modaLease}/inventory`, T.elif))[0];
  assert.equal((await patch(`/inventory/${elifInv.id}`, { status: 'Bozuk' }, T.elif)).status, 403);
  forbiddenish((await get(`/inventory/${elifInv.id}`, T.burak)).status);
  // ev sahibi IBAN/aktarım verisi izole
  assert.deepEqual(ok(await get('/landlord/payouts', other.token)), []);
});

test('Danışman yalnız kendi dosyalarına erişir; başka danışman 403', async () => {
  const files = ok(await get('/agent/files', T.deniz));
  assert.equal(files.length, 5);
  const f = files[0];
  const other = await login('05320000777', {});
  ok(await post('/agent/apply', { office: 'Başka Ofis', license: '34-0777', city: 'İstanbul' }, other.token), 201);
  errCode(await get('/agent/files', other.token), 403, 'agent_not_approved');
  ok(await post('/agent/application/demo-approve', {}, other.token));
  assert.deepEqual(ok(await get('/agent/files', other.token)), []);
  forbiddenish((await get(`/agent/files/${f.id}`, other.token)).status);
  forbiddenish((await post(`/agent/files/${f.id}/complete`, {}, other.token)).status);
  forbiddenish((await put(`/agent/files/${f.id}/handover/meters`, [{ kind: 'Elektrik', value: '1' }], other.token)).status);
  // danışman kiracının ödeme bağlantısı dışında ödeme başlatamaz
  const pays = ok(await get(`/leases/${modaLease}/payments`, T.deniz));
  const card = ok(await get('/cards', T.elif))[0];
  assert.equal((await post(`/payments/${pays[2].id}/pay`, { cardId: card.id }, T.deniz)).status, 403);
});

test('Taraf onayları: başkasının onayını göremez, onaylayamaz, reddedemez', async () => {
  const mine = ok(await get('/approvals/mine', T.burak));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].step, 'terms');
  const id = mine[0].id;
  forbiddenish((await get(`/approvals/${id}`, T.elif)).status);
  forbiddenish((await post(`/approvals/${id}/approve`, { code: '123456' }, T.elif)).status);
  forbiddenish((await post(`/approvals/${id}/reject`, { reason: 'deneme' }, T.mehmet)).status);
  ok(await get(`/approvals/${id}`, T.burak)); // sahibi
  ok(await get(`/approvals/${id}`, T.deniz)); // dosyanın danışmanı
  assert.equal(ok(await get('/approvals/mine', T.elif)).length, 0);
});

test('Fotoğraf dosyaları yalnız yetkililere sunulur', async () => {
  const f = ok(await get('/agent/files', T.deniz)).find((x: any) => x.fileNo === 'DSY-2026-0142');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const ph = ok(await post(`/agent/files/${f.id}/handover/rooms/banyo/photos`, { imageBase64: `data:image/png;base64,${png}`, lat: 40.98, lng: 29.03 }, T.deniz), 201);
  assert.match(ph.image, /^\/files\/[0-9a-f-]{36}$/);
  assert.equal(ph.location.lat, 40.98);
  assert.ok(ph.takenAt);
  const res = await call('GET', ph.image, undefined, T.deniz);
  assert.equal(res.status, 200);
  assert.equal((await get(ph.image, T.elif)).status, 200); // dosyanın kiracısı
  assert.equal((await get(ph.image, T.mehmet)).status, 200);
  forbiddenish((await get(ph.image, T.burak)).status);
  errCode(await get(ph.image), 401);
  // demoImage olduğu gibi döner; yol/uzantı denetimi
  const d = ok(await post(`/agent/files/${f.id}/handover/rooms/banyo/photos`, { demoImage: 'B_banyo.jpg' }, T.deniz), 201);
  assert.equal(d.image, 'B_banyo.jpg');
  errCode(await post(`/agent/files/${f.id}/handover/rooms/banyo/photos`, { demoImage: '../etc/passwd' }, T.deniz), 400, 'invalid_image');
  errCode(await post(`/agent/files/${f.id}/handover/rooms/banyo/photos`, {}, T.deniz), 400);
});

test('Yönetim uçları anahtar ister; geçersiz kimlik 400; bilinmeyen uç 404', async () => {
  errCode(await get('/admin/overview'), 403);
  errCode(await call('GET', '/admin/overview', undefined, null, { 'x-admin-key': 'yanlis' }), 403);
  const ov = ok(await call('GET', '/admin/overview', undefined, null, { 'x-admin-key': 'demo-admin' }));
  assert.ok(ov.users >= 10 && ov.files === 5);
  errCode(await get('/leases/abc', T.elif), 400, 'invalid_id');
  assert.equal((await get('/yok', T.elif)).status, 404);
  assert.equal((await get(`/leases/00000000-0000-0000-0000-000000000000`, T.elif)).status, 404);
});

test('Ticket durumunu yalnız ev sahibi/danışman değiştirir; kiracı kendi talebine yanıt yazar', async () => {
  const tk = ok(await get(`/leases/${modaLease}/tickets`, T.elif));
  const t = tk.find((x: any) => x.title === 'Mutfak musluğu damlatıyor');
  assert.equal(t.statusLabel, 'Yanıt bekliyor');
  assert.equal((await patch(`/tickets/${t.id}`, { status: 'closed' }, T.elif)).status, 403);
  forbiddenish((await patch(`/tickets/${t.id}`, { status: 'closed' }, T.burak)).status);
  forbiddenish((await post(`/tickets/${t.id}/events`, { body: 'selam' }, T.burak)).status);
  ok(await post(`/tickets/${t.id}/events`, { body: 'Hâlâ damlatıyor.' }, T.elif), 201);
});

test('Taraf onayı: ayrıntı `detail.rows` altında gelir; yanlış kod 401 code_invalid (oturum düşmez); boş gerekçe 400; çift yanıt 409', async () => {
  const mine = ok(await get('/approvals/mine', T.burak));
  const id = mine[0].id;
  const d = ok(await get(`/approvals/${id}`, T.burak));
  assert.ok(Array.isArray(d.detail?.rows) && d.detail.rows.length >= 5, 'şart satırları detail.rows içinde olmalı (uygulama bunu düz alana açar)');
  // yanlış kod: "unauthorized" DEĞİL; uygulama bu kodla oturumu kapatmaz
  const bad = await post(`/approvals/${id}/approve`, { code: '000000' }, T.burak);
  errCode(bad, 401, 'code_invalid');
  assert.equal(ok(await get('/me', T.burak)).phone, DEMO_USERS.burak);
  assert.equal((await post(`/approvals/${id}/reject`, { reason: ' ' }, T.burak)).status, 400);
  ok(await post(`/approvals/${id}/reject`, { reason: 'Ödeme günü 10 olmalı' }, T.burak));
  errCode(await post(`/approvals/${id}/approve`, { code: '123456' }, T.burak), 409, 'already_decided');
});
