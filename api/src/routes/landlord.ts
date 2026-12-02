import { setting } from '../services/settings.ts';
import { rescheduleFailedPayouts } from '../services/finance.ts';
import { snapshotTerms } from '../services/filemodel.ts';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import { role } from '../middleware.ts';
import { bad, conflict, forbidden, HttpError, notFound } from '../lib/errors.ts';
import { body, idParam, isoDate, money, query } from '../lib/validate.ts';
import { addBusinessDays, addDays, addMonths, dateLabel, dayLabel, diffDays, iso, monthName, onDay, periodLabel, today } from '../lib/dates.ts';
import { breakdown, kurus, tl, tlStr } from '../lib/money.ts';
import { PHONE_RE, normalizePhone, maskPhone } from '../lib/phone.ts';
import { maskIban, normalizeIban, validateIban } from '../lib/iban.ts';
import { config } from '../config.ts';
import { LEASE_SQL, leaseOut, leaseSummary, propertyOut, brief, agentCard, increaseLabel } from '../services/model.ts';
import { notify } from '../services/notify.ts';
import { resolveImage } from '../services/images.ts';
import { activateLease, newInviteCode, setStage } from '../services/files.ts';
import crypto from 'node:crypto';

const trNorm = (s: string) => s.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();
const BADGE = (l: any): { label: string; tone: 'ok' | 'warn' | 'info' | 'err' } => {
  if (!l) return { label: 'Kiracı yok', tone: 'info' };
  if (l.docs_requested) return { label: 'Ek belge istendi', tone: 'warn' };
  switch (l.contract_status) {
    case 'verified': return { label: 'Doğrulandı', tone: 'ok' };
    case 'uploaded': case 'in_review': return { label: 'İncelemede', tone: 'warn' };
    case 'needs_docs': return { label: 'Ek belge istendi', tone: 'warn' };
    default: return { label: 'Sözleşme yok', tone: 'info' };
  }
};

export function landlordRoutes(db: DB) {
  const r = new Hono<Env>();
  const L = role('landlord');
  /** Emlakçı modunda (kimlik kapısı açık) mülk ve dosya açmak yalnızca danışmanın işidir. */
  const selfServe = async (_c: any, next: any) => {
    if (setting('identity_gate') >= 1) throw new HttpError(403, 'agent_mode', 'Kira dosyalarını yalnızca danışmanınız açabilir. Danışmanınızla iletişime geçin.');
    await next();
  };

  async function ownedProperty(userId: string, id: string) {
    const p = await one<any>(db, 'SELECT * FROM properties WHERE id=$1', [id]);
    if (!p) throw notFound('Mülk bulunamadı.');
    if (p.owner_id !== userId) throw forbidden('Bu mülke erişim yetkiniz yok.');
    return p;
  }
  async function currentLease(propertyId: string) {
    return one<any>(db, `${LEASE_SQL} WHERE l.property_id=$1 AND l.status<>'ended' ORDER BY l.created_at DESC LIMIT 1`, [propertyId]);
  }

  // ---------- Ana sayfa / tahsilat ----------
  async function collections(userId: string, month: string) {
    const rows = await many<any>(db, `
      SELECT p.*, l.property_id, pr.title, pr.district, t.name AS t_name, po.id AS po_id, po.status AS po_status, po.due_by, po.sent_at
      FROM payments p JOIN leases l ON l.id=p.lease_id JOIN properties pr ON pr.id=l.property_id LEFT JOIN users t ON t.id=l.tenant_id LEFT JOIN payouts po ON po.payment_id=p.id
      WHERE l.landlord_id=$1 AND p.period=$2 AND p.kind='rent' AND l.status IN ('active','ended')`, [userId, month]);
    const rank: Record<string, number> = { on_the_way: 0, paid: 1, waiting: 2 };
    const items = rows.map((x) => {
      const paid = x.status === 'paid';
      const status = paid ? (x.po_status === 'sent' || x.po_status === 'paid' ? 'paid' : 'on_the_way') : 'waiting';
      const overdue = !paid && diffDays(x.due_date, today()) < 0;
      let desc = '', dueLabel = '';
      if (status === 'paid') { desc = `${onDay(iso(x.paid_at)!.slice(0, 10))} ödendi · ${onDay(x.sent_at)} ulaştı`; dueLabel = `${onDay(x.sent_at)} ulaştı`; }
      else if (status === 'on_the_way') { desc = `${x.t_name} · ${onDay(iso(x.paid_at)!.slice(0, 10))} ödendi, en geç ${onDay(x.due_by)} hesabınızda`; dueLabel = `En geç ${dayLabel(x.due_by)}`; }
      else { desc = overdue ? `${x.t_name} · Ödeme günü geçti` : `${x.t_name} · ödeme günü ${dayLabel(x.due_date)}`; dueLabel = overdue ? 'Ödeme günü geçti' : `Ödeme günü ${dayLabel(x.due_date)}`; }
      return { paymentId: x.id, propertyId: x.property_id, title: x.title, district: x.district, tenantName: x.t_name, amount: tl(x.rent), status, overdue, dueLabel, desc, dueDate: x.due_date, paidAt: iso(x.paid_at), payoutDueBy: x.due_by ?? null, sentAt: x.sent_at ?? null, payoutId: x.po_id ?? null };
    }).sort((a, b) => rank[a.status]! - rank[b.status]! || a.title.localeCompare(b.title, 'tr'));
    const expected = rows.reduce((s, x) => s + x.rent, 0);
    const paid = rows.filter((x) => x.status === 'paid').reduce((s, x) => s + x.rent, 0);
    return { month, monthLabel: periodLabel(month), expected: tl(expected), paid: tl(paid), pending: tl(expected - paid), progress: expected ? Math.round((paid / expected) * 1000) / 1000 : 0, items };
  }
  async function last3(userId: string) {
    const cur = today().slice(0, 7);
    const from = addMonths(cur, -3), to = addMonths(cur, -1);
    const row = await one<any>(db, `SELECT COALESCE(sum(amount),0) s, count(DISTINCT lease_id)::int n FROM payouts WHERE landlord_id=$1 AND period >= $2 AND period <= $3 AND status IN ('sent','paid')`, [userId, from, to]);
    const acct = await one<any>(db, 'SELECT iban FROM landlord_accounts WHERE user_id=$1', [userId]);
    return { amount: tl(row.s), rangeLabel: `${monthName(from)} - ${periodLabel(to)}`, propertyCount: row.n, ibanMasked: acct ? maskIban(acct.iban) : null };
  }
  r.get('/landlord/home', L, async (c) => {
    const u = c.get('user');
    const cur = today().slice(0, 7);
    const col = await collections(u.id, cur);
    const l3 = await last3(u.id);
    const attention: any[] = [];
    const docs = await many<any>(db, `SELECT l.id, l.property_id, pr.title FROM leases l JOIN properties pr ON pr.id=l.property_id WHERE l.landlord_id=$1 AND l.docs_requested`, [u.id]);
    for (const d of docs) attention.push({ kind: 'needs_docs', propertyId: d.property_id, text: `${d.title} için ek belge istendi.`, detail: 'Sözleşmenin tüm sayfalarını yüklediğinizde incelemeyi sürdüreceğiz.', link: 'M48' });
    const tk = await many<any>(db, `SELECT t.id, t.title, l.property_id, pr.title AS p FROM tickets t JOIN leases l ON l.id=t.lease_id JOIN properties pr ON pr.id=l.property_id WHERE l.landlord_id=$1 AND t.status='open' AND NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id=t.id AND e.user_id=$1)`, [u.id]);
    for (const t of tk) attention.push({ kind: 'ticket', propertyId: t.property_id, text: `${t.p}: yeni arıza talebi (${t.title}).`, link: 'M56' });
    const inc = await many<any>(db, `SELECT i.*, l.property_id, pr.title FROM rent_increases i JOIN leases l ON l.id=i.lease_id JOIN properties pr ON pr.id=l.property_id WHERE l.landlord_id=$1 AND i.status IN ('accepted','rejected') AND i.responded_at > now() - interval '7 days'`, [u.id]);
    for (const i of inc) attention.push({ kind: 'increase', propertyId: i.property_id, text: `${i.title}: kira artışı ${i.status === 'accepted' ? 'kabul edildi' : 'reddedildi'}.`, link: 'M55' });
    return c.json({
      month: col.monthLabel, period: cur, expected: col.expected, paid: col.paid, pending: col.pending, progress: col.progress,
      properties: col.items.map((x) => ({ id: x.propertyId, title: x.title, district: x.district, tenantName: x.tenantName, amount: x.amount, status: x.status, overdue: x.overdue, dueLabel: x.dueLabel })),
      lastThreeMonthsPayout: l3.amount, payoutRangeLabel: l3.rangeLabel, attention,
    });
  });
  r.get('/landlord/collections', L, async (c) => {
    const q = query(c, z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }));
    const month = q.month ?? today().slice(0, 7);
    const col = await collections(c.get('user').id, month);
    const next = addMonths(month, 1);
    const hasNext = !!(await one(db, `SELECT 1 FROM payments p JOIN leases l ON l.id=p.lease_id WHERE l.landlord_id=$1 AND p.period=$2`, [c.get('user').id, next]));
    const prev = addMonths(month, -1);
    const hasPrev = !!(await one(db, `SELECT 1 FROM payments p JOIN leases l ON l.id=p.lease_id WHERE l.landlord_id=$1 AND p.period=$2`, [c.get('user').id, prev]));
    return c.json({ ...col, prev: hasPrev ? prev : null, next: hasNext ? next : null, prevLabel: monthName(prev), nextLabel: monthName(next) });
  });
  const payoutOut = (x: any) => ({
    id: x.id, amount: tl(x.amount), status: x.status, label: x.status === 'failed' ? 'Aktarılamadı' : x.status === 'scheduled' ? (x.acct_ok === false ? 'IBAN onayı bekleniyor' : 'Yolda') : 'Aktarıldı', period: x.period, periodLabel: periodLabel(x.period), property: x.title, propertyId: x.property_id,
    ...(x.sent_at ? { sentAt: x.sent_at } : {}), dueBy: x.due_by, ibanMasked: x.iban_masked,
    desc: x.kind === 'deposit' ? `Depozito · ${x.status === 'scheduled' ? `en geç ${dayLabel(x.due_by)}` : x.status === 'failed' ? 'aktarılamadı, IBAN’ınızı kontrol edin' : dayLabel(x.sent_at)}` : x.status === 'failed' ? `${monthName(x.period)} kirası · aktarılamadı, IBAN’ınızı kontrol edin` : x.status === 'scheduled' ? `${monthName(x.period)} kirası · en geç ${dayLabel(x.due_by)}` : `${monthName(x.period)} kirası · ${dayLabel(x.sent_at)}`,
  });
  r.get('/landlord/payouts', L, async (c) => {
    const rows = await many<any>(db, `SELECT po.*, pr.title, l.property_id, EXISTS (SELECT 1 FROM landlord_accounts a WHERE a.user_id=po.landlord_id AND a.verified) AS acct_ok FROM payouts po JOIN leases l ON l.id=po.lease_id JOIN properties pr ON pr.id=l.property_id WHERE po.landlord_id=$1 ORDER BY po.period DESC, pr.created_at ASC`, [c.get('user').id]);
    return c.json(rows.map(payoutOut));
  });
  r.get('/landlord/payouts/summary', L, async (c) => c.json(await last3(c.get('user').id)));
  r.get('/landlord/payouts/:id/receipt', L, async (c) => {
    const x = await one<any>(db, `SELECT po.*, pr.title, l.property_id, p.receipt_no, p.total, p.paid_at FROM payouts po JOIN leases l ON l.id=po.lease_id JOIN properties pr ON pr.id=l.property_id JOIN payments p ON p.id=po.payment_id WHERE po.id=$1`, [idParam(c)]);
    if (!x) throw notFound('Aktarım bulunamadı.');
    if (x.landlord_id !== c.get('user').id) throw forbidden('Bu aktarıma erişim yetkiniz yok.');
    return c.json({ ...payoutOut(x), paymentReceiptNo: x.receipt_no, paidAt: iso(x.paid_at) });
  });

  // ---------- Mülkler ----------
  const IMGS = ['E_bina_1.jpg', 'E_bina_2.jpg', 'E_bina_3.jpg', 'app-bina-4.jpg', 'app-bina-5.jpg', 'app-bina-6.jpg'];
  r.get('/properties', L, async (c) => {
    const rows = await many<any>(db, 'SELECT * FROM properties WHERE owner_id=$1 ORDER BY created_at', [c.get('user').id]);
    const out = [];
    for (const p of rows) {
      const l = await currentLease(p.id);
      out.push({ ...propertyOut(p), tenant: l ? brief(l.tenant_id, l.t_name, l.t_phone) : null, tenantName: l?.t_name ?? null, leaseId: l?.id ?? null, leaseStatus: l?.status ?? null, contractStatus: l?.contract_status ?? 'none', badge: BADGE(l), rentLabel: `${tlStr(p.rent)} / ay` });
    }
    return c.json(out);
  });
  const propBody = z.object({
    address: z.string().trim().min(3).max(150), district: z.string().trim().min(2).max(60), type: z.string().trim().max(40).default('Konut'),
    rent: money, deposit: z.number().min(0).max(100_000_000).default(0), payDay: z.number().int().min(1).max(31), floor: z.string().max(20).optional(), rooms: z.string().max(20).optional(),
  });
  r.post('/properties', L, selfServe, async (c) => {
    const b = await body(c, propBody);
    const u = c.get('user');
    const n = (await one<any>(db, 'SELECT count(*)::int n FROM properties WHERE owner_id=$1', [u.id]))!.n;
    const row = await one<any>(db, `INSERT INTO properties(owner_id,title,district,type,rent,deposit,pay_day,floor,rooms,image) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [u.id, b.address, b.district, b.type, kurus(b.rent), kurus(b.deposit), b.payDay, b.floor ?? null, b.rooms ?? null, IMGS[n % IMGS.length]]);
    return c.json(propertyOut(row), 201);
  });
  r.get('/properties/:id', L, async (c) => {
    const p = await ownedProperty(c.get('user').id, idParam(c));
    const l = await currentLease(p.id);
    const payments = l ? await many<any>(db, `SELECT p.*, po.sent_at, po.due_by FROM payments p LEFT JOIN payouts po ON po.payment_id=p.id WHERE p.lease_id=$1 AND p.kind='rent' AND p.status='paid' ORDER BY p.period DESC LIMIT 6`, [l.id]) : [];
    const cur = l ? await one<any>(db, `SELECT * FROM payments WHERE lease_id=$1 AND kind='rent' AND period=$2`, [l.id, today().slice(0, 7)]) : null;
    return c.json({
      ...propertyOut(p), lease: l ? await leaseOut(db, l) : null, tenant: l ? brief(l.tenant_id, l.t_name, l.t_phone) : null, badge: BADGE(l),
      currentPayment: cur ? { period: cur.period, status: cur.status, dueDate: cur.due_date, amount: tl(cur.rent) } : null,
      paymentHistory: payments.map((x) => ({ paymentId: x.id, period: x.period, periodLabel: periodLabel(x.period), amount: tl(x.rent), desc: `${onDay(iso(x.paid_at)!.slice(0, 10))} ödendi${x.sent_at ? ` · ${onDay(x.sent_at)} ulaştı` : ''}` })),
      deposit: l ? { amount: tl(l.deposit_amount), status: l.deposit_status, note: 'Kiracı tarafından yatırıldı' } : null,
      docsRequested: l?.docs_requested ?? false,
    });
  });
  r.patch('/properties/:id', L, async (c) => {
    const b = await body(c, propBody.partial());
    const p = await ownedProperty(c.get('user').id, idParam(c));
    const row = await one(db, `UPDATE properties SET title=COALESCE($2,title), district=COALESCE($3,district), type=COALESCE($4,type), rent=COALESCE($5,rent), deposit=COALESCE($6,deposit), pay_day=COALESCE($7,pay_day), floor=COALESCE($8,floor), rooms=COALESCE($9,rooms) WHERE id=$1 RETURNING *`,
      [p.id, b.address ?? null, b.district ?? null, b.type ?? null, b.rent != null ? kurus(b.rent) : null, b.deposit != null ? kurus(b.deposit) : null, b.payDay ?? null, b.floor ?? null, b.rooms ?? null]);
    return c.json(propertyOut(row));
  });

  // ---------- Davet ----------
  r.post('/properties/:id/invite', L, selfServe, async (c) => {
    const b = await body(c, z.object({ name: z.string().trim().min(2).max(80), phone: z.string() }));
    const phone = normalizePhone(b.phone);
    if (!PHONE_RE.test(phone)) throw bad('Geçerli bir cep telefonu girin.', 'invalid_phone');
    const u = c.get('user');
    const p = await ownedProperty(u.id, idParam(c));
    if (phone === u.phone) throw bad('Kendinizi kiracı olarak davet edemezsiniz.', 'invalid_phone');
    const l = await currentLease(p.id);
    if (l?.tenant_id) throw conflict('Bu mülkte zaten bir kiracı var.', 'property_occupied');
    await db.query(`UPDATE invites SET status='cancelled' WHERE property_id=$1 AND role='tenant' AND status='pending' AND file_id IS NULL`, [p.id]);
    const code = await newInviteCode(db);
    await db.query(`INSERT INTO invites(code,property_id,lease_id,inviter_id,role,name,phone,sent_at) VALUES ($1,$2,$3,$4,'tenant',$5,$6,$7)`, [code, p.id, l?.id ?? null, u.id, b.name, phone, today()]);
    const target = await one<any>(db, 'SELECT id FROM users WHERE phone=$1 AND deleted_at IS NULL', [phone]);
    await notify(db, target?.id, { title: 'Kira dosyası daveti', body: `${u.name} sizi ${p.title} için kira dosyasına davet etti.`, kind: 'file', link: 'M15' });
    return c.json({ inviteCode: code, link: `https://anahtar.app/davet/${code}` }, 201);
  });

  // ---------- Sözleşme ----------
  r.post('/properties/:id/contract', L, async (c) => {
    const b = await body(c, z.object({ fileName: z.string().trim().min(3).max(120), pages: z.number().int().min(1).max(200) }));
    const p = await ownedProperty(c.get('user').id, idParam(c));
    const l = await currentLease(p.id);
    if (!l) throw conflict('Bu mülk için henüz bir kira dosyası yok. Önce kiracı davet edin.', 'no_lease');
    await db.query(`UPDATE leases SET contract_status='uploaded', contract_file_name=$2, contract_pages=$3, contract_version=contract_version+1, docs_requested=false, contract_note=NULL WHERE id=$1`, [l.id, b.fileName, b.pages]);
    await db.query(`INSERT INTO documents(lease_id,kind,value,created_by) VALUES ($1,'contract',$2,$3)`, [l.id, b.fileName, c.get('user').id]);
    return c.json({ contractStatus: 'uploaded' }, 201);
  });
  r.get('/properties/:id/contract-status', L, async (c) => {
    const p = await ownedProperty(c.get('user').id, idParam(c));
    const l = await currentLease(p.id);
    if (!l) return c.json({ status: 'none', steps: [], docsRequested: false });
    const order = ['uploaded', 'in_review', 'verified'];
    const idx = l.contract_status === 'verified' ? 3 : l.contract_status === 'in_review' ? 2 : l.contract_status === 'uploaded' ? 1 : 0;
    const steps = [
      { key: 'uploaded', title: 'Belge yüklendi', state: idx >= 1 ? 'done' : 'todo' },
      { key: 'in_review', title: 'Ekip incelemesi', state: idx >= 3 ? 'done' : idx === 1 || idx === 2 ? 'current' : 'todo' },
      { key: 'verified', title: 'Onaylandı', state: idx >= 3 ? 'done' : 'todo' },
    ];
    void order;
    return c.json({
      status: l.contract_status, label: BADGE(l).label, fileName: l.contract_file_name, pages: l.contract_pages, version: l.contract_version, steps, tenantName: l.t_name, address: l.p_title, district: l.p_district,
      docsRequested: l.docs_requested, ...(l.docs_requested ? { reason: l.contract_note, requested: 'Sözleşmenin tüm sayfaları', requestedHint: 'İmza sayfası dahil, PDF veya tarama' } : {}),
    });
  });

  // ---------- IBAN ----------
  const acctOut = (a: any) => a ? ({
    holder: a.holder, ibanMasked: maskIban(a.iban), verified: a.verified,
    pending: a.pending_iban ? { ibanMasked: maskIban(a.pending_iban), holder: a.pending_holder, requestedAt: a.pending_at, verifyBy: addBusinessDays(a.pending_at, 2) } : null,
  }) : null;
  r.get('/landlord/account', L, async (c) => c.json(acctOut(await one(db, 'SELECT * FROM landlord_accounts WHERE user_id=$1', [c.get('user').id]))));
  r.put('/landlord/account', L, async (c) => {
    const b = await body(c, z.object({ holder: z.string().trim().min(2).max(80), iban: z.string().max(40) }));
    const u = c.get('user');
    if (!validateIban(b.iban)) throw new HttpError(422, 'invalid_iban', 'IBAN geçersiz. Lütfen TR ile başlayan 26 haneli IBAN’ınızı kontrol edin.');
    if (u.name && trNorm(b.holder) !== trNorm(u.name)) throw new HttpError(422, 'iban_holder_mismatch', 'IBAN hesap sahibi adı, kayıtlı adınızla eşleşmiyor. Hesap başka bir kişiye ait olamaz.');
    const iban = normalizeIban(b.iban);
    const ex = await one<any>(db, 'SELECT * FROM landlord_accounts WHERE user_id=$1', [u.id]);
    let row;
    if (!ex) row = await one(db, `INSERT INTO landlord_accounts(user_id,holder,iban,verified) VALUES ($1,$2,$3,true) RETURNING *`, [u.id, b.holder, iban]);
    else if (ex.iban === iban) row = await one(db, 'UPDATE landlord_accounts SET holder=$2, pending_iban=NULL, pending_holder=NULL, pending_at=NULL WHERE user_id=$1 RETURNING *', [u.id, b.holder]);
    else row = await one(db, 'UPDATE landlord_accounts SET pending_iban=$2, pending_holder=$3, pending_at=$4, updated_at=now() WHERE user_id=$1 RETURNING *', [u.id, iban, b.holder, today()]);
    return c.json(acctOut(row));
  });
  r.post('/landlord/account/demo-verify', L, async (c) => {
    if (!config.demo) throw forbidden();
    const row = await one(db, `UPDATE landlord_accounts SET iban=COALESCE(pending_iban,iban), holder=COALESCE(pending_holder,holder), pending_iban=NULL, pending_holder=NULL, pending_at=NULL, verified=true WHERE user_id=$1 RETURNING *`, [c.get('user').id]);
    if (!row) throw notFound('Hesap bulunamadı.');
    await rescheduleFailedPayouts(db, c.get('user').id, (row as any).iban);
    await notify(db, c.get('user').id, { title: 'IBAN doğrulandı', body: 'Yeni hesabınız doğrulandı; aktarımlar bu hesaba yapılır.', kind: 'payment', link: 'M49' });
    return c.json(acctOut(row));
  });

  // ---------- Depozito ----------
  r.get('/landlord/deposits', L, async (c) => {
    const rows = await many<any>(db, `${LEASE_SQL} WHERE l.landlord_id=$1 AND l.deposit_amount > 0 ORDER BY l.created_at`, [c.get('user').id]);
    return c.json(rows.map((l) => ({ leaseId: l.id, propertyId: l.property_id, address: l.p_title, district: l.p_district, tenantName: l.t_name, amount: tl(l.deposit_amount), status: l.deposit_status, recordedAt: l.deposit_recorded_at ?? null, receivedAt: l.deposit_received_at ?? null, receiptAvailable: !!l.deposit_receipt_uploaded_at, storage: 'Bankada saklanıyor', refundStatus: 'İade sürecinde değil' })));
  });

  // ---------- Demirbaş yönetimi ----------
  const invOut = (i: any) => ({ id: i.id, name: i.name, detail: i.detail, status: i.status, image: i.image, notes: i.notes ?? null, photos: i.image ? [i.image] : [], specs: i.specs ?? [], propertyId: i.property_id });
  r.get('/landlord/inventory/:propertyId', L, async (c) => {
    const p = await ownedProperty(c.get('user').id, idParam(c, 'propertyId'));
    return c.json((await many(db, 'SELECT * FROM inventory_items WHERE property_id=$1 ORDER BY sort, created_at', [p.id])).map(invOut));
  });
  r.post('/landlord/inventory/:propertyId', L, async (c) => {
    const b = await body(c, z.object({ name: z.string().trim().min(2).max(80), detail: z.string().trim().max(120).default(''), status: z.string().trim().max(40).default('Çalışıyor'), notes: z.string().max(500).optional(), imageBase64: z.string().max(12_000_000).optional(), demoImage: z.string().max(80).optional() }));
    const u = c.get('user');
    const p = await ownedProperty(u.id, idParam(c, 'propertyId'));
    const lease = await currentLease(p.id);
    const image = b.imageBase64 || b.demoImage ? await resolveImage(db, u.id, lease?.id ?? null, b) : null;
    const n = (await one<any>(db, 'SELECT count(*)::int n FROM inventory_items WHERE property_id=$1', [p.id]))!.n;
    const row = await one(db, 'INSERT INTO inventory_items(property_id,name,detail,status,image,notes,sort) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *', [p.id, b.name, b.detail, b.status, image, b.notes ?? null, n]);
    return c.json(invOut(row), 201);
  });
  r.patch('/inventory/:id', L, async (c) => {
    const b = await body(c, z.object({ name: z.string().trim().min(2).max(80).optional(), detail: z.string().trim().max(120).optional(), status: z.string().trim().max(40).optional(), notes: z.string().max(500).nullable().optional() }));
    const i = await one<any>(db, 'SELECT i.*, p.owner_id FROM inventory_items i JOIN properties p ON p.id=i.property_id WHERE i.id=$1', [idParam(c)]);
    if (!i) throw notFound('Demirbaş bulunamadı.');
    if (i.owner_id !== c.get('user').id) throw forbidden('Bu kayda erişim yetkiniz yok.');
    const row = await one(db, `UPDATE inventory_items SET name=COALESCE($2,name), detail=COALESCE($3,detail), status=COALESCE($4,status), notes=CASE WHEN $5::boolean THEN $6 ELSE notes END WHERE id=$1 RETURNING *`, [i.id, b.name ?? null, b.detail ?? null, b.status ?? null, 'notes' in b, b.notes ?? null]);
    return c.json(invOut(row));
  });
  r.delete('/inventory/:id', L, async (c) => {
    const i = await one<any>(db, 'SELECT i.id, p.owner_id FROM inventory_items i JOIN properties p ON p.id=i.property_id WHERE i.id=$1', [idParam(c)]);
    if (!i) throw notFound('Demirbaş bulunamadı.');
    if (i.owner_id !== c.get('user').id) throw forbidden('Bu kayda erişim yetkiniz yok.');
    await db.query('DELETE FROM inventory_items WHERE id=$1', [i.id]);
    return c.json({ ok: true });
  });

  // ---------- Kiracı talepleri ----------
  r.get('/landlord/tickets', L, async (c) => {
    const rows = await many<any>(db, `SELECT t.*, u.name AS by_name, pr.title AS p_title, l.property_id,
      EXISTS(SELECT 1 FROM ticket_events e WHERE e.ticket_id=t.id AND e.kind='scheduled') AS scheduled,
      EXISTS(SELECT 1 FROM ticket_events e WHERE e.ticket_id=t.id AND e.kind IN ('comment','seen','status') AND e.user_id IS DISTINCT FROM t.created_by) AS replied
      FROM tickets t JOIN users u ON u.id=t.created_by JOIN leases l ON l.id=t.lease_id JOIN properties pr ON pr.id=l.property_id WHERE l.landlord_id=$1 ORDER BY t.created_at DESC`, [c.get('user').id]);
    return c.json(rows.map((t) => ({
      id: t.id, leaseId: t.lease_id, propertyId: t.property_id, title: t.title, description: t.description, category: t.category, status: t.status, createdAt: iso(t.created_at), createdBy: t.created_by, createdByName: t.by_name, tenantName: t.by_name, address: t.p_title, photos: t.photos,
      label: t.status === 'resolved' ? 'Çözüldü' : t.status === 'closed' ? 'Kapandı' : t.scheduled ? 'Servis planlandı' : t.replied ? 'Yanıtlandı' : 'Yeni',
      sub: `${t.by_name} · ${t.p_title} · ${dayLabel(iso(t.created_at)!.slice(0, 10))}`,
    })));
  });

  return r;
}

/** Davet uçları: GET/reject oturumsuz, accept oturumlu. */
export function invitePublic(db: DB) {
  const r = new Hono<Env>();
  async function load(code: string) {
    const i = await one<any>(db, `SELECT i.*, p.title, p.district, p.rent, p.deposit, p.pay_day, u.name AS inviter_name FROM invites i JOIN properties p ON p.id=i.property_id JOIN users u ON u.id=i.inviter_id WHERE i.code=$1`, [code]);
    if (!i) throw notFound('Davet bulunamadı.');
    return i;
  }
  const expiresAt = (i: any) => addDays(i.sent_at, i.valid_days);
  const reasonOf = (i: any) => i.status === 'cancelled' ? 'cancelled' : i.status === 'accepted' ? 'accepted' : expiresAt(i) < today() ? 'expired' : null;
  r.get('/invites/:code', async (c) => {
    const i = await load(c.req.param('code'));
    const reason = reasonOf(i);
    let agent = null, terms = null;
    if (i.file_id) {
      const f = await one<any>(db, `SELECT f.file_no, f.lease_id, u.name, a.office FROM agent_files f JOIN users u ON u.id=f.agent_id LEFT JOIN agents a ON a.user_id=f.agent_id WHERE f.id=$1`, [i.file_id]);
      if (f) agent = { name: f.name, office: f.office, fileNo: f.file_no };
      const l = i.lease_id ? await one<any>(db, 'SELECT * FROM leases WHERE id=$1', [i.lease_id]) : null;
      if (l) terms = { rent: tl(l.rent), fee: tl(l.fee), tax: tl(l.tax), total: tl(l.total), deposit: tl(l.deposit_amount), startDate: l.start_date, endDate: l.end_date, payDay: l.pay_day, increase: increaseLabel(l) };
    }
    return c.json({
      code: i.code, valid: !reason, ...(reason ? { reason } : {}), role: i.role, landlordFirstName: String(i.inviter_name).split(' ')[0], inviterName: i.inviter_name, address: i.title, district: i.district, rent: tl(i.rent),
      invitedPhoneMasked: i.phone ? maskPhone(i.phone) : null, sentAt: i.sent_at, validDays: i.valid_days, expiresAt: expiresAt(i), agent, terms,
    });
  });
  r.post('/invites/:code/reject', async (c) => {
    const i = await load(c.req.param('code'));
    if (i.status !== 'pending') throw conflict('Bu davet artık geçerli değil.', 'invite_invalid');
    await db.query(`UPDATE invites SET status='cancelled' WHERE code=$1`, [i.code]);
    await notify(db, i.inviter_id, { title: 'Davet kabul edilmedi', body: `${i.title} için gönderdiğiniz davet, kişi tarafından “bana ait değil” olarak işaretlendi.`, kind: 'file' });
    await db.query(`INSERT INTO audit_log(action,target) VALUES ('invite_rejected',$1)`, [i.code]);
    return c.json({ ok: true });
  });
  return r;
}

export function inviteAuthed(db: DB) {
  const r = new Hono<Env>();
  r.post('/invites/:code/accept', async (c) => {
    const b = await body(c, z.object({ district: z.string().max(60).optional() }));
    const u = c.get('user');
    const i = await one<any>(db, `SELECT i.*, p.title, p.district, p.rent, p.deposit, p.pay_day, p.owner_id, pu.name AS inviter_name FROM invites i JOIN properties p ON p.id=i.property_id JOIN users pu ON pu.id=i.inviter_id WHERE i.code=$1`, [c.req.param('code')]);
    if (!i) throw notFound('Davet bulunamadı.');
    if (i.status !== 'pending' || addDays(i.sent_at, i.valid_days) < today()) throw new HttpError(410, 'invite_invalid', 'Bu davet artık geçerli değil. Ev sahibinizden yeni davet isteyin.');
    if (i.role === 'tenant' && i.inviter_id === u.id) throw forbidden('Kendi davetinizi kabul edemezsiniz.');
    if (i.phone && i.phone !== u.phone) {
      if (!b.district) throw new HttpError(403, 'invite_mismatch', 'Bu davet farklı bir numaraya gönderilmiş. Doğrulama sorusunu yanıtlayın.', { question: 'Davetteki mülk hangi ilçede yer alıyor?' });
      if (trNorm(b.district) !== trNorm(i.district)) throw new HttpError(403, 'invite_mismatch', 'Doğrulama yanıtı eşleşmedi; davet kabul edilemez.');
    }
    const out = await tx(db, async (cx) => {
      let leaseId: string | null = i.lease_id;
      await cx.query('UPDATE users SET roles = CASE WHEN $2 = ANY(roles) THEN roles ELSE array_append(roles,$2) END WHERE id=$1', [u.id, i.role]);
      if (i.role === 'tenant') {
        let l = leaseId ? await one<any>(cx, 'SELECT * FROM leases WHERE id=$1 FOR UPDATE', [leaseId]) : await one<any>(cx, `SELECT * FROM leases WHERE property_id=$1 AND status<>'ended' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [i.property_id]);
        if (l?.tenant_id && l.tenant_id !== u.id) throw conflict('Bu mülkte zaten bir kiracı var.', 'property_occupied');
        if (!l) {
          const bd = breakdown(i.rent);
          const start = today();
          l = await one(cx, `INSERT INTO leases(property_id,landlord_id,tenant_id,rent,fee,tax,total,pay_day,start_date,end_date,status,deposit_amount) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11) RETURNING *`,
            [i.property_id, i.owner_id, u.id, bd.rent, bd.fee, bd.tax, bd.total, i.pay_day, start, addDays(addMonths(start.slice(0, 7), 12) + start.slice(7), -1), i.deposit]);
          await snapshotTerms(cx, l.id, u.id, 'Kiracı daveti kabul etti');
        } else await cx.query('UPDATE leases SET tenant_id=$2 WHERE id=$1', [l.id, u.id]);
        leaseId = l.id;
      }
      await cx.query(`UPDATE invites SET status='accepted', accepted_by=$2, lease_id=$3 WHERE code=$1`, [i.code, u.id, leaseId]);
      await cx.query(`UPDATE approvals SET user_id=$2 WHERE file_id=$1 AND phone=$3 AND user_id IS NULL`, [i.file_id ?? '00000000-0000-0000-0000-000000000000', u.id, i.phone ?? u.phone]);
      if (i.file_id) {
        const left = await one<any>(cx, `SELECT count(*)::int n FROM invites WHERE file_id=$1 AND status='pending'`, [i.file_id]);
        const f = await one<any>(cx, 'SELECT stage FROM agent_files WHERE id=$1', [i.file_id]);
        if (left.n === 0 && f.stage === 'invited') await setStage(cx, i.file_id, 'terms');
      }
      await notify(cx, i.inviter_id, { title: 'Davet kabul edildi', body: `${u.name || 'Kiracı'} ${i.title} için davetinizi kabul etti.`, kind: 'file', link: 'M45' });
      return { ok: true, leaseId, role: i.role };
    });
    return c.json(out);
  });
  return r;
}
