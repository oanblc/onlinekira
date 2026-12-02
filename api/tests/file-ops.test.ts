import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, call, login, ok, errCode, tokens, db, DEMO_USERS } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
let bosDan: string;
const ADMIN = { 'x-admin-key': 'demo-admin' };
const newFile = (address: string, tp: string, lp: string, tn = 'Kiracı Test', ln = 'Ev Sahibi Test') => ({
  property: { address, district: 'Üsküdar', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
  landlord: { name: ln, phone: lp }, tenant: { name: tn, phone: tp },
});
const ids = async (title: string) => (await db.query(`SELECT l.id AS lease, f.id AS file FROM leases l JOIN properties p ON p.id=l.property_id JOIN agent_files f ON f.lease_id=l.id WHERE p.title=$1`, [title])).rows[0] as { lease: string; file: string };
before(async () => { await resetDb(); T = await tokens(); bosDan = (await login(DEMO_USERS.bosDanisman)).token; });

test('Kimde bekliyor: kimlik ve onaylar tek listede, dosya durumuyla birlikte', async () => {
  const list = ok(await get('/agent/files', T.deniz));
  const goz = list.find((f: any) => f.address === 'Göztepe Mah. 31/2');
  assert.equal(goz.fileState, 'preparing');
  const texts = goz.waitingOn.map((w: any) => w.text);
  assert.ok(texts.includes('Kiracı Can Ertürk kimliğini okutmadı')); assert.ok(texts.includes('Ev sahibi Nilüfer Koç kimliğini okutmadı'));
  assert.ok(texts.includes('Kiracı Can Ertürk şartları onaylamadı'));
  const moda = list.find((f: any) => f.address === 'Moda Cad. 24/6');
  assert.deepEqual(moda.waitingOn.filter((w: any) => w.what === 'identity'), []); // seed'de doğrulanmış
});

test('Taraf değiştirme: eski numara erişimi yitirir, yeni numara bekler, davet ve onay yeni numaraya geçer (K6, K7)', async () => {
  ok(await post('/agent/files', newFile('Değişim Sok. 4/4', '05320007101', '05320007102'), T.deniz), 201);
  const { lease, file } = await ids('Değişim Sok. 4/4');
  const oldT = await login('05320007101');
  ok(await get(`/leases/${lease}/events`, oldT.token));
  errCode(await post(`/agent/files/${file}/party`, { party: 'tenant', name: 'Başka Kiracı', phone: '05320007102' }, T.deniz), 400, 'invalid_party'); // ev sahibiyle aynı
  errCode(await post(`/agent/files/${file}/party`, { party: 'tenant', name: 'Başka Kiracı', phone: DEMO_USERS.deniz }, T.deniz), 400, 'invalid_party'); // danışmanın kendisi
  errCode(await post(`/agent/files/${file}/party`, { party: 'tenant', name: 'Başka Kiracı', phone: '123' }, T.deniz), 400);
  errCode(await post(`/agent/files/${file}/party`, { party: 'tenant', name: 'Başka Kiracı', phone: '05320007103' }, bosDan), 403); // başkasının dosyası
  ok(await post(`/agent/files/${file}/party`, { party: 'tenant', name: 'Yeni Kiracı Kişi', phone: '05320007103' }, T.deniz));
  errCode(await get(`/leases/${lease}/events`, oldT.token), 403); // eski numara dosyadan çıktı
  const nu = await login('05320007103');
  ok(await get(`/leases/${lease}/events`, nu.token));
  const row = (await db.query(`SELECT m.name, m.identity_status FROM file_members m WHERE lease_id=$1 AND role='tenant' AND left_at IS NULL`, [lease])).rows[0];
  assert.deepEqual(row, { name: 'Yeni Kiracı Kişi', identity_status: 'pending' });
  const f = (await db.query('SELECT tenant_name, tenant_phone FROM agent_files WHERE id=$1', [file])).rows[0];
  assert.deepEqual(f, { tenant_name: 'Yeni Kiracı Kişi', tenant_phone: '05320007103' });
  assert.equal((await db.query(`SELECT count(*)::int n FROM approvals WHERE file_id=$1 AND party='tenant' AND phone='05320007103'`, [file])).rows[0].n >= 1, true);
  const inv = (await db.query(`SELECT status, phone FROM invites WHERE file_id=$1 AND role='tenant' ORDER BY created_at`, [file])).rows;
  assert.deepEqual(inv.map((i: any) => i.status), ['cancelled', 'pending']); assert.equal(inv[1].phone, '05320007103');
  const oldN = ok(await get('/notifications', oldT.token)).filter((n: any) => n.title === 'Dosyadan çıkarıldınız');
  assert.equal(oldN.length, 1);
  const ev = ok(await get(`/leases/${lease}/events`, T.deniz)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Kiracı bilgisi danışman tarafından değiştirildi (yeni numara)'));
  // yalnız ad düzeltmesi numarayı değiştirmez
  ok(await post(`/agent/files/${file}/party`, { party: 'tenant', name: 'Yeni Kiracı Kişi Düzeltildi', phone: '05320007103' }, T.deniz));
  assert.ok(ok(await get(`/leases/${lease}/events`, T.deniz)).events.map((e: any) => e.label).includes('Kiracı bilgisi danışman tarafından düzeltildi'));
});

test('Yanlış numara düzeltilince kimlik uyuşmazlığı giderilir; kimliği doğrulanmış kişi eklenirse adı uyuşunca kendiliğinden doğrulanır', async () => {
  ok(await post('/agent/files', newFile('Uyuşmaz Sok. 5/5', '05320007201', '05320007202', 'Ali Veli Kaya'), T.deniz), 201);
  const { lease, file } = await ids('Uyuşmaz Sok. 5/5');
  const wrong = await login('05320007201');
  ok(await post(`/leases/${lease}/disown`, {}, wrong.token)); // yanlış numara
  assert.equal((await db.query('SELECT file_state FROM leases WHERE id=$1', [lease])).rows[0].file_state, 'identity_mismatch');
  const list = ok(await get('/agent/files', T.deniz)).find((f: any) => f.id === file);
  assert.ok(list.waitingOn.some((w: any) => w.text.includes('bu ben değilim')));
  // doğru kişi: kimliğini daha önce doğrulamış (demo çip), adı dosyadakiyle uyuşuyor
  const right = await login('05320007203', { name: 'Ali Veli Kaya' });
  ok(await post('/me/identity/demo', { tcNo: '10000000146', givenNames: 'ALI VELI', surname: 'KAYA', birthDate: '1990-01-15' }, right.token));
  ok(await post(`/agent/files/${file}/party`, { party: 'tenant', name: 'Ali Veli Kaya', phone: '05320007203' }, T.deniz));
  const m = (await db.query(`SELECT identity_status FROM file_members WHERE lease_id=$1 AND role='tenant' AND left_at IS NULL`, [lease])).rows[0];
  assert.equal(m.identity_status, 'verified');
  assert.equal((await db.query('SELECT file_state FROM leases WHERE id=$1', [lease])).rows[0].file_state, 'preparing');
});

test('Ev sahibi değişimi: bekleyen aktarım varken engellenir; mülk sahibi güncellenir', async () => {
  const caf = await ids('Caferağa Mah. 12/3');
  errCode(await post(`/agent/files/${caf.file}/party`, { party: 'landlord', name: 'Yeni Ev Sahibi', phone: '05320007301' }, T.deniz), 409, 'payouts_pending');
  ok(await post('/agent/files', newFile('Sahip Sok. 6/6', '05320007302', '05320007303'), T.deniz), 201);
  const { lease, file } = await ids('Sahip Sok. 6/6');
  ok(await post(`/agent/files/${file}/party`, { party: 'landlord', name: 'Yeni Ev Sahibi', phone: '05320007304' }, T.deniz));
  const o = (await db.query(`SELECT u.phone FROM properties p JOIN leases l ON l.property_id=p.id JOIN users u ON u.id=p.owner_id WHERE l.id=$1`, [lease])).rows[0];
  assert.equal(o.phone, '05320007304');
});

test('Dosya devri: yeni danışman erişir, eski danışman çıkar; onaysız veya aynı danışman reddedilir; yönetim de devredebilir (D3)', async () => {
  ok(await post('/agent/files', newFile('Devir Sok. 7/7', '05320007401', '05320007402'), T.deniz), 201);
  const { lease, file } = await ids('Devir Sok. 7/7');
  errCode(await post(`/agent/files/${file}/transfer`, { toPhone: DEMO_USERS.elif }, T.deniz), 400, 'not_agent');
  errCode(await post(`/agent/files/${file}/transfer`, { toPhone: DEMO_USERS.deniz }, T.deniz), 400, 'same_agent');
  errCode(await post(`/agent/files/${file}/transfer`, { toPhone: DEMO_USERS.bosDanisman }, bosDan), 403);
  ok(await post(`/agent/files/${file}/transfer`, { toPhone: DEMO_USERS.bosDanisman }, T.deniz));
  ok(await get(`/leases/${lease}/events`, bosDan)); errCode(await get(`/leases/${lease}/events`, T.deniz), 403);
  assert.ok(ok(await get('/agent/files', bosDan)).some((f: any) => f.id === file));
  assert.ok(!ok(await get('/agent/files', T.deniz)).some((f: any) => f.id === file));
  const ev = ok(await get(`/leases/${lease}/events`, bosDan)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Dosya Boş Danışman devredildi'));
  const t = await login('05320007401');
  assert.ok(ok(await get('/notifications', t.token)).some((n: any) => n.title === 'Danışmanınız değişti'));
  // yönetim, dosyayı başka danışmana devreder
  const r = await call('POST', `/admin/files/${file}/transfer`, { toPhone: DEMO_USERS.deniz }, null, ADMIN);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  ok(await get(`/leases/${lease}/events`, T.deniz));
  assert.equal((await call('POST', `/admin/files/${file}/transfer`, { toPhone: DEMO_USERS.deniz }, null)).status, 403);
});

test('Doğrulanmış ev sahibi değişirken mevcut ev sahibinin SMS kodu şart; eksik veya yanlış kod reddedilir', async () => {
  ok(await post('/agent/files', newFile('Sms Sok. 8/8', '05320007801', '05320007802'), T.deniz), 201);
  const { lease, file } = await ids('Sms Sok. 8/8');
  const ll = await login('05320007802', { name: 'Ev Sahibi Test' });
  ok(await post('/me/identity/demo', { tcNo: '10000000238', givenNames: 'EV SAHIBI', surname: 'TEST', birthDate: '1990-01-15' }, ll.token));
  assert.equal((await db.query(`SELECT identity_status s FROM file_members WHERE lease_id=$1 AND role='landlord' AND left_at IS NULL`, [lease])).rows[0].s, 'verified');
  const body = { party: 'landlord', name: 'Yeni Ev Sahibi', phone: '05320007803' };
  errCode(await post(`/agent/files/${file}/party`, body, T.deniz), 401, 'code_required');
  errCode(await post(`/agent/files/${file}/party`, { ...body, code: '000000' }, T.deniz), 401, 'code_invalid');
  const okr = await post(`/agent/files/${file}/party`, { ...body, code: '123456' }, T.deniz); assert.equal(okr.status, 200, JSON.stringify(okr.json));
  assert.equal((await db.query('SELECT landlord_phone FROM agent_files WHERE id=$1', [file])).rows[0].landlord_phone, '05320007803');
});

test('Sisteme sonradan alınan dosya: önceki aylar sistem dışı ödenmiş sayılır, aktarım ve danışman payı oluşmaz, sonraki aylar açık kalır (D5)', async () => {
  ok(await post('/agent/files', { ...newFile('Sonradan Sok. 9/9', '05320007811', '05320007812'), terms: { rent: 20000, deposit: 40000, startDate: '2026-09-01', endDate: '2027-08-31', payDay: 7, firstPeriod: '2026-12' } }, T.deniz), 201);
  const { lease } = await ids('Sonradan Sok. 9/9');
  errCode(await post('/agent/files', { ...newFile('Hatalı Sok. 1/1', '05320007813', '05320007814'), terms: { rent: 20000, deposit: 0, startDate: '2026-09-01', endDate: '2027-08-31', payDay: 7, firstPeriod: '2028-01' } }, T.deniz), 400, 'invalid_date');
  const { activateLease } = await import('../src/services/files.ts');
  await activateLease(db, lease);
  const rows = (await db.query(`SELECT period, status, receipt_no FROM payments WHERE lease_id=$1 AND kind='rent' ORDER BY period`, [lease])).rows;
  assert.equal(rows.length, 12);
  assert.deepEqual(rows.slice(0, 3).map((r: any) => [r.period, r.status, r.receipt_no]), [['2026-09', 'paid', 'SİSTEM-DIŞI'], ['2026-10', 'paid', 'SİSTEM-DIŞI'], ['2026-11', 'paid', 'SİSTEM-DIŞI']]);
  assert.ok(rows.slice(3).every((r: any) => r.status === 'upcoming' && r.receipt_no === null));
  assert.equal((await db.query(`SELECT count(*)::int n FROM payouts WHERE lease_id=$1`, [lease])).rows[0].n, 0);
  assert.equal((await db.query(`SELECT count(*)::int n FROM agent_earnings WHERE lease_id=$1`, [lease])).rows[0].n, 0);
  const tenant = await login('05320007811');
  const hist = ok(await get(`/leases/${lease}/payments`, tenant.token)).filter((p: any) => p.kind === 'rent');
  assert.equal(hist.filter((p: any) => p.status === 'paid').length, 3);
});
