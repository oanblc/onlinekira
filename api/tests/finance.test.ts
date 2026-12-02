import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, get, post, put, call, login, ok, errCode, tokens, leaseOf, db, DEMO_USERS } from './helpers.ts';
import { addBusinessDays } from '../src/lib/dates.ts';
import { makeTrIban } from '../src/lib/iban.ts';
import { overdueFor } from '../src/services/finance.ts';

let T: Awaited<ReturnType<typeof tokens>>;
let bosDan: string;
const ADMIN = { 'x-admin-key': 'demo-admin' };
const admin = (m: string, p: string, b?: unknown) => call(m, p, b, null, ADMIN);
const daily = async (date: string) => ok(await admin('POST', '/admin/jobs/daily', { date }));
const IBAN_A = makeTrIban('00062' + '0' + '0000000000111111'), IBAN_B = makeTrIban('00064' + '0' + '0000000000222222');
const notes = async (token: string, title: string) => ok(await get('/notifications', token)).filter((n: any) => n.title === title).length;
const newFile = (address: string, tp: string, lp: string, ln = 'Ev Sahibi Test') => ({
  property: { address, district: 'Üsküdar', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
  landlord: { name: ln, phone: lp }, tenant: { name: 'Kiracı Test', phone: tp },
});
before(async () => { await resetDb(); T = await tokens(); bosDan = (await login(DEMO_USERS.bosDanisman)).token; });

test('Resmi tatil takvimi: iş günü hesabı tatilleri atlar; yönetim ekler ve siler (Ö7)', async () => {
  assert.equal(addBusinessDays('2026-12-01', 3), '2026-12-04');
  ok(await admin('POST', '/admin/holidays', { day: '2026-12-03', name: 'Deneme tatili' }));
  assert.equal(addBusinessDays('2026-12-01', 3), '2026-12-07'); // 03 tatil, 05-06 hafta sonu
  assert.ok(ok(await admin('GET', '/admin/holidays')).some((h: any) => h.day === '2026-12-03'));
  ok(await admin('DELETE', '/admin/holidays/2026-12-03'));
  assert.equal(addBusinessDays('2026-12-01', 3), '2026-12-04');
  assert.equal(addBusinessDays('2026-12-31', 1), '2027-01-04'); // 1 Ocak resmi tatil, 2-3 Ocak hafta sonu
  errCode(await call('POST', '/admin/holidays', { day: '2026-12-03', name: 'x' }, null), 403);
});

test('Ödeme hatırlatması: vadeden 3 gün önce, vade günü, +1 ve +3; ev sahibine ve danışmana gecikme bilgisi; çift gönderim yok; ödenmiş ödeme hatırlatılmaz (Ö1)', async () => {
  const caf = (await login(DEMO_USERS.burak)).token;
  await daily('2026-12-04');
  assert.equal(await notes(T.elif, 'Kira ödemeniz yaklaşıyor'), 1);
  await daily('2026-12-04'); assert.equal(await notes(T.elif, 'Kira ödemeniz yaklaşıyor'), 1);
  assert.equal(await notes(caf, 'Kira ödemeniz yaklaşıyor'), 0); // Burak'ın Aralık kirası seed'de ödenmiş
  await daily('2026-12-07'); assert.equal(await notes(T.elif, 'Bugün kira ödeme günü'), 1);
  const landlordBefore = await notes(T.mehmet, 'Kira ödemesi gecikti'), agentBefore = await notes(T.deniz, 'Gecikmiş ödeme');
  await daily('2026-12-08');
  assert.equal(await notes(T.elif, 'Kira ödemeniz gecikti'), 1);
  assert.equal(await notes(T.mehmet, 'Kira ödemesi gecikti'), landlordBefore + 1);
  assert.equal(await notes(T.deniz, 'Gecikmiş ödeme'), agentBefore + 1);
  await daily('2026-12-08'); assert.equal(await notes(T.mehmet, 'Kira ödemesi gecikti'), landlordBefore + 1);
  await daily('2026-12-10'); assert.equal(await notes(T.elif, 'Kira ödemeniz 3 gündür gecikmiş'), 1); assert.ok(await notes(T.deniz, 'Gecikme sürüyor') >= 1);
  const late = await overdueFor(db, (await db.query('SELECT id FROM users WHERE phone=$1', [DEMO_USERS.deniz])).rows[0].id, '2026-12-10');
  const m = late.find((x) => x.address === 'Moda Cad. 24/6')!;
  assert.deepEqual([m.period, m.total, m.daysLate], ['2026-12', 18648, 3]);
  assert.ok(!late.some((x) => x.address === 'Caferağa Mah. 12/3'));
  assert.ok(Array.isArray(ok(await get('/agent/overdue', T.deniz))));
});

test('Danışman kazancı: ödeme alınınca dosyaya kilitli payla yazılır, iade geri düşer, devirde yeni danışmana yazılır, IBAN varsa ödenir (E1, E2, E3, E5)', async () => {
  const lease = await leaseOf(T.elif);
  await db.query('UPDATE leases SET agent_share_rate=0.4 WHERE id=$1', [lease]);
  const pay = async (period: string) => {
    const p = ok(await get(`/leases/${lease}/payments`, T.elif)).find((x: any) => x.period === period);
    const card = ok(await get('/cards', T.elif)).find((c: any) => c.isDefault);
    const s = ok(await post(`/payments/${p.id}/pay`, { cardId: card.id }, T.elif));
    ok(await post(`/payments/${p.id}/3ds`, { sessionId: s.sessionId, code: '123456' }, T.elif));
    return p.id as string;
  };
  const dec = await pay('2026-12');
  let e = ok(await get('/agent/earnings', T.deniz));
  assert.equal(e.pending, 216); assert.equal(e.items[0].amount, 216); assert.equal(e.items[0].rate, 0.4); assert.equal(e.items[0].status, 'pending');
  // iade: aktarım kaldırılır, pay geri düşer
  errCode(await call('POST', `/admin/payments/${dec}/refund`, { note: 'çift çekim' }, null), 403);
  ok(await admin('POST', `/admin/payments/${dec}/refund`, { note: 'Çift çekim iadesi' }));
  errCode(await admin('POST', `/admin/payments/${dec}/refund`, { note: 'tekrar iade' }), 409, 'not_paid');
  assert.equal((await db.query('SELECT count(*)::int n FROM payouts WHERE payment_id=$1', [dec])).rows[0].n, 0);
  e = ok(await get('/agent/earnings', T.deniz)); assert.equal(e.pending, 0); assert.equal(e.reversed, 216);
  // devir: yeni ödemenin payı yeni danışmana yazılır, eskisininki eskide kalır
  const fid = (await db.query('SELECT id FROM agent_files WHERE lease_id=$1', [lease])).rows[0].id;
  ok(await post(`/agent/files/${fid}/transfer`, { toPhone: DEMO_USERS.bosDanisman }, T.deniz));
  await pay('2027-01');
  assert.equal(ok(await get('/agent/earnings', bosDan)).pending, 216);
  assert.equal(ok(await get('/agent/earnings', T.deniz)).reversed, 216);
  // IBAN ve vergi bilgisi; ad eşleşmezse reddedilir; aylık ödeme IBAN'ı olana yapılır
  errCode(await put('/agent/iban', { holder: 'Başka Kişi', iban: IBAN_A }, bosDan), 422, 'iban_holder_mismatch');
  errCode(await put('/agent/iban', { holder: 'Boş Danışman', iban: 'TR000' }, bosDan), 422, 'invalid_iban');
  errCode(await put('/agent/iban', { holder: 'Boş Danışman', iban: IBAN_A, taxNo: '12' }, bosDan), 400);
  const out = ok(await put('/agent/iban', { holder: 'Boş Danışman', iban: IBAN_A, taxNo: '1234567890', taxOffice: 'Kadıköy' }, bosDan));
  assert.ok(out.ibanMasked.startsWith('TR••')); assert.equal(out.taxNo, '1234567890');
  const run = ok(await admin('POST', '/admin/earnings/run'));
  assert.equal(run.agents, 1); assert.equal(run.total, 216); // Deniz'in IBAN'ı yok, atlanır
  assert.equal(ok(await get('/agent/earnings', bosDan)).paid, 216);
  assert.ok(await notes(bosDan, 'Kazancınız hesabınıza aktarıldı') >= 1);
  assert.equal(ok(await admin('POST', '/admin/earnings/run')).agents, 0);
});

test('Danışman ev sahibi IBAN\'ı girer: ad eşleşmeli, ev sahibi onaylayana kadar aktarım bekler; onay kodu doğrulanır (Ö4)', async () => {
  const file = (n: string) => newFile(n, '05320007801', '05320007802', 'Ev Sahibi Iban');
  ok(await post('/agent/files', file('Iban Sok. 1/1'), T.deniz), 201);
  const { id: fid, lease } = (await db.query(`SELECT f.id, l.id AS lease FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE p.title='Iban Sok. 1/1'`)).rows[0];
  errCode(await post(`/agent/files/${fid}/landlord-iban`, { holder: 'Başka Kişi', iban: IBAN_B }, T.deniz), 422, 'iban_holder_mismatch');
  errCode(await post(`/agent/files/${fid}/landlord-iban`, { holder: 'Ev Sahibi Iban', iban: 'TR12' }, T.deniz), 422, 'invalid_iban');
  errCode(await post(`/agent/files/${fid}/landlord-iban`, { holder: 'Ev Sahibi Iban', iban: IBAN_B }, T.burak), 403);
  const r = ok(await post(`/agent/files/${fid}/landlord-iban`, { holder: 'ev sahibi ıban', iban: IBAN_B }, T.deniz));
  assert.equal(r.status, 'awaiting_landlord_confirmation');
  const acct = (await db.query(`SELECT a.verified, a.entered_by FROM landlord_accounts a JOIN users u ON u.id=a.user_id WHERE u.phone='05320007802'`)).rows[0];
  assert.equal(acct.verified, false); assert.ok(acct.entered_by);
  const ll = await login('05320007802');
  assert.equal(await notes(ll.token, 'IBAN onayınızı bekliyor'), 1);
  // aktarım bekler
  const pid = (await db.query(`INSERT INTO payments(lease_id,period,rent,fee,tax,total,due_date,status,paid_at) VALUES ($1,'2027-01',2000000,60000,12000,2072000,'2027-01-07','paid',now()) RETURNING id`, [lease])).rows[0].id;
  await db.query(`INSERT INTO payouts(payment_id,lease_id,landlord_id,amount,status,period,due_by) SELECT $1,$2,l.landlord_id,2000000,'scheduled','2027-01','2026-12-01' FROM leases l WHERE l.id=$2`, [pid, lease]);
  const held = (await admin('POST', '/admin/payouts/run')).json.sent;
  const list = ok(await get('/landlord/payouts', ll.token));
  assert.equal(list[0].label, 'IBAN onayı bekleniyor');
  errCode(await post('/landlord/account/confirm', { code: '000000' }, ll.token), 401, 'code_invalid');
  errCode(await post('/landlord/account/confirm', { code: '123456' }, T.burak), 403); // kiracı rolü
  ok(await post('/landlord/account/confirm', { code: '123456' }, ll.token));
  assert.equal(ok(await get('/landlord/payouts', ll.token))[0].label, 'Yolda');
  assert.equal((await admin('POST', '/admin/payouts/run')).json.sent, held + 1);
  assert.equal(ok(await get('/landlord/payouts', ll.token))[0].label, 'Aktarıldı');
});

test('Aktarım başarısız: yönetim işaretler, ev sahibine IBAN düzeltme çağrısı gider, IBAN doğrulanınca yeniden planlanır (Ö6)', async () => {
  const caf = (await db.query(`SELECT po.id FROM payouts po JOIN leases l ON l.id=po.lease_id JOIN properties p ON p.id=l.property_id WHERE p.title='Caferağa Mah. 12/3' AND po.status='scheduled'`)).rows[0].id;
  errCode(await admin('POST', `/admin/payouts/${caf}/fail`, { reason: 'x' }), 400);
  ok(await admin('POST', `/admin/payouts/${caf}/fail`, { reason: 'hesap kapalı' }));
  const f = ok(await get('/landlord/payouts', T.mehmet)).find((x: any) => x.id === caf);
  assert.equal(f.status, 'failed'); assert.equal(f.label, 'Aktarılamadı'); assert.ok(f.desc.includes('IBAN'));
  assert.equal(await notes(T.mehmet, 'Aktarım yapılamadı'), 1);
  const paid = (await db.query(`SELECT po.id FROM payouts po WHERE po.status='paid' LIMIT 1`)).rows[0].id;
  errCode(await admin('POST', `/admin/payouts/${paid}/fail`, { reason: 'deneme' }), 409, 'already_paid');
  ok(await post('/landlord/account/confirm', { code: '123456' }, T.mehmet));
  const r = ok(await get('/landlord/payouts', T.mehmet)).find((x: any) => x.id === caf);
  assert.equal(r.status, 'scheduled'); assert.ok(r.dueBy >= '2026-12-03');
});
