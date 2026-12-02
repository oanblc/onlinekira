import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, call, login, ok, errCode, tokens, leaseOf, db, DEMO_USERS } from './helpers.ts';
import { snapshotTerms, propertyKey } from '../src/services/filemodel.ts';

let T: Awaited<ReturnType<typeof tokens>>;
let bosDan: string;
before(async () => { await resetDb(); T = await tokens(); bosDan = (await login(DEMO_USERS.bosDanisman)).token; });
const ADMIN = { 'x-admin-key': 'demo-admin' };
const admin = (m: string, p: string, b?: unknown) => call(m, p, b, null, ADMIN);
const newFile = (over: any = {}, prop: any = {}, terms: any = {}) => ({
  property: { address: 'Acıbadem Cad. 3/2', district: 'Üsküdar', type: 'Konut', ...prop },
  terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7, ...terms },
  landlord: { name: 'Ev Sahibi Bir', phone: '05320007701' }, tenant: { name: 'Kiracı Bir', phone: '05320007702' }, ...over,
});
const leaseIdOf = async (title: string) => (await db.query(`SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title=$1 ORDER BY l.created_at DESC LIMIT 1`, [title])).rows[0].id as string;

test('D1: aynı mülk yazım farkıyla ikinci kez açılamaz; mülk anahtarı Türkçe harfleri ve noktalamayı yutar', async () => {
  assert.equal(propertyKey('MODA CAD. 24/6', 'KADIKÖY'), propertyKey('moda cad 24/6', 'Kadıköy'));
  errCode(await post('/agent/files', newFile({}, { address: 'moda cad 24 / 6', district: 'KADIKÖY' }), T.deniz), 409, 'duplicate_file');
  errCode(await post('/agent/files', newFile({}, { address: 'Moda  Cad.  24/6 ', district: 'kadikoy' }), T.deniz), 409, 'duplicate_file');
});

test('D2: başka emlakçı da aynı mülk için dosya açamaz ve diğer emlakçının kim olduğu söylenmez', async () => {
  const r = await post('/agent/files', newFile({}, { address: 'Moda Cad. 24/6', district: 'Kadıköy' }), bosDan);
  errCode(r, 409, 'duplicate_file');
  assert.ok(!/Deniz|Aksoy/.test(JSON.stringify(r.json)));
});

test('Dosya açılışı: üyeler, işlem günlüğü ve ilk şart sürümü oluşur; üç rol de okuyabilir (G6)', async () => {
  const f = ok(await post('/agent/files', newFile(), T.deniz), 201);
  const id = await leaseIdOf('Acıbadem Cad. 3/2');
  const mem = (await db.query(`SELECT role FROM file_members WHERE lease_id=$1 AND left_at IS NULL ORDER BY role`, [id])).rows.map((r) => r.role);
  assert.deepEqual(mem, ['agent', 'landlord', 'tenant']);
  const ev = ok(await get(`/leases/${id}/events`, T.deniz));
  assert.equal(ev.state, 'preparing'); assert.equal(ev.stateLabel, 'Hazırlanıyor');
  const labels = ev.events.map((e: any) => e.label);
  assert.ok(labels.includes('Dosya açıldı')); assert.ok(labels.some((l: string) => l.startsWith('Şartlar kaydedildi (sürüm 1)')));
  assert.equal(labels.filter((l: string) => l.endsWith('dosyaya eklendi')).length, 3);
  assert.ok(ev.events.find((e: any) => e.label === 'Dosya açıldı').actor === 'Deniz Aksoy');
  const tenant = await login('05320007702'), landlord = await login('05320007701');
  ok(await get(`/leases/${id}/events`, tenant.token)); ok(await get(`/leases/${id}/events`, landlord.token));
  const v = ok(await get(`/leases/${id}/terms-versions`, tenant.token));
  assert.equal(v.length, 1); assert.equal(v[0].version, 1); assert.equal(v[0].terms.rent, 20000); assert.equal(v[0].terms.deposit, 40000); assert.equal(v[0].by, 'Deniz Aksoy');
  void f;
});

test('G3: dosya bazlı yetki: bir dosyanın tarafı başka dosyanın kayıtlarını göremez', async () => {
  const elifLease = await leaseOf(T.elif), burakLease = await leaseOf(T.burak);
  ok(await get(`/leases/${elifLease}/events`, T.elif));
  errCode(await get(`/leases/${elifLease}/events`, T.burak), 403);
  errCode(await get(`/leases/${burakLease}/events`, T.elif), 403);
  errCode(await get(`/leases/${burakLease}/terms-versions`, T.elif), 403);
  ok(await get(`/leases/${elifLease}/events`, T.mehmet)); ok(await get(`/leases/${burakLease}/events`, T.mehmet)); // iki dosyanın da ev sahibi
});

test('G4: emlakçı yalnız kendi dosyalarını görür', async () => {
  const lease = await leaseOf(T.elif);
  ok(await get(`/leases/${lease}/events`, T.deniz));
  errCode(await get(`/leases/${lease}/events`, bosDan), 403);
  errCode(await get(`/leases/${lease}/terms-versions`, bosDan), 403);
});

test('Üyelik eşlemesi: dosyadan ayrılan taraf erişimini yitirir ve günlüğe yazılır', async () => {
  const id = await leaseIdOf('Acıbadem Cad. 3/2');
  const nu = await login('05320007703', { name: 'Yeni Kiracı' });
  await db.query('UPDATE leases SET tenant_id=$2 WHERE id=$1', [id, nu.user.id]);
  const old = await login('05320007702');
  errCode(await get(`/leases/${id}/events`, old.token), 403);
  ok(await get(`/leases/${id}/events`, nu.token));
  const ev = ok(await get(`/leases/${id}/events`, T.deniz)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Kiracı dosyadan ayrıldı')); assert.equal(ev.filter((l: string) => l === 'Kiracı dosyaya eklendi').length, 2);
});

test('K3: bir kişi aynı dosyada iki rolde olamaz (veritabanı kuralı)', async () => {
  const id = await leaseIdOf('Acıbadem Cad. 3/2');
  await assert.rejects(db.query('UPDATE leases SET tenant_id=landlord_id WHERE id=$1', [id]), /file_members_person/);
});

test('Durum makinesi: geçişler günlüğe yazılır, kapalı dosya yeniden açılamaz, geçersiz geçiş 409', async () => {
  const id = await leaseIdOf('Acıbadem Cad. 3/2');
  assert.equal((await db.query('SELECT file_state FROM leases WHERE id=$1', [id])).rows[0].file_state, 'preparing');
  const moda = await leaseOf(T.elif);
  assert.equal((await db.query('SELECT file_state FROM leases WHERE id=$1', [moda])).rows[0].file_state, 'active');
  errCode(await admin('POST', `/admin/leases/${id}/state`, { to: 'ending', reason: 'deneme' }), 409, 'invalid_transition'); // hazırlanan dosya doğrudan bitiyor olamaz
  ok(await admin('POST', `/admin/leases/${moda}/state`, { to: 'suspended', reason: 'Lisans iptali' }));
  assert.equal(ok(await get(`/leases/${moda}/events`, T.elif)).state, 'suspended');
  ok(await admin('POST', `/admin/leases/${moda}/state`, { to: 'active', reason: 'Yeni danışman atandı' }));
  ok(await admin('POST', `/admin/leases/${moda}/state`, { to: 'closed', reason: 'Tahliye' }));
  errCode(await admin('POST', `/admin/leases/${moda}/state`, { to: 'active', reason: 'Geri aç' }), 409, 'invalid_transition');
  const ev = ok(await get(`/leases/${moda}/events`, T.elif)).events.filter((e: any) => e.kind === 'state_changed').map((e: any) => e.label);
  assert.deepEqual(ev, ['Durum: Aktif → Askıda (Lisans iptali)', 'Durum: Askıda → Aktif (Yeni danışman atandı)', 'Durum: Aktif → Kapalı (Tahliye)']);
  errCode(await call('POST', `/admin/leases/${moda}/state`, { to: 'closed', reason: 'xx yy' }, null), 403);
});

test('Kapanan dosyanın mülkü yeniden kiralanabilir (kiracı değişimi)', async () => {
  const r = ok(await post('/agent/files', newFile({ landlord: { name: 'Mehmet Yılmaz', phone: DEMO_USERS.mehmet }, tenant: { name: 'Yeni Kiracı Iki', phone: '05320007710' } }, { address: 'Moda Cad. 24/6', district: 'Kadıköy' }), T.deniz), 201);
  assert.ok(r.id);
});

test('Şart sürümleri: değişen şart yeni sürüm açar, aynı şart açmaz', async () => {
  const id = await leaseIdOf('Acıbadem Cad. 3/2');
  assert.equal(await snapshotTerms(db, id, null, 'aynı'), null);
  await db.query('UPDATE leases SET rent=2200000 WHERE id=$1', [id]);
  assert.equal(await snapshotTerms(db, id, null, 'Kira bedeli değişti'), 2);
  assert.equal(await snapshotTerms(db, id, null, 'tekrar'), null);
  const v = ok(await get(`/leases/${id}/terms-versions`, T.deniz));
  assert.deepEqual(v.map((x: any) => [x.version, x.terms.rent]), [[2, 22000], [1, 20000]]);
});

test('Sistem ayarları: listelenir, doğrulanır, yeni dosyada kullanılır ve dosyaya kilitlenir', async () => {
  const list = ok(await admin('GET', '/admin/settings'));
  assert.deepEqual(list.map((s: any) => s.key).sort(), ['agent_share_rate', 'commercial_vat_rate', 'commercial_withholding_rate', 'fee_rate', 'identity_gate', 'tax_rate']);
  errCode(await admin('PUT', '/admin/settings/fee_rate', { value: 0.9 }), 400, 'invalid_setting');
  errCode(await admin('PUT', '/admin/settings/yok', { value: 0.1 }), 404);
  errCode(await call('PUT', '/admin/settings/fee_rate', { value: 0.04 }, null), 403);
  ok(await admin('PUT', '/admin/settings/fee_rate', { value: 0.04 })); ok(await admin('PUT', '/admin/settings/agent_share_rate', { value: 0.4 }));
  ok(await post('/agent/files', newFile({ landlord: { name: 'Ev Sahibi Iki', phone: '05320007721' }, tenant: { name: 'Kiracı Iki', phone: '05320007722' } }, { address: 'Kuzguncuk Sok. 8/1', district: 'Üsküdar' }, { rent: 10000 }), T.deniz), 201);
  const l = (await db.query(`SELECT l.* FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title='Kuzguncuk Sok. 8/1'`)).rows[0];
  assert.equal(l.fee, 40000); assert.equal(l.tax, 8000); assert.equal(Number(l.fee_rate), 0.04); assert.equal(Number(l.agent_share_rate), 0.4);
  ok(await admin('PUT', '/admin/settings/fee_rate', { value: 0.03 })); ok(await admin('PUT', '/admin/settings/agent_share_rate', { value: 0.5 }));
  const same = (await db.query('SELECT fee_rate, agent_share_rate FROM leases WHERE id=$1', [l.id])).rows[0];
  assert.equal(Number(same.fee_rate), 0.04); assert.equal(Number(same.agent_share_rate), 0.4); // ayar değişse de mevcut dosya etkilenmez
  const log = (await db.query(`SELECT count(*)::int n FROM settings_log WHERE key='fee_rate'`)).rows[0].n;
  assert.equal(log, 2);
});
