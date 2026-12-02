import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, put, patch, del, login, ok, errCode, tokens, leaseOf, db } from './helpers.ts';

let T: Awaited<ReturnType<typeof tokens>>;
let lease: string, cafe: string;
before(async () => { await resetDb(); T = await tokens(); lease = await leaseOf(T.elif); cafe = await leaseOf(T.burak); });

test('Seed ekran verileri: kiracı ana sayfası (M21), dosya (M28), depozito (M30)', async () => {
  const h = ok(await get('/tenant/home', T.elif));
  assert.equal(h.nextPayment.total, 18648); assert.equal(h.daysLeft, 5); assert.equal(h.landlordName, 'Mehmet Yılmaz');
  assert.equal(h.agent.name, 'Deniz Aksoy'); assert.equal(h.agent.licenseMasked, '34-••••-0142'); assert.equal(h.agent.fileNo, 'DSY-2026-0142');
  assert.equal(h.deposit.amount, 36000); assert.equal(h.recentPayments[0].period, '2026-11');
  assert.equal(h.unreadNotifications, 3);
  const l = ok(await get(`/leases/${lease}`, T.elif));
  assert.equal(l.term, '1 Mart 2026 – 28 Şubat 2027'); assert.equal(l.payDay, 7); assert.equal(l.landlord.name, 'Mehmet Yılmaz'); assert.equal(l.tenant.phoneMasked, '0 (5••) ••• •• 21');
  const fs = ok(await get(`/leases/${lease}/file-summary`, T.elif));
  assert.equal(fs.items[1].desc, '9 dekont'); assert.equal(fs.items[3].desc, '6 kayıt');
  const c = ok(await get(`/leases/${lease}/contract`, T.elif));
  assert.equal(c.pages.length, 6); assert.equal(c.status, 'verified');
  const d = ok(await get(`/leases/${lease}/deposit`, T.elif));
  assert.equal(d.amount, 36000); assert.equal(d.receivedAt, '2026-03-01'); assert.equal(d.receiptUploadedAt, '2026-03-02');
});

test('Demirbaş (M31/M32): 6 kayıt, tasarım görselleri, kiracı notu ev sahibine gider', async () => {
  const inv = ok(await get(`/leases/${lease}/inventory`, T.elif));
  assert.deepEqual(inv.map((i: any) => i.name), ['Kombi', 'Klima (salon)', 'Buzdolabı', 'Çamaşır makinesi', 'Mutfak dolabı', 'Anahtar takımı']);
  assert.equal(inv[0].image, 'A1_kombi.jpg'); assert.equal(inv[4].status, 'Hafif iz');
  const det = ok(await get(`/inventory/${inv[0].id}`, T.elif));
  assert.equal(det.specs.find((s: any) => s.label === 'Seri no').value, 'TP24-004817');
  ok(await post(`/inventory/${inv[0].id}/notes`, { body: 'Kombinin ön paneli çizik.' }, T.elif), 201);
  assert.ok(ok(await get('/notifications', T.mehmet)).some((n: any) => n.title === 'Kombi için kiracı notu'));
  assert.equal(ok(await get(`/inventory/${inv[0].id}`, T.mehmet)).tenantNotes.length, 1);
  // ev sahibi yönetimi
  const props = ok(await get('/properties', T.mehmet));
  const moda = props.find((p: any) => p.address === 'Moda Cad. 24/6');
  const added = ok(await post(`/landlord/inventory/${moda.id}`, { name: 'Bulaşık makinesi', detail: 'Temiz · B1', demoImage: 'A3_buzdolabi.jpg' }, T.mehmet), 201);
  assert.equal(ok(await patch(`/inventory/${added.id}`, { status: 'Bozuk', notes: 'Pompa arızalı' }, T.mehmet)).status, 'Bozuk');
  assert.equal(ok(await get(`/leases/${lease}/inventory`, T.elif)).length, 7);
  ok(await del(`/inventory/${added.id}`, T.mehmet));
});

test('Teslim tutanağı (M33) ve hasar karşılaştırma (M34) seed verisi', async () => {
  const h = ok(await get(`/leases/${lease}/handover`, T.elif));
  assert.equal(h.rooms.find((r: any) => r.key === 'salon').photos.length, 6);
  assert.equal(h.rooms.find((r: any) => r.key === 'mutfak').photos.length, 3);
  assert.ok(h.rooms[0].photos[0].takenAt);
  const cmp = ok(await get(`/leases/${lease}/handover/compare`, T.elif));
  assert.deepEqual(cmp.map((x: any) => [x.room, x.before, x.after]), [['Salon · Parke zemin', 'C_parke_giris.jpg', 'C_parke_cikis.jpg'], ['Mutfak · Tezgah', 'C_tezgah_giris.jpg', 'C_tezgah_cikis.jpg']]);
});

test('Arıza talepleri (M35/M37): liste, detay, yanıt, ev sahibi tarafı', async () => {
  const list = ok(await get(`/leases/${lease}/tickets`, T.elif));
  assert.deepEqual(list.map((t: any) => [t.title, t.statusLabel, t.category]), [['Kombi basıncı düşüyor', 'Açık', 'Isıtma'], ['Mutfak musluğu damlatıyor', 'Yanıt bekliyor', 'Tesisat'], ['Salon kliması çalışmıyor', 'Çözüldü', 'Isıtma ve soğutma']]);
  const d = ok(await get(`/tickets/${list[0].id}`, T.elif));
  assert.deepEqual(d.timeline.map((x: any) => x.title), ['Talep açıldı', 'Ev sahibi gördü', 'Servis planlandı']);
  assert.equal(d.timeline[2].state, 'current'); assert.equal(d.timeline[2].desc, '4 Aralık, 10:00 – 12:00');
  assert.equal(d.replies.length, 2); assert.equal(d.replies[1].mine, true); assert.equal(d.replies[0].byName, 'Mehmet Yılmaz');
  assert.deepEqual(d.photos, ['C_kombi_basinc.jpg']);
  // yeni talep
  const nt = ok(await post(`/leases/${lease}/tickets`, { title: 'Salon klimasının bakımı', description: 'Yıllık bakım yapılmadı.', category: 'Isıtma ve soğutma', demoImage: 'C_klima.jpg' }, T.elif), 201);
  assert.equal(nt.status, 'open'); assert.deepEqual(nt.photos, ['C_klima.jpg']);
  errCode(await post(`/leases/${lease}/tickets`, { title: 'x' }, T.elif), 400);
  const lt = ok(await get('/landlord/tickets', T.mehmet));
  assert.equal(lt.find((t: any) => t.title === 'Salon klimasının bakımı').label, 'Yeni');
  assert.equal(lt.find((t: any) => t.title === 'Musluk damlatıyor').label, 'Yanıtlandı');
  assert.equal(lt.find((t: any) => t.title === 'Kombi basıncı').label, 'Servis planlandı');
  // ev sahibi servis planlar; kiracı bildirim alır
  const p = ok(await patch(`/tickets/${nt.id}`, { scheduledAt: '2026-12-09T10:00:00+03:00', scheduledNote: '9 Aralık, 10:00' }, T.mehmet));
  assert.equal(p.status, 'in_progress');
  assert.ok(ok(await get('/notifications', T.elif)).some((n: any) => n.body.includes('9 Aralık, 10:00')));
  const res = ok(await patch(`/tickets/${nt.id}`, { status: 'resolved' }, T.mehmet));
  assert.equal(res.status, 'resolved'); assert.equal(res.statusLabel, 'Çözüldü');
  errCode(await patch(`/tickets/${nt.id}`, { status: 'bilinmeyen' }, T.mehmet), 400);
});

test('Mesajlar (M38): sohbet listesi, okundu, gönderme', async () => {
  const conv = ok(await get('/conversations', T.elif));
  assert.equal(conv.length, 2);
  assert.equal(conv[0].name, 'Mehmet Yılmaz'); assert.equal(conv[0].unread, 2); assert.equal(conv[0].last, 'Salon klimasının fotoğrafını gönderdim.');
  assert.equal(conv[1].name, 'Anahtar Destek'); assert.equal(conv[1].unread, 0);
  const msgs = ok(await get(`/leases/${lease}/messages`, T.elif));
  assert.equal(msgs.at(-1).mine, false);
  assert.equal(ok(await get('/conversations', T.elif))[0].unread, 0);
  const m = ok(await post(`/leases/${lease}/messages`, { body: 'Teşekkürler, bakıyorum.' }, T.elif), 201);
  assert.equal(m.mine, true);
  assert.equal(ok(await get('/conversations', T.mehmet)).find((c: any) => c.thread === 'party' && c.leaseId === lease).unread, 1);
  assert.ok(ok(await get('/notifications', T.mehmet))[0].title.includes('mesaj'));
  errCode(await post(`/leases/${lease}/messages`, { body: '  ' }, T.elif), 400);
  const sup = ok(await get(`/leases/${lease}/messages?thread=support`, T.elif));
  assert.equal(sup[0].senderName, 'Anahtar Destek');
  errCode(await get(`/leases/${lease}/messages`, T.deniz), 403);
});

test('Kira artışı (M40/M55): tavan, yanıt, yinelenen öneri', async () => {
  const ri = ok(await get(`/leases/${lease}/rent-increase`, T.elif));
  assert.equal(ri.current, 18000); assert.equal(ri.proposed, 23040); assert.equal(ri.effective, '2027-03-01'); assert.equal(ri.legalCap, 23040); assert.equal(ri.status, 'proposed'); assert.equal(ri.percent, 28);
  errCode(await post(`/leases/${lease}/rent-increase`, { proposed: 25000, effective: '2027-03-01' }, T.mehmet), 422, 'above_legal_cap');
  errCode(await post(`/leases/${lease}/rent-increase`, { proposed: 20000, effective: '2027-03-01' }, T.mehmet), 409, 'increase_pending');
  errCode(await post(`/rent-increases/${ri.id}/respond`, { accept: true }, T.mehmet), 403);
  errCode(await post(`/rent-increases/${ri.id}/respond`, { accept: true }, T.burak), 403);
  const r = ok(await post(`/rent-increases/${ri.id}/respond`, { accept: false, note: 'Çok yüksek.' }, T.elif));
  assert.equal(r.status, 'rejected');
  errCode(await post(`/rent-increases/${ri.id}/respond`, { accept: true }, T.elif), 409, 'already_responded');
  assert.equal(ok(await post(`/leases/${lease}/rent-increase`, { proposed: 20000, effective: '2027-03-01' }, T.mehmet), 201).status, 'proposed');
  errCode(await post(`/leases/${cafe}/rent-increase`, { proposed: 24000, effective: '2026-11-01' }, T.mehmet), 400, 'invalid_date');
  errCode(await post(`/leases/${lease}/rent-increase`, { proposed: 'x', effective: '2027-03-01' }, T.mehmet), 400);
});

test('Ev sahibi ekranları: M42 / M43 / M45 / M50 / M51 seed rakamları', async () => {
  const h = ok(await get('/landlord/home', T.mehmet));
  assert.equal(h.month, 'Aralık 2026'); assert.equal(h.expected, 40500); assert.equal(h.paid, 22500); assert.equal(h.pending, 18000); assert.equal(h.lastThreeMonthsPayout, 121500);
  assert.deepEqual(h.properties.map((p: any) => [p.title, p.amount, p.status]), [['Caferağa Mah. 12/3', 22500, 'on_the_way'], ['Moda Cad. 24/6', 18000, 'waiting']]);
  assert.equal(h.attention[0].text, 'Moda Cad. 24/6 için ek belge istendi.');
  const props = ok(await get('/properties', T.mehmet));
  assert.deepEqual(props.map((p: any) => [p.address, p.tenantName, p.badge.label]), [['Moda Cad. 24/6', 'Elif Kaya', 'Ek belge istendi'], ['Caferağa Mah. 12/3', 'Burak Arslan', 'Doğrulandı'], ['Bostancı Mah. 7/9', null, 'İncelemede']]);
  const d = ok(await get(`/properties/${props[0].id}`, T.mehmet));
  assert.equal(d.paymentHistory[0].desc, "5 Kasım'da ödendi · 8 Kasım'da ulaştı"); assert.equal(d.paymentHistory[1].desc, "6 Ekim'de ödendi · 8 Ekim'de ulaştı");
  const cs = ok(await get(`/properties/${props[0].id}/contract-status`, T.mehmet));
  assert.equal(cs.docsRequested, true); assert.ok(cs.reason.includes('yalnızca ilk iki sayfası'));
  const col = ok(await get('/landlord/collections?month=2026-12', T.mehmet));
  assert.equal(col.progress, 0.556); assert.equal(col.items[0].desc, "Burak Arslan · 1 Aralık'ta ödendi, en geç 4 Aralık'ta hesabınızda");
  assert.equal(col.items[1].desc, 'Elif Kaya · ödeme günü 7 Aralık');
  const nov = ok(await get('/landlord/collections?month=2026-11', T.mehmet));
  assert.equal(nov.items.length, 2); assert.equal(nov.items.find((i: any) => i.title === 'Moda Cad. 24/6').desc, "5 Kasım'da ödendi · 8 Kasım'da ulaştı");
  const po = ok(await get('/landlord/payouts', T.mehmet));
  assert.deepEqual(po.slice(0, 3).map((x: any) => [x.property, x.status, x.amount]), [['Caferağa Mah. 12/3', 'scheduled', 22500], ['Moda Cad. 24/6', 'paid', 18000], ['Caferağa Mah. 12/3', 'paid', 22500]]);
  assert.equal(po[0].dueBy, '2026-12-04');
  const sm = ok(await get('/landlord/payouts/summary', T.mehmet));
  assert.equal(sm.amount, 121500); assert.equal(sm.rangeLabel, 'Eylül - Kasım 2026'); assert.equal(sm.propertyCount, 2); assert.equal(sm.ibanMasked, 'TR•• •••• •••• •••• •••• 4821 66');
  const dep = ok(await get('/landlord/deposits', T.mehmet));
  assert.equal(dep.length, 3); assert.equal(dep[0].amount, 36000); assert.equal(dep[2].status, "pending");
  // mülk ekle/düzenle
  const np = ok(await patch(`/properties/${props[0].id}`, { floor: '5' }, T.mehmet));
  assert.equal(np.floor, '5');
  // sözleşme yükleme ek belge isteğini kapatır
  ok(await post(`/properties/${props[0].id}/contract`, { fileName: 'Kira sözleşmesi.pdf', pages: 8 }, T.mehmet), 201);
  assert.equal(ok(await get('/landlord/home', T.mehmet)).attention.filter((a: any) => a.kind === 'needs_docs').length, 0);
});

test('Girdi doğrulama: bozuk JSON, eksik alan, tutar biçimi', async () => {
  const r = await (await import('./helpers.ts')).app.request('/auth/otp/request', { method: 'POST', body: '{bozuk', headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 400);
  errCode(await post('/cards', {}, T.elif), 400);
  errCode(await post(`/payments/${(ok(await get(`/leases/${lease}/payments`, T.elif)))[0].id}/pay`, { cardId: 'x' }, T.elif), 400);
  errCode(await post('/payments/00000000-0000-0000-0000-000000000000/pay', { cardId: '00000000-0000-0000-0000-000000000000' }, T.elif), 404);
});

test('Gecikmiş ödeme: ev sahibi tahsilat/ana sayfa ve kiracı ödeme listesi overdue bayrağı taşır', async () => {
  const q = "UPDATE payments SET due_date=$1 WHERE lease_id=$2 AND period='2026-12'";
  await db.query(q, ['2026-11-25', lease]);
  try {
    const col = ok(await get('/landlord/collections?month=2026-12', T.mehmet));
    const row = col.items.find((x: any) => x.tenantName === 'Elif Kaya');
    assert.equal(row.overdue, true); assert.equal(row.dueLabel, 'Ödeme günü geçti'); assert.equal(row.status, 'waiting');
    assert.equal(col.items.find((x: any) => x.tenantName === 'Burak Arslan').overdue, false);
    const home = ok(await get('/landlord/home', T.mehmet));
    assert.equal(home.properties.find((p: any) => p.tenantName === 'Elif Kaya').overdue, true);
    const pays = ok(await get(`/leases/${lease}/payments`, T.elif));
    const dec = pays.find((p: any) => p.period === '2026-12');
    assert.equal(dec.overdue, true); assert.equal(dec.daysLeft, -7);
  } finally { await db.query(q, ['2026-12-07', lease]); }
});
