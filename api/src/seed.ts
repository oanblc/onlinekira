import { ensureDefaults } from './services/settings.ts';
import type { DB, Q } from './db/pool.ts';
import { many, one, tx } from './db/pool.ts';
import { breakdown } from './lib/money.ts';
import { addBusinessDays, dueDateFor, periodsBetween, addDays } from './lib/dates.ts';
import { makeTrIban } from './lib/iban.ts';
import { maskIban } from './lib/iban.ts';
import { activateLease, ensureHandover, syncSteps } from './services/files.ts';
import { defaultClauses } from './services/files.ts';

type Row = Record<string, any>;
async function ins(c: Q, table: string, o: Row): Promise<any> {
  const keys = Object.keys(o);
  const vals = keys.map((k) => (o[k] !== null && typeof o[k] === 'object' && !(o[k] instanceof Date) && k !== 'roles' ? JSON.stringify(o[k]) : o[k]));
  const r = await c.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, vals);
  return r.rows[0];
}
const K = (n: number) => Math.round(n * 100);

export const DEMO_USERS = {
  elif: '05320000021', mehmet: '05320000047', deniz: '05320000142', burak: '05320000088',
  bosKiraci: '05320009991', bosEvSahibi: '05320009992', bosDanisman: '05320009993',
};
export const DEMO_TOKENS = { linkOk: 'demo-link-gecerli', linkExpired: 'demo-link-suresi-doldu', inviteExpired: 'DAVET-SURESI-DOLDU', inviteOther: 'DAVET-BANA-AIT-DEGIL', inviteBostanci: 'DAVET-BOSTANCI', inviteGoztepeTenant: 'DAVET-GOZTEPE-K', inviteGoztepeLandlord: 'DAVET-GOZTEPE-E' };

export async function seed(db: DB) {
  await tx(db, async (c) => {
    const tables = (await many<any>(c, `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'migrations'`)).map((t) => t.tablename);
    await c.query(`TRUNCATE ${tables.join(',')} RESTART IDENTITY CASCADE`);
    await c.query('ALTER SEQUENCE receipt_seq RESTART WITH 389; ALTER SEQUENCE file_no_seq RESTART WITH 148; ALTER SEQUENCE support_seq RESTART WITH 1001');

    const user = async (name: string, phone: string, roles: string[], extra: Row = {}) => {
      const u = await ins(c, 'users', { name, phone, roles, verified: true, tc_masked: '•••••••••' + phone.slice(-2), ...extra });
      await ins(c, 'notification_prefs', { user_id: u.id });
      return u;
    };
    const elif = await user('Elif Kaya', DEMO_USERS.elif, ['tenant', 'landlord'], { email: 'elif.kaya@example.com', created_at: '2026-02-20T10:00:00+03:00' });
    const mehmet = await user('Mehmet Yılmaz', DEMO_USERS.mehmet, ['landlord', 'agent'], { created_at: '2026-02-18T10:00:00+03:00' });
    const deniz = await user('Deniz Aksoy', DEMO_USERS.deniz, ['agent'], { created_at: '2026-01-10T10:00:00+03:00' });
    const burak = await user('Burak Arslan', DEMO_USERS.burak, ['tenant'], { created_at: '2026-02-22T10:00:00+03:00' });
    await user('Boş Kiracı', DEMO_USERS.bosKiraci, ['tenant']);
    await user('Boş Ev Sahibi', DEMO_USERS.bosEvSahibi, ['landlord']);
    const bosDan = await user('Boş Danışman', DEMO_USERS.bosDanisman, ['agent']);
    const zeynep = await user('Zeynep Aydın', '05320001001', ['tenant']);
    const kemal = await user('Kemal Sarı', '05320001002', ['landlord']);
    const can = await user('Can Ertürk', '05320001003', ['tenant']);
    const nilufer = await user('Nilüfer Koç', '05320001004', ['landlord']);
    const ece = await user('Ece Polat', '05320001005', ['tenant']);
    const hakan = await user('Hakan Işık', '05320001006', ['landlord']);
    const kerem = await user('Kerem Sönmez', '05320001007', ['landlord']);

    await ins(c, 'agents', { user_id: deniz.id, office: 'Aksoy Gayrimenkul Danışmanlık', license: '34-0142', city: 'İstanbul', status: 'approved', rating: 4.9, applied_at: '2026-01-10T10:00:00+03:00', decided_at: '2026-01-12T10:00:00+03:00' });
    await ins(c, 'agents', { user_id: mehmet.id, office: 'Yılmaz Gayrimenkul Danışmanlık', license: '34-0555', city: 'İstanbul', status: 'approved', rating: 4.8, applied_at: '2026-02-19T10:00:00+03:00', decided_at: '2026-02-20T10:00:00+03:00' });
    await ins(c, 'agents', { user_id: bosDan.id, office: 'Demo Danışmanlık', license: '34-0777', city: 'İstanbul', status: 'approved', rating: null });

    // kartlar
    await ins(c, 'cards', { user_id: elif.id, last4: '4821', exp: '08/28', brand: 'Visa', holder: 'ELIF KAYA', is_default: true });
    await ins(c, 'cards', { user_id: elif.id, last4: '1190', exp: '03/27', brand: 'Mastercard', holder: 'ELIF KAYA', is_default: false });
    await ins(c, 'cards', { user_id: burak.id, last4: '7305', exp: '08/27', brand: 'Visa', holder: 'BURAK ARSLAN', is_default: true });

    // IBAN (…4821 66)
    const mehmetIban = makeTrIban('00062' + '0' + '0000000000482166');
    await ins(c, 'landlord_accounts', { user_id: mehmet.id, holder: 'Mehmet Yılmaz', iban: mehmetIban, verified: true });
    const ibanMasked = maskIban(mehmetIban);

    // mülkler
    const prop = (owner: any, title: string, district: string, rent: number, dep: number, payDay: number, image: string, extra: Row = {}) =>
      ins(c, 'properties', { owner_id: owner.id, title, district, type: 'Konut', rent: K(rent), deposit: K(dep), pay_day: payDay, rooms: '3+1', image, ...extra });
    const moda = await prop(mehmet, 'Moda Cad. 24/6', 'Kadıköy', 18000, 36000, 7, 'E_bina_1.jpg', { floor: '3', created_at: '2026-02-18T11:00:00+03:00' });
    const cafe = await prop(mehmet, 'Caferağa Mah. 12/3', 'Kadıköy', 22500, 45000, 1, 'E_bina_2.jpg', { floor: '2', created_at: '2026-02-18T11:05:00+03:00' });
    const bost = await prop(mehmet, 'Bostancı Mah. 7/9', 'Kadıköy', 15000, 30000, 5, 'E_bina_3.jpg', { rooms: '2+1', created_at: '2026-11-20T11:05:00+03:00' });
    const bostK = await prop(kemal, 'Bostancı Mah. 9/4', 'Kadıköy', 16000, 32000, 5, 'E_bina_3.jpg');
    const goz = await prop(nilufer, 'Göztepe Mah. 31/2', 'Kadıköy', 14000, 28000, 10, 'app-bina-4.jpg');
    const fener = await prop(hakan, 'Fenerbahçe Mah. 5/14', 'Kadıköy', 21000, 42000, 5, 'app-bina-5.jpg');
    const bagdat = await prop(kerem, 'Bağdat Cad. 118/4', 'Kadıköy', 30000, 60000, 3, 'app-bina-6.jpg');

    // kiralamalar
    const lease = async (p: any, tenant: any | null, landlord: any, agent: any | null, rent: number, payDay: number, start: string, end: string, extra: Row = {}) => {
      const bd = breakdown(K(rent));
      return ins(c, 'leases', { property_id: p.id, landlord_id: landlord.id, tenant_id: tenant?.id ?? null, agent_id: agent?.id ?? null, rent: bd.rent, fee: bd.fee, tax: bd.tax, total: bd.total, pay_day: payDay, start_date: start, end_date: end, deposit_amount: p.deposit, ...extra });
    };
    const lModa = await lease(moda, elif, mehmet, deniz, 18000, 7, '2026-03-01', '2027-02-28', {
      status: 'active', contract_status: 'verified', contract_file_name: 'Kira sözleşmesi.pdf', contract_pages: 6, contract_version: 1, contract_verified_at: '2026-03-02T12:00:00+03:00',
      docs_requested: true, contract_note: 'Yüklediğiniz dosyada sözleşmenin yalnızca ilk iki sayfası yer alıyor. İnceleme için imza sayfası dahil tüm sayfaların görülmesi gerekiyor.',
      deposit_status: 'received', deposit_received_at: '2026-03-01', deposit_recorded_at: '2026-02-24', deposit_receipt_uploaded_at: '2026-03-02', deposit_method: 'Banka havalesi', deposit_reference: 'HVL-2026-0301-4417', created_at: '2026-02-20T12:00:00+03:00',
    });
    const lCafe = await lease(cafe, burak, mehmet, deniz, 22500, 1, '2026-03-01', '2027-02-28', {
      status: 'active', contract_status: 'verified', contract_file_name: 'Kira-sozlesmesi.pdf', contract_pages: 6, contract_version: 1, contract_verified_at: '2026-03-02T12:00:00+03:00',
      deposit_status: 'received', deposit_received_at: '2026-03-01', deposit_recorded_at: '2026-02-26', deposit_receipt_uploaded_at: '2026-03-02', deposit_method: 'Banka havalesi', deposit_reference: 'HVL-2026-0301-5532', created_at: '2026-02-22T12:00:00+03:00',
    });
    const lBost = await lease(bost, null, mehmet, null, 15000, 5, '2026-12-01', '2027-11-30', { status: 'in_review', contract_status: 'in_review', contract_file_name: 'Kira-sozlesmesi.pdf', contract_pages: 5, contract_version: 1 });
    const lBostK = await lease(bostK, zeynep, kemal, deniz, 16000, 5, '2027-01-01', '2027-12-31', { status: 'draft', deposit_status: 'received', deposit_received_at: '2026-11-30', deposit_recorded_at: '2026-11-30', deposit_receipt_uploaded_at: '2026-11-30', deposit_method: 'Banka havalesi', deposit_reference: 'HVL-2026-1130-1201' });
    const lGoz = await lease(goz, can, nilufer, deniz, 14000, 10, '2027-01-01', '2027-12-31', { status: 'draft' });
    const lFener = await lease(fener, ece, hakan, deniz, 21000, 5, '2026-12-01', '2027-11-30', { status: 'draft', deposit_status: 'received', deposit_received_at: '2026-11-25', deposit_recorded_at: '2026-11-25', deposit_receipt_uploaded_at: '2026-11-25', deposit_method: 'Banka havalesi', deposit_reference: 'HVL-2026-1125-0911' });
    await lease(bagdat, null, kerem, null, 30000, 3, '2026-12-01', '2027-11-30', { status: 'draft' });

    // ödemeler (Moda & Caferağa)
    const modaPaid: Record<string, [string, string]> = {
      '2026-03': ['2026-03-06T10:41:00+03:00', 'ANH-4821-0380'], '2026-04': ['2026-04-07T09:12:00+03:00', 'ANH-4821-0381'], '2026-05': ['2026-05-07T14:03:00+03:00', 'ANH-4821-0382'],
      '2026-06': ['2026-06-07T11:25:00+03:00', 'ANH-4821-0383'], '2026-07': ['2026-07-08T10:02:00+03:00', 'ANH-4821-0384'], '2026-08': ['2026-08-07T08:47:00+03:00', 'ANH-4821-0385'],
      '2026-09': ['2026-09-07T12:30:00+03:00', 'ANH-4821-0386'], '2026-10': ['2026-10-06T09:55:00+03:00', 'ANH-4821-0387'], '2026-11': ['2026-11-05T11:08:00+03:00', 'ANH-4821-0388'],
    };
    const sentOverride: Record<string, string> = { 'M-2026-10': '2026-10-08', 'M-2026-11': '2026-11-08', 'C-2026-10': '2026-10-08', 'C-2026-11': '2026-11-09' };
    const payRow = (l: any, p: string, status: string, extra: Row = {}) => ({ lease_id: l.id, period: p, rent: l.rent, fee: l.fee, tax: l.tax, total: l.total, due_date: dueDateFor(p, l.pay_day), status, ...extra });
    for (const p of periodsBetween('2026-03-01', '2027-02-28')) {
      // Moda
      const paid = modaPaid[p];
      if (paid) {
        const pay = await ins(c, 'payments', payRow(lModa, p, 'paid', { paid_at: paid[0], card_last4: '4821', receipt_no: paid[1] }));
        const sent = sentOverride[`M-${p}`] ?? addBusinessDays(paid[0].slice(0, 10), 3);
        await ins(c, 'payouts', { payment_id: pay.id, lease_id: lModa.id, landlord_id: mehmet.id, amount: lModa.rent, status: 'paid', period: p, due_by: addBusinessDays(paid[0].slice(0, 10), 3), sent_at: sent, iban_masked: ibanMasked });
        if (p === '2026-10') await ins(c, 'payments', payRow(lModa, p, 'refunded', { kind: 'duplicate', due_date: '2026-10-07', paid_at: '2026-10-09T10:20:00+03:00', card_last4: '4821', receipt_no: 'ANH-4821-0379', refunded_at: '2026-10-12T10:00:00+03:00', refund_note: 'Mükerrer çekim kartınıza iade edildi.' }));
      } else await ins(c, 'payments', payRow(lModa, p, p === '2026-12' ? 'due' : 'upcoming'));
      // Caferağa
      const cPaid = p <= '2026-11' ? `${p}-0${p === '2026-03' ? 1 : 1}T10:${10 + Number(p.slice(5))}:00+03:00` : p === '2026-12' ? '2026-12-01T10:12:00+03:00' : null;
      if (cPaid) {
        const pay = await ins(c, 'payments', payRow(lCafe, p, 'paid', { paid_at: cPaid, card_last4: '7305', receipt_no: `ANH-7305-${String(100 + Number(p.slice(5)) + (p.startsWith('2027') ? 12 : 0)).padStart(4, '0')}` }));
        const due = addBusinessDays(cPaid.slice(0, 10), 3);
        const isDec = p === '2026-12';
        await ins(c, 'payouts', { payment_id: pay.id, lease_id: lCafe.id, landlord_id: mehmet.id, amount: lCafe.rent, status: isDec ? 'scheduled' : 'paid', period: p, due_by: due, sent_at: isDec ? null : (sentOverride[`C-${p}`] ?? due), iban_masked: ibanMasked });
      } else await ins(c, 'payments', payRow(lCafe, p, 'upcoming'));
    }
    const decModa = await one<any>(c, `SELECT id FROM payments WHERE lease_id=$1 AND period='2026-12' AND kind='rent'`, [lModa.id]);
    await ins(c, 'payment_links', { token: 'demo-link-gecerli', payment_id: decModa.id, created_by: mehmet.id, expires_at: '2026-12-05T12:00:00+03:00' });
    await ins(c, 'payment_links', { token: 'demo-link-suresi-doldu', payment_id: decModa.id, created_by: mehmet.id, expires_at: '2026-11-30T12:00:00+03:00' });

    // demirbaşlar
    const inv = async (p: any, items: [string, string, string, string, string | null, Row[]][]) => {
      for (const [i, [name, detail, status, image, notes, specs]] of items.entries()) await ins(c, 'inventory_items', { property_id: p.id, name, detail, status, image, notes, specs, sort: i });
    };
    await inv(moda, [
      ['Kombi', 'Termo Plus · TP-24', 'Çalışıyor', 'A1_kombi.jpg', null, [{ label: 'Marka', value: 'Termo Plus' }, { label: 'Model', value: 'TP-24 Kondens' }, { label: 'Seri no', value: 'TP24-004817' }]],
      ['Klima (salon)', 'Serin · S12', 'Çalışıyor', 'A2_klima.jpg', null, [{ label: 'Marka', value: 'Serin' }, { label: 'Model', value: 'S12' }]],
      ['Buzdolabı', 'Soğutan · NF-480', 'Çalışıyor', 'A3_buzdolabi.jpg', null, [{ label: 'Marka', value: 'Soğutan' }, { label: 'Model', value: 'NF-480' }]],
      ['Çamaşır makinesi', 'Yıkar · Y9', 'Çalışıyor', 'A4_camasir_makinesi.jpg', 'Kapak contasında hafif sertleşme var.', [{ label: 'Marka', value: 'Yıkar' }, { label: 'Model', value: 'Y9' }]],
      ['Mutfak dolabı', 'Yerleşik modüller', 'Hafif iz', 'A5_mutfak_dolabi.jpg', 'Alt dolap kapağında hafif iz.', []],
      ['Anahtar takımı', '3 anahtar', 'Teslim edildi', 'A6_anahtar_takimi.jpg', null, []],
    ]);
    await inv(cafe, [
      ['Kombi', 'Termo Plus · TP-28', 'Çalışıyor', 'A1_kombi.jpg', null, []], ['Klima (salon)', 'Serin · S18', 'Çalışıyor', 'A2_klima.jpg', null, []], ['Buzdolabı', 'Soğutan · NF-520', 'Çalışıyor', 'A3_buzdolabi.jpg', null, []],
    ]);

    // teslim tutanağı (Moda) + karşılaştırma fotoğrafları
    const hMod = await ensureHandover(c, lModa.id, '2026-12-02');
    await c.query(`UPDATE handover_rooms SET note='Duvarlar ve zemin temiz, 2 pencere sağlam.', done=true WHERE handover_id=$1 AND key='salon'`, [hMod.id]);
    await c.query(`UPDATE handover_rooms SET note='Dolap kapaklarında hafif çizik.', condition='note' WHERE handover_id=$1 AND key='yatak-odasi'`, [hMod.id]);
    const ph = (key: string, image: string, taken: string, phase = 'entry', note: string | null = null) => ins(c, 'handover_photos', { handover_id: hMod.id, room_key: key, phase, image, note, taken_at: taken, lat: 40.9867, lng: 29.0272, created_by: deniz.id });
    for (let i = 0; i < 5; i++) await ph('salon', 'B_salon.jpg', `2026-12-02T14:${10 + i}:00+03:00`);
    await ph('salon', 'C_parke_giris.jpg', '2026-03-01T15:00:00+03:00', 'entry', 'Salon · Parke zemin|');
    await ph('salon', 'C_parke_cikis.jpg', '2027-02-28T15:00:00+03:00', 'exit', 'Salon · Parke zemin|Çıkış fotoğraflarında parkede giriş kaydına göre görünür bir fark işaretlenmiş.');
    for (let i = 0; i < 2; i++) await ph('mutfak', 'B_mutfak.jpg', `2026-12-02T14:${20 + i}:00+03:00`);
    await ph('mutfak', 'C_tezgah_giris.jpg', '2026-03-01T15:10:00+03:00', 'entry', 'Mutfak · Tezgah|');
    await ph('mutfak', 'C_tezgah_cikis.jpg', '2027-02-28T15:10:00+03:00', 'exit', 'Mutfak · Tezgah|Çıkış fotoğraflarında tezgahta giriş kaydına göre görünür bir fark işaretlenmiş.');
    // Bostancı (Kemal) ve Fenerbahçe için tutanak onaylı
    for (const l of [lBostK, lFener]) {
      const h = await ensureHandover(c, l.id, l.start_date);
      await c.query(`UPDATE handovers SET status='approved', signed_by_tenant=true, signed_by_landlord=true, finished_at='2026-11-26T12:00:00+03:00', meters=$2 WHERE id=$1`, [h.id, JSON.stringify([{ kind: 'Elektrik', value: '18742' }, { kind: 'Su', value: '412' }, { kind: 'Doğalgaz', value: '1286' }])]);
      await c.query('UPDATE handover_rooms SET done=true WHERE handover_id=$1', [h.id]);
      await ins(c, 'handover_photos', { handover_id: h.id, room_key: 'salon', image: 'B_salon.jpg', taken_at: '2026-11-26T11:00:00+03:00' });
    }
    await ensureHandover(c, lGoz.id, lGoz.start_date);

    // arıza talepleri
    const tk = async (l: any, by: any, title: string, category: string, status: string, at: string, desc: string, photos: string[]) =>
      ins(c, 'tickets', { lease_id: l.id, title, description: desc, category, status, created_by: by.id, photos, created_at: at });
    const ev = (t: any, u: any, kind: string, title: string | null, bodyText: string, at: string) => ins(c, 'ticket_events', { ticket_id: t.id, user_id: u?.id ?? null, kind, title, body: bodyText, created_at: at });
    const t1 = await tk(lModa, elif, 'Kombi basıncı düşüyor', 'Isıtma', 'open', '2026-11-28T18:20:00+03:00', 'Kombinin basınç göstergesi birkaç gündür 0,5 barın altına düşüyor. Isıtma bu yüzden aralıklı çalışıyor.', ['C_kombi_basinc.jpg']);
    await ev(t1, elif, 'created', 'Talep açıldı', '', '2026-11-28T18:20:00+03:00');
    await ev(t1, mehmet, 'seen', 'Ev sahibi gördü', '', '2026-11-28T21:05:00+03:00');
    await ev(t1, mehmet, 'scheduled', 'Servis planlandı', '4 Aralık, 10:00 – 12:00', '2026-11-29T09:40:00+03:00');
    await ev(t1, mehmet, 'comment', 'Yanıt', 'Servis firmasıyla görüştüm. 4 Aralık sabahı kombiye bakılacak.', '2026-11-29T09:45:00+03:00');
    await ev(t1, elif, 'comment', 'Yanıt', 'Teşekkürler, o saatte evde olacağım.', '2026-11-29T10:10:00+03:00');
    const t2 = await tk(lModa, elif, 'Mutfak musluğu damlatıyor', 'Tesisat', 'open', '2026-11-21T19:00:00+03:00', 'Mutfak musluğu kapalıyken de damlatıyor, altına kap koymak zorunda kalıyorum.', ['C_damlatan_musluk.jpg']);
    await ev(t2, elif, 'created', 'Talep açıldı', '', '2026-11-21T19:00:00+03:00');
    const t3 = await tk(lModa, elif, 'Salon kliması çalışmıyor', 'Isıtma ve soğutma', 'resolved', '2026-07-14T13:00:00+03:00', 'Salon kliması açılmıyor, uzaktan kumandaya yanıt vermiyor.', ['C_klima.jpg']);
    await ev(t3, elif, 'created', 'Talep açıldı', '', '2026-07-14T13:00:00+03:00');
    await ev(t3, mehmet, 'seen', 'Ev sahibi gördü', '', '2026-07-14T15:00:00+03:00');
    await ev(t3, mehmet, 'status', 'Çözüldü olarak işaretlendi', '', '2026-07-16T11:00:00+03:00');
    const t4 = await tk(lCafe, burak, 'Musluk damlatıyor', 'Tesisat', 'open', '2026-11-28T10:00:00+03:00', 'Mutfak musluğu sürekli damlatıyor, fotoğrafı ekledim.', ['C_damlatan_musluk.jpg']);
    await ev(t4, burak, 'created', 'Talep açıldı', '', '2026-11-28T10:00:00+03:00');
    await ev(t4, mehmet, 'comment', 'Yanıt', 'Tesisatçıya haber verdim, bu hafta uğrayacak.', '2026-11-28T12:00:00+03:00');
    const t5 = await tk(lCafe, burak, 'Kombi basıncı', 'Isıtma', 'in_progress', '2026-11-20T09:00:00+03:00', 'Kombinin su basıncı düşük görünüyor, fotoğrafı ekledim.', ['C_kombi_basinc.jpg']);
    await ev(t5, burak, 'created', 'Talep açıldı', '', '2026-11-20T09:00:00+03:00');
    await ev(t5, mehmet, 'seen', 'Ev sahibi gördü', '', '2026-11-20T11:00:00+03:00');
    await ev(t5, mehmet, 'scheduled', 'Servis planlandı', '25 Kasım, 14:00', '2026-11-21T09:00:00+03:00');

    // mesajlar
    const msg = (l: any, thread: string, sender: any | null, text: string, at: string, read: boolean) => ins(c, 'messages', { lease_id: l.id, thread, sender_id: sender?.id ?? null, body: text, created_at: at, read });
    await msg(lModa, 'party', elif, 'Merhaba Mehmet Bey, kombi için talep açtım.', '2026-11-28T18:25:00+03:00', true);
    await msg(lModa, 'party', mehmet, 'Merhaba Elif Hanım, gördüm. Servisi arıyorum.', '2026-11-28T21:10:00+03:00', true);
    await msg(lModa, 'party', mehmet, 'Merhaba Elif Hanım, klima bakımı için servis firmasını arıyorum.', '2026-12-02T13:50:00+03:00', false);
    await msg(lModa, 'party', mehmet, 'Salon klimasının fotoğrafını gönderdim.', '2026-12-02T14:20:00+03:00', false);
    await msg(lModa, 'support', null, 'Kasım dekontunuz dosyanıza eklendi.', '2026-12-01T10:00:00+03:00', true);
    await msg(lCafe, 'party', burak, 'Merhaba, Aralık kirasını ödedim.', '2026-12-01T10:15:00+03:00', true);
    await msg(lCafe, 'party', mehmet, 'Teşekkürler Burak Bey.', '2026-12-01T11:00:00+03:00', false);

    // kira artışı
    await ins(c, 'rent_increases', { lease_id: lModa.id, current_rent: lModa.rent, proposed_rent: K(23040), effective: '2027-03-01', legal_cap_percent: 28, status: 'proposed', created_at: '2026-11-04T10:00:00+03:00' });

    // bildirimler
    const nt = (u: any, title: string, text: string, kind: string, category: string, link: string | null, at: string, read: boolean) => ins(c, 'notifications', { user_id: u.id, title, body: text, kind, category, link, created_at: at, read });
    await nt(elif, 'Ödeme gününüz yaklaşıyor', 'Aralık kirası için son ödeme günü 7 Aralık.', 'payment', 'Ödemeler', 'M22', '2026-12-02T08:00:00+03:00', false);
    await nt(elif, 'Mehmet Yılmaz mesaj gönderdi', 'Salon klimasının fotoğrafını gönderdim.', 'message', 'Mesajlar', 'M38', '2026-12-02T14:20:00+03:00', false);
    await nt(elif, 'Yeni cihazdan giriş yapıldı', 'Hesabınıza yeni bir cihazdan giriş yapıldı. Siz değilseniz şifrenizi yenileyin.', 'security', 'Güvenlik', 'M16', '2026-11-30T20:00:00+03:00', false);
    await nt(elif, 'Kombi servisi planlandı', 'Servis 4 Aralık, 10:00 – 12:00 için planlandı.', 'ticket', 'Dosya', 'M37', '2026-11-29T09:40:00+03:00', true);
    await nt(elif, 'Kasım kirası ev sahibine aktarıldı', '18.000,00 ₺ Mehmet Yılmaz’ın hesabına ulaştı.', 'payment', 'Ödemeler', 'M26', '2026-11-08T09:00:00+03:00', true);
    await nt(elif, 'Kira artışı bildirimi', 'Ev sahibiniz yeni dönem için bir kira tutarı önerdi.', 'increase', 'Dosya', 'M40', '2026-11-04T10:00:00+03:00', true);
    await nt(elif, 'Depozito kaydı oluşturuldu', '36.000,00 ₺ tutarındaki depozitonuz dosyanıza kaydedildi.', 'file', 'Dosya', 'M30', '2026-03-02T10:00:00+03:00', true);
    await nt(elif, 'Sözleşmeniz doğrulandı', 'Moda Cad. 24/6 sözleşme kaydınız doğrulandı.', 'file', 'Dosya', 'M29', '2026-03-02T12:00:00+03:00', true);
    await nt(mehmet, 'Aralık kirası ödendi', 'Caferağa Mah. 12/3 için kira ödemesi alındı. Tutar en geç 4 Aralık hesabınıza aktarılır.', 'payment', 'Ödemeler', 'M50', '2026-12-01T10:12:00+03:00', false);
    await nt(mehmet, 'Ek belge istendi', 'Moda Cad. 24/6 için ek belge istendi.', 'file', 'Dosya', 'M48', '2026-12-01T09:00:00+03:00', false);
    await nt(mehmet, 'Yeni arıza talebi', 'Elif Kaya · Moda Cad. 24/6: Mutfak musluğu damlatıyor', 'ticket', 'Dosya', 'M56', '2026-11-21T19:00:00+03:00', true);
    await nt(mehmet, 'Kasım kirası hesabınıza aktarıldı', '40.500,00 ₺ hesabınıza ulaştı.', 'payment', 'Ödemeler', 'M51', '2026-11-09T09:00:00+03:00', true);
    await nt(mehmet, 'Şartlar onaylandı', 'Elif Kaya kira şartlarını onayladı.', 'approval', 'Dosya', null, '2026-02-21T09:00:00+03:00', true);
    await nt(burak, 'Aralık kirası ödendi', '23.310,00 ₺ tutarındaki ödemeniz alındı. Dekontunuz hazır.', 'payment', 'Ödemeler', 'M26', '2026-12-01T10:12:00+03:00', true);
    await nt(burak, 'Kira şartları onayınızda', 'Deniz Aksoy Caferağa Mah. 12/3 için kira şartlarını hazırladı. Şartları inceleyip onaylayın.', 'approval', 'Dosya', 'M72', '2026-11-28T10:00:00+03:00', false);
    await nt(deniz, 'Kiracı şartları onaylamadı', 'DSY-2026-0143: Burak Arslan Caferağa Mah. 12/3 şartlarını henüz onaylamadı.', 'approval', 'Dosya', 'A08', '2026-12-01T09:00:00+03:00', false);
    await nt(deniz, 'Ev sahibi taslağı okuyor', 'DSY-2026-0144: Kemal Sarı sözleşme taslağını görüntüledi.', 'approval', 'Dosya', 'A08', '2026-12-01T15:00:00+03:00', false);
    await nt(deniz, 'Moda Cad. 24/6 teslim günü', 'Bugün 14:00’te Elif Kaya ve Mehmet Yılmaz ile teslim tutanağı hazırlayacaksınız.', 'file', 'Dosya', 'A03', '2026-12-02T07:30:00+03:00', false);
    await nt(deniz, 'Dosya tamamlandı', 'DSY-2026-0146 · Fenerbahçe Mah. 5/14 tamamlandı.', 'file', 'Dosya', 'A16', '2026-11-27T16:00:00+03:00', true);

    // danışman dosyaları
    const mkFile = async (no: string, l: any, p: any, stage: string, landlord: any, tenant: any, extra: Row = {}) => {
      const f = await ins(c, 'agent_files', { file_no: `DSY-2026-${no}`, agent_id: deniz.id, lease_id: l.id, stage, landlord_name: landlord.name, landlord_phone: landlord.phone, tenant_name: tenant.name, tenant_phone: tenant.phone, ...extra });
      return f;
    };
    const ap = (f: any, step: string, party: string, u: any, status: string, at: string | null, reason: string | null = null) =>
      ins(c, 'approvals', { file_id: f.id, step, party, phone: u.phone, user_id: u.id, status, decided_at: status === 'pending' ? null : at, reason, created_at: at ?? '2026-11-28T10:00:00+03:00' });
    const fMod = await mkFile('0142', lModa, moda, 'handover', mehmet, elif, { created_at: '2026-02-20T09:00:00+03:00' });
    await ap(fMod, 'terms', 'tenant', elif, 'approved', '2026-02-21T09:00:00+03:00'); await ap(fMod, 'terms', 'landlord', mehmet, 'approved', '2026-02-21T10:00:00+03:00');
    const fCaf = await mkFile('0143', lCafe, cafe, 'terms', mehmet, burak, { created_at: '2026-11-28T10:00:00+03:00' });
    await ap(fCaf, 'terms', 'tenant', burak, 'pending', null); await ap(fCaf, 'terms', 'landlord', mehmet, 'approved', '2026-11-28T11:00:00+03:00');
    const fBos = await mkFile('0144', lBostK, bostK, 'draft', kemal, zeynep, { created_at: '2026-11-20T09:00:00+03:00', draft_sent_at: '2026-12-01T12:00:00+03:00' });
    for (const st of ['terms', 'handover']) { await ap(fBos, st, 'tenant', zeynep, 'approved', '2026-11-26T13:00:00+03:00'); await ap(fBos, st, 'landlord', kemal, 'approved', '2026-11-26T14:00:00+03:00'); }
    await ap(fBos, 'draft', 'tenant', zeynep, 'approved', '2026-12-01T13:00:00+03:00'); await ap(fBos, 'draft', 'landlord', kemal, 'pending', null);
    const fGoz = await mkFile('0145', lGoz, goz, 'invited', nilufer, can, { created_at: '2026-12-01T09:00:00+03:00' });
    await ap(fGoz, 'terms', 'tenant', can, 'pending', null); await ap(fGoz, 'terms', 'landlord', nilufer, 'pending', null);
    const fFen = await mkFile('0146', lFener, fener, 'done', hakan, ece, { created_at: '2026-11-18T09:00:00+03:00', completed_at: '2026-11-27T16:00:00+03:00', draft_sent_at: '2026-11-26T15:00:00+03:00' });
    for (const st of ['terms', 'handover', 'draft']) { await ap(fFen, st, 'tenant', ece, 'approved', '2026-11-26T13:00:00+03:00'); await ap(fFen, st, 'landlord', hakan, 'approved', '2026-11-26T14:00:00+03:00'); }
    await ins(c, 'documents', { file_id: fFen.id, lease_id: lFener.id, kind: 'egov_barcode', value: '1234567890123456', created_by: hakan.id, created_at: '2026-11-27T10:00:00+03:00' });
    for (const f of [fMod, fCaf, fBos, fGoz, fFen]) await syncSteps(c, f.id);
    await c.query('UPDATE file_steps SET at=$2 WHERE file_id=$1 AND status=$3', [fFen.id, '2026-11-27T16:00:00+03:00', 'done']);
    await activateLease(c, lFener.id);
    await c.query(`UPDATE payments SET status='upcoming' WHERE lease_id=$1`, [lFener.id]);

    // davetler
    const invite = (code: string, p: any, l: any | null, f: any | null, inviter: any, role: string, name: string, phone: string, sent: string, status = 'pending') =>
      ins(c, 'invites', { code, property_id: p.id, lease_id: l?.id ?? null, file_id: f?.id ?? null, inviter_id: inviter.id, role, name, phone, status, sent_at: sent });
    await invite('DAVET-SURESI-DOLDU', cafe, null, null, mehmet, 'tenant', 'Selin Demir', '05320000299', '2026-11-18');
    await invite('DAVET-BANA-AIT-DEGIL', bagdat, null, null, kerem, 'tenant', 'Davetli Kişi', '05320000058', '2026-12-01');
    await invite('DAVET-BOSTANCI', bost, lBost, null, mehmet, 'tenant', 'Yeni Kiracı', '05320000099', '2026-12-01');
    await invite('DAVET-GOZTEPE-K', goz, lGoz, fGoz, deniz, 'tenant', can.name, can.phone, '2026-12-01');
    await invite('DAVET-GOZTEPE-E', goz, lGoz, fGoz, deniz, 'landlord', nilufer.name, nilufer.phone, '2026-12-01');
    // Demo: Göztepe dosyasının tarafları dışında herkesin kimliği doğrulanmış; Göztepe, ilk girişte kimlik okutmayı denemek içindir
    await c.query(`UPDATE file_members SET identity_status='verified', identity_method='demo', verified_at=demo_now() WHERE role IN ('tenant','landlord') AND lease_id<>$1`, [lGoz.id]);
    void defaultClauses; void addDays; void bosDan;
  });
  await ensureDefaults(db);
}
