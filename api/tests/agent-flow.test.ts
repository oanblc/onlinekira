import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, put, patch, login, ok, errCode, tokens, call, db } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
before(async () => { await resetDb(); T = await tokens(); });

const newFile = (over: any = {}) => ({
  property: { address: 'Kozyatağı Mah. 9/4', district: 'Kadıköy', type: 'Konut', floor: '4', rooms: '3+1' },
  terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
  landlord: { name: 'Tuncay Ev Sahibi', phone: '0532 000 84 01' }, tenant: { name: 'Pelin Kiracı', phone: '05320008402' }, ...over,
});

test('Danışman başvurusu: başvur -> incelemede -> demo onay', async () => {
  const u = await login('05320008600', { name: 'Yeni Danışman' });
  ok(await post('/agent/apply', { office: 'Yıldız Gayrimenkul', license: '34-1234', city: 'İstanbul' }, u.token), 201);
  errCode(await post('/agent/apply', { office: 'Yıldız Gayrimenkul', license: '34-1234', city: 'İstanbul' }, u.token), 409, 'already_applied');
  const a = ok(await get('/agent/application', u.token));
  assert.equal(a.status, 'in_review'); assert.equal(a.steps.length, 3);
  assert.ok(ok(await get('/me', u.token)).roles.includes('agent'));
  errCode(await get('/agent/home', u.token), 403, 'agent_not_approved');
  assert.equal(ok(await post('/agent/application/demo-approve', {}, u.token)).status, 'approved');
  const home = ok(await get('/agent/home', u.token));
  assert.equal(home.stats.open, 0);
  assert.equal(ok(await get('/agent/card', u.token)).licenseMasked, '34-••••-1234');
});

test('Seed danışman dosyaları: A04 listesi ve A08 çizelgesi', async () => {
  const files = ok(await get('/agent/files', T.deniz));
  assert.deepEqual(files.map((f: any) => [f.address, f.stageLabel, f.n]), [
    ['Moda Cad. 24/6', 'Teslim tutanağı', 4], ['Caferağa Mah. 12/3', 'Şartlar onayda', 3], ['Bostancı Mah. 9/4', 'Sözleşme taslağı', 5], ['Göztepe Mah. 31/2', 'Taraflar davet edildi', 2], ['Fenerbahçe Mah. 5/14', 'Tamamlandı', 8],
  ]);
  assert.equal(files[0].fileNo, 'DSY-2026-0142');
  assert.equal(ok(await get('/agent/files?stage=done', T.deniz)).length, 1);
  assert.equal(ok(await get('/agent/files?filter=awaiting', T.deniz)).length, 3);
  const d = ok(await get(`/agent/files/${files[0].id}`, T.deniz));
  assert.deepEqual(d.steps.map((s: any) => s.status), ['done', 'done', 'done', 'current', 'todo', 'todo', 'todo', 'todo']);
  assert.equal(d.approvals.filter((a: any) => a.status === 'approved').length, 2);
  assert.equal(d.lease.agent.fileNo, 'DSY-2026-0142');
  const tl = ok(await get(`/leases/${d.lease.id}/timeline`, T.elif));
  assert.equal(tl.length, 8); assert.equal(tl.find((s: any) => s.current).key, 'handover');
});

test('Yeni dosya: geçersiz takvim günü 400, 10 yıldan uzun kira süresi 400 (500 değil)', async () => {
  const bad = (terms: any) => newFile({ property: { address: 'Doğrulama Sk. 1', district: 'Kadıköy' }, terms: { rent: 20000, deposit: 0, payDay: 7, ...terms } });
  const before = ok(await get('/agent/files', T.deniz)).length;
  errCode(await post('/agent/files', bad({ startDate: '2027-02-31', endDate: '2028-01-30' }), T.deniz), 400, 'validation_error');
  errCode(await post('/agent/files', bad({ startDate: '2027-01-01', endDate: '2027-13-01' }), T.deniz), 400, 'validation_error');
  errCode(await post('/agent/files', bad({ startDate: '2027-01-01', endDate: '2800-01-01' }), T.deniz), 400, 'validation_error');
  errCode(await post('/agent/files', bad({ startDate: '2027-01-01', endDate: '2037-12-31' }), T.deniz), 400, 'invalid_date');
  assert.equal(ok(await get('/agent/files', T.deniz)).length, before); // hiçbiri dosya oluşturmadı
  // Doğrulama mesajı İngilizce alan adı yerine Türkçe etiket ve sınır söyler
  const u = await login('05320008601', { name: 'Uzun Ofis' });
  const long = errCode(await post('/agent/apply', { office: 'Y'.repeat(121), license: '34-1234', city: 'İstanbul' }, u.token), 400, 'validation_error');
  assert.equal(long.error.message, 'Ofis adı en çok 120 karakter olabilir.');
  const dt = errCode(await post('/agent/files', bad({ startDate: '2027-02-31', endDate: '2028-01-30' }), T.deniz), 400, 'validation_error');
  assert.equal(dt.error.message, 'Geçersiz veya eksik alan: Başlangıç tarihi.');
});

test('Danışman dosyası baştan sona: oluştur -> onaylar -> teslim -> taslak -> e-Devlet -> tamamla', async () => {
  const landlordPhone = '05320008401', tenantPhone = '05320008402';
  const f = ok(await post('/agent/files', newFile(), T.deniz), 201);
  assert.match(f.fileNo, /^DSY-\d{4}-0148$/); assert.equal(f.stage, 'invited'); assert.equal(f.n, 2);
  assert.equal(f.invites.length, 2);
  assert.equal(f.lease.total, 20000 + 600 + 120);
  errCode(await post('/agent/files', newFile(), T.deniz), 409, 'duplicate_file');
  const id = f.id;
  // taraflar kayıt olur (ilk girişte kayıt) ve bildirim alır
  const ll = await login(landlordPhone, { name: 'Tuncay Ev Sahibi' });
  const tt = await login(tenantPhone, { name: 'Pelin Kiracı' });
  assert.equal(ll.isNew, false); // danışman oluşturdu
  assert.ok(ok(await get('/notifications', tt.token)).some((n: any) => n.link === 'M72'));
  assert.ok(ok(await get('/notifications', ll.token)).some((n: any) => n.link === 'M73'));
  // --- erken tamamlama: not_ready ---
  const early = errCode(await post(`/agent/files/${id}/complete`, {}, T.deniz), 409, 'not_ready');
  assert.ok(early.error.missing.length >= 8);
  // --- şartlar onayı ---
  const tm = ok(await get('/approvals/mine', tt.token))[0];
  assert.equal(tm.step, 'terms'); assert.equal(tm.party, 'tenant');
  const det = ok(await get(`/approvals/${tm.id}`, tt.token));
  assert.equal(det.detail.rows[0].value, '20.000,00 ₺');
  errCode(await post(`/approvals/${tm.id}/approve`, { code: '000000' }, tt.token), 401, 'code_invalid');
  assert.equal(ok(await post(`/approvals/${tm.id}/approve`, { code: '123456' }, tt.token)).status, 'approved');
  errCode(await post(`/approvals/${tm.id}/approve`, { code: '123456' }, tt.token), 409, 'already_decided');
  assert.equal(ok(await get(`/agent/files/${id}`, T.deniz)).stage, 'invited');
  const lm = ok(await get('/approvals/mine', ll.token))[0];
  ok(await post(`/approvals/${lm.id}/approve`, { code: '123456' }, ll.token));
  assert.equal(ok(await get(`/agent/files/${id}`, T.deniz)).stage, 'handover');
  assert.ok(ok(await get('/notifications', T.deniz)).some((n: any) => n.title === 'Şartlar onaylandı'));
  // --- teslim: eksikken bitirilemez ---
  const sum0 = ok(await get(`/agent/files/${id}/handover/summary`, T.deniz));
  assert.equal(sum0.ready, false);
  errCode(await post(`/agent/files/${id}/handover/finish`, {}, T.deniz), 409, 'not_ready');
  // taslak aşaması henüz yok
  errCode(await post(`/agent/files/${id}/contract-draft`, {}, T.deniz), 409, 'wrong_stage');
  errCode(await post(`/agent/files/${id}/egov`, { barcode: '1234567890123456' }, T.deniz), 409, 'wrong_stage');
  // odalar
  const h = ok(await get(`/agent/files/${id}/handover`, T.deniz));
  assert.deepEqual(h.rooms.map((r: any) => r.key), ['salon', 'mutfak', 'yatak-odasi', 'banyo', 'sayaclar']);
  for (const r of ['salon', 'mutfak', 'yatak-odasi', 'banyo']) {
    ok(await post(`/agent/files/${id}/handover/rooms/${r}/photos`, { demoImage: 'B_salon.jpg' }, T.deniz), 201);
    ok(await put(`/agent/files/${id}/handover/rooms/${r}`, { condition: r === 'yatak-odasi' ? 'note' : 'ok', note: r === 'yatak-odasi' ? 'Dolapta çizik' : '' }, T.deniz));
  }
  errCode(await put(`/agent/files/${id}/handover/rooms/yok`, { condition: 'ok' }, T.deniz), 404);
  errCode(await put(`/agent/files/${id}/handover/rooms/salon`, { condition: 'kotu' }, T.deniz), 400);
  ok(await put(`/agent/files/${id}/handover/meters`, [{ kind: 'Elektrik', value: '18742' }, { kind: 'Su', value: 412 }, { kind: 'Doğalgaz', value: '1286' }], T.deniz));
  const inv = ok(await post(`/agent/files/${id}/handover/inventory`, [{ name: 'Kombi', detail: 'Termo · T1', status: 'Çalışıyor' }, { name: 'Klima', detail: 'Serin', status: 'Not var' }], T.deniz));
  assert.equal(inv.length, 2);
  // depozito: tutar uyuşmazsa 422
  errCode(await post(`/agent/files/${id}/deposit-receipt`, { amount: 39000, method: 'Havale', reference: 'X1' }, T.deniz), 422, 'deposit_mismatch');
  assert.equal(ok(await post(`/agent/files/${id}/deposit-receipt`, { amount: 40000, method: 'Havale', reference: 'HVL-1', demoImage: 'A1_kombi.jpg' }, T.deniz)).status, 'received');
  assert.equal(ok(await get(`/leases/${f.lease.id}/deposit`, tt.token)).status, 'received');
  const sum = ok(await get(`/agent/files/${id}/handover/summary`, T.deniz));
  assert.equal(sum.ready, true); assert.equal(sum.roomCount, 4); assert.equal(sum.photoCount, 4);
  // bitir -> taraflara onay
  assert.equal(ok(await post(`/agent/files/${id}/handover/finish`, {}, T.deniz)).status, 'pending_approval');
  errCode(await put(`/agent/files/${id}/handover/meters`, [{ kind: 'Su', value: '1' }], T.deniz), 409, 'locked');
  // kiracı tutanağı reddeder -> needs_changes
  const hm = ok(await get('/approvals/mine', tt.token)).find((a: any) => a.step === 'handover');
  ok(await post(`/approvals/${hm.id}/reject`, { reason: 'Banyodaki derz kirli, fotoğraf eksik.' }, tt.token));
  const afterRej = ok(await get(`/agent/files/${id}`, T.deniz));
  assert.equal(afterRej.needsChanges, true);
  assert.ok(ok(await get('/notifications', T.deniz)).some((n: any) => n.title.includes('düzeltme istedi')));
  assert.equal(ok(await get(`/leases/${f.lease.id}/handover`, tt.token)).status, 'needs_changes');
  // danışman düzeltip yeniden gönderir (kilit kalktı: needs_changes durumunda düzenlenebilir)
  ok(await put(`/agent/files/${id}/handover/meters`, [{ kind: 'Elektrik', value: '18743' }], T.deniz));
  ok(await post(`/agent/files/${id}/handover/finish`, {}, T.deniz));
  const hm2 = ok(await get('/approvals/mine', tt.token)).filter((a: any) => a.step === 'handover');
  assert.equal(hm2.length, 1);
  ok(await post(`/handover/${h.id}/approve`, { code: '123456' }, tt.token)); // kiracı (genel uç)
  assert.equal(ok(await get(`/leases/${f.lease.id}/handover`, tt.token)).signedByTenant, true);
  assert.equal(ok(await get(`/agent/files/${id}`, T.deniz)).stage, 'handover');
  const hl = ok(await get('/approvals/mine', ll.token)).find((a: any) => a.step === 'handover');
  ok(await post(`/approvals/${hl.id}/approve`, { code: '123456' }, ll.token));
  assert.equal(ok(await get(`/agent/files/${id}`, T.deniz)).stage, 'draft');
  assert.equal(ok(await get(`/leases/${f.lease.id}/handover`, ll.token)).status, 'approved');
  // --- sözleşme taslağı ---
  const dr = ok(await get(`/agent/files/${id}/contract-draft`, T.deniz));
  assert.equal(dr.status, 'none'); assert.ok(dr.clauses.length >= 6);
  assert.equal(ok(await post(`/agent/files/${id}/contract-draft`, { notes: 'İlk taslak' }, T.deniz), 201).status, 'pending');
  for (const t of [tt, ll]) { const a = ok(await get('/approvals/mine', t.token)).find((x: any) => x.step === 'draft'); ok(await post(`/approvals/${a.id}/approve`, { code: '123456' }, t.token)); }
  assert.equal(ok(await get(`/agent/files/${id}`, T.deniz)).stage, 'egov');
  // erken tamamlama hâlâ 409 (barkod yok)
  const m2 = errCode(await post(`/agent/files/${id}/complete`, {}, T.deniz), 409, 'not_ready');
  assert.deepEqual(m2.error.missing, ['e-Devlet barkodu yüklenmedi']);
  // --- e-Devlet ---
  errCode(await post(`/agent/files/${id}/egov`, { barcode: '12345' }, T.deniz), 422, 'invalid_barcode');
  ok(await post(`/files/${id}/egov-barcode`, { barcode: '1234 5678 9012 3456' }, ll.token), 201); // ev sahibi yükler (M78)
  errCode(await post(`/files/${id}/egov-barcode`, { barcode: '1234567890123456' }, T.burak), 403);
  const mid = ok(await get(`/agent/files/${id}`, T.deniz));
  assert.equal(mid.steps.find((s: any) => s.key === 'review').status, 'current');
  // --- tamamla ---
  const done = ok(await post(`/agent/files/${id}/complete`, {}, T.deniz));
  assert.equal(done.stage, 'done'); assert.equal(done.n, 8);
  assert.ok(done.steps.every((s: any) => s.status === 'done'));
  errCode(await post(`/agent/files/${id}/complete`, {}, T.deniz), 409, 'already_done');
  const lease = ok(await get(`/leases/${f.lease.id}`, tt.token));
  assert.equal(lease.status, 'active'); assert.equal(lease.contractStatus, 'verified');
  assert.equal(lease.agent.fileNo, f.fileNo);
  const pays = ok(await get(`/leases/${f.lease.id}/payments`, tt.token));
  assert.equal(pays.length, 12); assert.equal(pays[pays.length - 1].period, '2027-01'); assert.equal(pays[pays.length - 1].total, 20720);
  assert.ok(ok(await get('/notifications', tt.token)).some((n: any) => n.title === 'Kira dosyanız tamamlandı'));
  assert.equal(ok(await get('/agent/home', T.deniz)).stats.completedThisMonth, 1);
});

test('Taraf onayı reddi (şartlar): danışmana bildirim, dosya needs_changes; yeniden gönderilebilir', async () => {
  const caf = ok(await get('/agent/files', T.deniz)).find((x: any) => x.address === 'Caferağa Mah. 12/3');
  const ap = ok(await get('/approvals/mine', T.burak))[0];
  ok(await post(`/approvals/${ap.id}/reject`, { reason: 'Ödeme günü her ayın 10’u olmalı.' }, T.burak));
  const d = ok(await get(`/agent/files/${caf.id}`, T.deniz));
  assert.equal(d.needsChanges, true);
  assert.equal(d.approvals.find((a: any) => a.party === 'tenant').status, 'rejected');
  assert.equal(ok(await get('/approvals/mine', T.burak)).length, 0);
  ok(await post(`/agent/files/${caf.id}/terms/resend`, {}, T.deniz));
  assert.equal(ok(await get('/approvals/mine', T.burak)).length, 1);
  assert.equal(ok(await get(`/agent/files/${caf.id}`, T.deniz)).needsChanges, false);
  // geçersiz girdiler
  errCode(await post('/agent/files', newFile({ tenant: { name: 'X Y', phone: '0532' } }), T.deniz), 400, 'invalid_phone');
  errCode(await post('/agent/files', newFile({ tenant: { name: 'Aynı Kişi', phone: '05320008401' } }), T.deniz), 400, 'invalid_party');
  errCode(await post('/agent/files', newFile({ terms: { rent: 20000, deposit: 1, startDate: '2027-02-01', endDate: '2027-01-01', payDay: 7 } }), T.deniz), 400, 'invalid_date');
});

test('Kullanıcı reddetmeli onay sonrası: taslak reddi dosyayı geri çevirir', async () => {
  // Bostancı dosyası taslak aşamasında: ev sahibi Kemal taslağı reddeder
  const kemal = await login('05320001002');
  const ap = ok(await get('/approvals/mine', kemal.token))[0];
  assert.equal(ap.step, 'draft');
  assert.equal(ok(await get(`/approvals/${ap.id}`, kemal.token)).detail.clauses.length, 8);
  ok(await post(`/approvals/${ap.id}/reject`, { reason: 'Madde 4 düzeltilmeli.' }, kemal.token));
  const f = ok(await get('/agent/files', T.deniz)).find((x: any) => x.address === 'Bostancı Mah. 9/4');
  assert.equal(f.needsChanges, true);
  assert.equal(ok(await get(`/agent/files/${f.id}/contract-draft`, T.deniz)).status, 'needs_changes');
});

test('Artış koşulu: enflasyon / yüzde / diğer kaydedilir, geçersiz değer reddedilir, sözleşme maddesine yansır', async () => {
  const mk = (inc: any, n: string) => newFile({ property: { address: `Artış Sok. ${n}/1`, district: 'Kadıköy', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7, increase: inc }, landlord: { name: 'Ev Sahibi', phone: `053200087${n}0` }, tenant: { name: 'Kiracı', phone: `053200087${n}1` } });
  errCode(await post('/agent/files', mk({ type: 'percent', value: '150' }, '1'), T.deniz), 400, 'invalid_increase');
  errCode(await post('/agent/files', mk({ type: 'percent', value: 'abc' }, '1'), T.deniz), 400, 'invalid_increase');
  errCode(await post('/agent/files', mk({ type: 'other', value: 'a' }, '1'), T.deniz), 400, 'invalid_increase');
  const pct = ok(await post('/agent/files', mk({ type: 'percent', value: '25' }, '2'), T.deniz), 201);
  const r = await db.query(`SELECT l.increase_type t, l.increase_value v FROM agent_files f JOIN leases l ON l.id=f.lease_id WHERE f.id=$1`, [pct.id]);
  assert.deepEqual(r.rows[0], { t: 'percent', v: '25' });
  const oth = ok(await post('/agent/files', mk({ type: 'other', value: 'Her yıl TÜFE + 2 puan' }, '3'), T.deniz), 201);
  const infl = ok(await post('/agent/files', mk({ type: 'inflation' }, '4'), T.deniz), 201);
  const none = ok(await post('/agent/files', mk(undefined, '5'), T.deniz), 201);
  const lab = async (id: string) => (await db.query(`SELECT l.increase_type, l.increase_value FROM agent_files f JOIN leases l ON l.id=f.lease_id WHERE f.id=$1`, [id])).rows[0];
  assert.equal((await lab(infl.id)).increase_value, null); assert.equal((await lab(none.id)).increase_type, null);
  assert.equal((await lab(oth.id)).increase_value, 'Her yıl TÜFE + 2 puan');
  const { increaseLabel } = await import('../src/services/model.ts');
  assert.match(increaseLabel({ increase_type: 'percent', increase_value: '25' }), /^Yıllık %25/);
  assert.match(increaseLabel({ increase_type: 'inflation' }), /enflasyon/);
  assert.equal(increaseLabel({ increase_type: 'other', increase_value: 'Her yıl TÜFE + 2 puan' }), 'Her yıl TÜFE + 2 puan');
  assert.equal(increaseLabel({}), 'Yıllık, mevzuat sınırı içinde');
});

test('Seed: Mehmet onaylı danışman; rol ekleme olmadan danışman ekranlarına girer', async () => {
  const me = ok(await get('/me', T.mehmet));
  assert.ok(me.roles.includes('agent') && me.roles.includes('landlord'));
  assert.equal(ok(await get('/agent/home', T.mehmet)).stats.open, 0);
});
