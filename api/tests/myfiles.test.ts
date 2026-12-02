import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, call, login, ok, errCode, tokens, db, DEMO_USERS } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
const ADMIN = { 'x-admin-key': 'demo-admin' };
const admin = (m: string, p: string, b?: unknown) => call(m, p, b, null, ADMIN);
const newFile = (address: string, tp: string, lp: string, tn: string, ln: string) => ({
  property: { address, district: 'Üsküdar', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
  landlord: { name: ln, phone: lp }, tenant: { name: tn, phone: tp },
});
before(async () => { await resetDb(); T = await tokens(); });

test('Uygulama modu: kimlik kapısı açıkken emlakçı modu (kiracı ve ev sahibi kendi başına dosya açamaz)', async () => {
  assert.equal((await call('GET', '/app-config', undefined, null)).json.agentMode, false);
  ok(await admin('PUT', '/admin/settings/identity_gate', { value: 1 }));
  assert.equal((await call('GET', '/app-config', undefined, null)).json.agentMode, true);
  ok(await admin('PUT', '/admin/settings/identity_gate', { value: 0 }));
  assert.equal((await call('GET', '/app-config', undefined, null)).json.agentMode, false);
});

test('Çok dosyalı kiracı: dosya listesi, seçili dosyanın ana sayfası, başkasının dosyası 403 (K1, K2, U5)', async () => {
  // Elif: Moda'nın kiracısı; ayrıca başka bir mülkün kiracısı ve bir mülkün ev sahibi yapılır
  ok(await post('/agent/files', newFile('Çoklu Sok. 1/1', DEMO_USERS.elif, '05320008201', 'Elif Kaya', 'Ev Sahibi Bir'), T.deniz), 201);
  ok(await post('/agent/files', newFile('Çoklu Sok. 2/2', '05320008202', DEMO_USERS.elif, 'Kiracı İki', 'Elif Kaya'), T.deniz), 201);
  const files = ok(await get('/me/files', T.elif));
  assert.deepEqual(files.map((f: any) => [f.address, f.role, f.ready]), [['Moda Cad. 24/6', 'tenant', true], ['Çoklu Sok. 1/1', 'tenant', false], ['Çoklu Sok. 2/2', 'landlord', false]]);
  assert.equal(files[1].stateLabel, 'Hazırlanıyor');
  // varsayılan: aktif dosya (Moda); seçilirse o dosya
  assert.equal(ok(await get('/tenant/home', T.elif)).lease.address, 'Moda Cad. 24/6');
  const second = files[1].leaseId;
  const home = ok(await get(`/tenant/home?leaseId=${second}`, T.elif));
  assert.equal(home.lease.address, 'Çoklu Sok. 1/1');
  errCode(await get(`/tenant/home?leaseId=${files[2].leaseId}`, T.elif), 403); // ev sahibi olduğu dosya kiracı ana sayfasına açılmaz
  const burakLease = (await db.query(`SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title='Caferağa Mah. 12/3'`)).rows[0].id;
  errCode(await get(`/tenant/home?leaseId=${burakLease}`, T.elif), 403);
  // yeni kişi dosyası olmayan numaralar boş liste görür
  assert.deepEqual(ok(await get('/me/files', (await login(DEMO_USERS.bosKiraci)).token)), []);
});

test('Kimlik kapısı: doğrulanmamış kiracı ana sayfaya giremez, kartını okutunca girer; uyuşmayan kimlik engellenir', async () => {
  ok(await admin('PUT', '/admin/settings/identity_gate', { value: 1 }));
  try {
    const can = await login('05320001003');
    errCode(await get('/tenant/home', can.token), 403, 'identity_required');
    ok(await post('/me/identity/demo', { tcNo: '10000000146', givenNames: 'CAN', surname: 'ERTURK', birthDate: '1995-01-15' }, can.token));
    assert.equal(ok(await get('/tenant/home', can.token)).lease.address, 'Göztepe Mah. 31/2');
    // adı uyuşmayan kart: dosya engellenir
    ok(await post('/agent/files', newFile('Kapı Sok. 9/9', '05320008211', '05320008212', 'Ali Veli', 'Ev Sahibi'), T.deniz), 201);
    const wrong = await login('05320008211');
    ok(await post('/me/identity/demo', { tcNo: '10000000238', givenNames: 'AYSE', surname: 'DEMIR', birthDate: '1990-01-15' }, wrong.token));
    errCode(await get('/tenant/home', wrong.token), 403, 'identity_blocked');
  } finally { ok(await admin('PUT', '/admin/settings/identity_gate', { value: 0 })); }
});

test('Emlakçı modunda ev sahibi kendi başına mülk veya davet açamaz; mod kapalıyken eskisi gibi (agent_mode)', async () => {
  const prop = { title: 'Mod Sok. 5/5', district: 'Kadıköy', rent: 10000, deposit: 20000, payDay: 5 };
  const mehmetProp = ok(await get('/properties', T.mehmet))[0].id;
  ok(await admin('PUT', '/admin/settings/identity_gate', { value: 1 }));
  try {
    errCode(await post('/properties', prop, T.mehmet), 403, 'agent_mode');
    errCode(await post(`/properties/${mehmetProp}/invite`, { name: 'Kiracı', phone: '05320008299' }, T.mehmet), 403, 'agent_mode');
  } finally { ok(await admin('PUT', '/admin/settings/identity_gate', { value: 0 })); }
  const r = await post('/properties', prop, T.mehmet);
  assert.ok(r.status === 201 || r.status === 400, `mod kapalıyken engellenmemeli: ${r.status} ${JSON.stringify(r.json)}`);
  assert.notEqual(r.json?.error?.code, 'agent_mode');
});
