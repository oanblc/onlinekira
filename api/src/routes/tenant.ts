import { snapshotTerms, memberAccess } from '../services/filemodel.ts';
import { checkCard } from '../lib/card.ts';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import { role } from '../middleware.ts';
import { bad, conflict, forbidden, HttpError, notFound } from '../lib/errors.ts';
import { body, idParam, isoDate, money } from '../lib/validate.ts';
import { config } from '../config.ts';
import { addDays, dateLabel, dayLabel, demoNow, diffDays, iso, periodLabel, today } from '../lib/dates.ts';
import { breakdown, kurus, tl, tlStr } from '../lib/money.ts';
import { agentCard, brief, depositOut, leaseFor, leaseOut, LEASE_SQL, leaseSummary, loadLease, paymentFor, paymentOut, partyOf, receiptOut, termLabel, increaseLabel, type Party } from '../services/model.ts';
import { startPayment, confirm3ds, cancelPayment } from '../services/payments.ts';
import { notify } from '../services/notify.ts';
import { resolveImage } from '../services/images.ts';
import { approveApproval, pendingApprovalFor } from '../services/files.ts';
import crypto from 'node:crypto';

const imgBody = z.object({ imageBase64: z.string().max(12_000_000).optional(), demoImage: z.string().max(80).optional() });

export const photoOut = (p: any) => ({ id: p.id, image: p.image, takenAt: iso(p.taken_at), ...(p.lat != null ? { location: { lat: p.lat, lng: p.lng } } : {}), ...(p.note ? { note: p.note } : {}) });

export function tenantRoutes(db: DB) {
  const r = new Hono<Env>();

  // ---------- Ana sayfa ----------
  r.get('/tenant/home', role('tenant'), async (c) => {
    const u = c.get('user');
    const wanted = c.req.query('leaseId');
    // Çok dosyalı kiracı: leaseId ile dosya seçilir; seçilmezse aktif ve erişilebilir olan ilk dosya açılır
    let l: any;
    if (wanted) l = (await leaseFor(db, u, wanted, ['tenant'])).l;
    else {
      const all = await many<any>(db, `${LEASE_SQL} WHERE l.tenant_id=$1 ORDER BY (l.status='active') DESC, l.start_date DESC`, [u.id]);
      l = null;
      for (const x of all) { const acc = await memberAccess(db, x.id, u.id); if (!acc.blocked) { l = x; break; } }
      if (!l && all[0]) await leaseFor(db, u, all[0].id, ['tenant']); // hepsi engelliyse nedenini söyleyen hata
    }
    const unread = (await one<any>(db, 'SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND NOT read', [u.id]))!.n;
    if (!l) return c.json({ lease: null, nextPayment: null, daysLeft: null, recentPayments: [], deposit: null, landlordName: null, agent: null, unreadNotifications: unread });
    const next = await one(db, `SELECT * FROM payments WHERE lease_id=$1 AND kind='rent' AND status IN ('upcoming','due','failed','processing') ORDER BY period LIMIT 1`, [l.id]);
    const recent = await many(db, `SELECT * FROM payments WHERE lease_id=$1 AND status IN ('paid','refunded') ORDER BY COALESCE(paid_at, refunded_at) DESC, created_at DESC LIMIT 3`, [l.id]);
    return c.json({
      lease: leaseSummary(l, u.id), nextPayment: next ? paymentOut(next) : null,
      daysLeft: next ? diffDays(next.due_date, today()) : null,
      recentPayments: recent.map(paymentOut), deposit: depositOut(l), landlordName: l.l_name, agent: await agentCard(db, l),
      contractStatus: l.contract_status, unreadNotifications: unread,
    });
  });

  // ---------- Kira dosyaları ----------
  r.get('/leases', async (c) => {
    const u = c.get('user');
    const rows = await many(db, `${LEASE_SQL} WHERE l.tenant_id=$1 OR l.landlord_id=$1 OR l.agent_id=$1 ORDER BY l.start_date DESC`, [u.id]);
    return c.json(rows.map((l) => leaseSummary(l, u.id)));
  });
  r.get('/leases/:id', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    return c.json(await leaseOut(db, l));
  });
  r.get('/leases/:id/file-summary', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const n = (await one<any>(db, `SELECT count(*)::int n FROM payments WHERE lease_id=$1 AND status='paid'`, [l.id]))!.n;
    const inv = (await one<any>(db, 'SELECT count(*)::int n FROM inventory_items WHERE property_id=$1', [l.property_id]))!.n;
    return c.json({
      lease: await leaseOut(db, l),
      items: [
        { key: 'contract', title: 'Kira sözleşmesi', desc: l.contract_pages ? `${l.contract_pages} sayfa · PDF` : 'Henüz yüklenmedi', status: l.contract_status },
        { key: 'receipts', title: 'Ödeme dekontları', desc: `${n} dekont`, status: 'current' },
        { key: 'deposit', title: 'Depozito', desc: tlStr(l.deposit_amount), status: l.deposit_status },
        { key: 'inventory', title: 'Demirbaş listesi', desc: `${inv} kayıt`, status: 'current' },
      ],
    });
  });

  // ---------- Ödemeler ----------
  r.get('/leases/:id/payments', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const rows = await many(db, `SELECT * FROM payments WHERE lease_id=$1 ORDER BY period DESC, kind DESC, COALESCE(paid_at, created_at) DESC`, [l.id]);
    return c.json(rows.map(paymentOut));
  });
  r.get('/payments/:id', async (c) => {
    const { p, l } = await paymentFor(db, c.get('user'), idParam(c));
    const out: any = paymentOut(p);
    if (p.status === 'paid' || p.status === 'refunded') if (p.receipt_no) out.receipt = await receiptOut(db, p, l);
    return c.json(out);
  });
  r.get('/payments/:id/receipt', async (c) => {
    const { p, l } = await paymentFor(db, c.get('user'), idParam(c));
    if (!p.receipt_no) throw notFound('Bu ödeme için dekont henüz oluşmadı.');
    return c.json(await receiptOut(db, p, l));
  });
  r.post('/payments/:id/pay', role('tenant'), async (c) => {
    const b = await body(c, z.object({ cardId: z.string().uuid() }));
    const u = c.get('user');
    const { p } = await paymentFor(db, u, idParam(c), ['tenant']);
    const card = await one<any>(db, 'SELECT * FROM cards WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [b.cardId, u.id]);
    if (!card) throw notFound('Kart bulunamadı.');
    return c.json(await startPayment(db, { paymentId: p.id, card: { last4: card.last4 }, userId: u.id }));
  });
  r.post('/payments/:id/link', async (c) => {
    const { p } = await paymentFor(db, c.get('user'), idParam(c), ['tenant', 'landlord', 'agent']);
    if (p.status === 'paid' || p.status === 'refunded') throw conflict('Bu ödeme zaten tamamlanmış.', 'already_paid');
    const token = crypto.randomBytes(12).toString('base64url');
    const exp = new Date(Date.parse(demoNow()) + 72 * 3600_000);
    await db.query('INSERT INTO payment_links(token,payment_id,created_by,expires_at) VALUES ($1,$2,$3,$4)', [token, p.id, c.get('user').id, exp]);
    return c.json({ token, link: `https://anahtar.app/ode/${token}`, expiresAt: iso(exp) }, 201);
  });

  // ---------- Sözleşme / depozito ----------
  r.get('/leases/:id/contract', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const pages = Array.from({ length: l.contract_pages ?? 0 }, (_, i) => ({ page: i + 1 }));
    return c.json({
      status: l.contract_status, version: l.contract_version, fileName: l.contract_file_name, sizeLabel: l.contract_pages ? '412 KB' : null, pages,
      ...(l.contract_verified_at ? { verifiedAt: iso(l.contract_verified_at) } : {}),
      summary: [
        { label: 'Taşınmaz', value: `${l.p_title}, ${l.p_district}` }, { label: 'Ev sahibi', value: l.l_name }, { label: 'Kiracı', value: l.t_name ?? '—' },
        { label: 'Aylık kira', value: tlStr(l.rent) }, { label: 'Süre', value: termLabel(l) }, { label: 'Ödeme günü', value: `Her ayın ${l.pay_day}’si` }, { label: 'Depozito', value: tlStr(l.deposit_amount) }, { label: 'Artış koşulu', value: increaseLabel(l) },
      ],
    });
  });
  /** Kiracı depozitoyu da sistemden öder: tutar ev sahibine kira gibi iletilir, sistem tutmaz; hizmet bedeli depozitoya da uygulanır. */
  r.post('/leases/:id/deposit/payment', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c), ['tenant']);
    if (!(Number(l.deposit_amount) > 0)) throw conflict('Bu kirada depozito yok.', 'no_deposit');
    if (l.deposit_status === 'received') throw conflict('Depozito zaten ödenmiş.', 'already_paid');
    if (l.file_state === 'closed') throw conflict('Kapanmış dosyada ödeme yapılamaz.', 'file_closed');
    const ex = await one<any>(db, `SELECT * FROM payments WHERE lease_id=$1 AND kind='deposit' AND status<>'paid' ORDER BY created_at DESC LIMIT 1`, [l.id]);
    if (ex) return c.json(paymentOut(ex));
    const bd = breakdown(Number(l.deposit_amount), Number(l.fee_rate));
    const row = await one(db, `INSERT INTO payments(lease_id,period,kind,rent,fee,tax,total,due_date,status) VALUES ($1,'DEPOSIT','deposit',$2,$3,$4,$5,$6,'due') RETURNING *`, [l.id, bd.rent, bd.fee, bd.tax, bd.total, today()]);
    return c.json(paymentOut(row), 201);
  });
  r.get('/leases/:id/deposit', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const history: any[] = [];
    if (l.deposit_recorded_at) history.push({ title: 'Depozito kaydı oluşturuldu', at: l.deposit_recorded_at });
    if (l.deposit_received_at) history.push({ title: 'Depozito ödendi', at: l.deposit_received_at });
    if (l.deposit_receipt_uploaded_at) history.push({ title: 'Depozito dekontu yüklendi', at: l.deposit_receipt_uploaded_at });
    return c.json({
      amount: tl(l.deposit_amount), status: l.deposit_status, receivedAt: l.deposit_received_at ?? null, recordedAt: l.deposit_recorded_at ?? null,
      receiptUploadedAt: l.deposit_receipt_uploaded_at ?? null, receiptPhotoUrl: l.deposit_receipt_image ?? null,
      method: l.deposit_method ?? null, reference: l.deposit_reference ?? null, storage: 'Bankada ayrı hesap', history,
    });
  });

  // ---------- Demirbaş ----------
  const invOut = (i: any) => ({ id: i.id, name: i.name, detail: i.detail, status: i.status, image: i.image, notes: i.notes ?? null, photos: i.image ? [i.image] : [], specs: i.specs ?? [], propertyId: i.property_id });
  r.get('/leases/:id/inventory', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    return c.json((await many(db, 'SELECT * FROM inventory_items WHERE property_id=$1 ORDER BY sort, created_at', [l.property_id])).map(invOut));
  });
  async function itemFor(userId: string, id: string, write = false) {
    const i = await one<any>(db, 'SELECT i.*, p.owner_id FROM inventory_items i JOIN properties p ON p.id=i.property_id WHERE i.id=$1', [id]);
    if (!i) throw notFound('Demirbaş bulunamadı.');
    const ok = i.owner_id === userId || (!write && await one(db, 'SELECT 1 FROM leases WHERE property_id=$1 AND (tenant_id=$2 OR agent_id=$2)', [i.property_id, userId]));
    if (!ok) throw forbidden('Bu kayda erişim yetkiniz yok.');
    return i;
  }
  r.get('/inventory/:id', async (c) => {
    const i = await itemFor(c.get('user').id, idParam(c));
    const notes = await many(db, `SELECT n.*, u.name FROM inventory_notes n JOIN users u ON u.id=n.user_id WHERE item_id=$1 ORDER BY n.created_at`, [i.id]);
    return c.json({ ...invOut(i), tenantNotes: notes.map((n) => ({ id: n.id, body: n.body, byName: n.name, createdAt: iso(n.created_at) })) });
  });
  r.post('/inventory/:id/notes', role('tenant'), async (c) => {
    const b = await body(c, z.object({ body: z.string().trim().min(2).max(1000) }));
    const i = await itemFor(c.get('user').id, idParam(c));
    const own = await one<any>(db, 'SELECT owner_id FROM properties WHERE id=$1', [i.property_id]);
    const n = await one<any>(db, 'INSERT INTO inventory_notes(item_id,user_id,body) VALUES ($1,$2,$3) RETURNING *', [i.id, c.get('user').id, b.body]);
    await notify(db, own.owner_id, { title: `${i.name} için kiracı notu`, body: b.body.slice(0, 140), kind: 'file', link: 'M53' });
    return c.json({ id: n.id, body: n.body, createdAt: iso(n.created_at) }, 201);
  });

  // ---------- Teslim tutanağı ----------
  async function handoverOut(h: any) {
    const rooms = await many(db, 'SELECT * FROM handover_rooms WHERE handover_id=$1 ORDER BY sort', [h.id]);
    const photos = await many(db, `SELECT * FROM handover_photos WHERE handover_id=$1 AND phase='entry' ORDER BY taken_at`, [h.id]);
    return {
      id: h.id, status: h.status, kind: h.kind,
      rooms: rooms.map((ro) => ({ key: ro.key, name: ro.name, note: ro.note, condition: ro.condition, photos: photos.filter((p) => p.room_key === ro.key).map(photoOut) })),
      meters: h.meters, keysCount: h.keys_count ?? null, signedByTenant: h.signed_by_tenant, signedByLandlord: h.signed_by_landlord, date: h.date,
    };
  }
  r.get('/leases/:id/handover', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const h = await one(db, `SELECT * FROM handovers WHERE lease_id=$1 AND kind='entry'`, [l.id]);
    return c.json(h ? await handoverOut(h) : null);
  });
  r.get('/leases/:id/handover/compare', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const h = await one<any>(db, `SELECT id FROM handovers WHERE lease_id=$1 AND kind='entry'`, [l.id]);
    if (!h) return c.json([]);
    const ph = await many(db, `SELECT ph.*, r.name AS room_name FROM handover_photos ph JOIN handover_rooms r ON r.handover_id=ph.handover_id AND r.key=ph.room_key WHERE ph.handover_id=$1 ORDER BY ph.taken_at`, [h.id]);
    const out: any[] = [];
    for (const ex of ph.filter((p) => p.phase === 'exit')) {
      const before = ph.find((p) => p.phase === 'entry' && p.room_key === ex.room_key && p.note && ex.note && p.note.split('|')[0] === ex.note.split('|')[0]) ?? ph.find((p) => p.phase === 'entry' && p.room_key === ex.room_key);
      out.push({ room: ex.note?.split('|')[0] ?? ex.room_name, roomKey: ex.room_key, before: before?.image ?? null, after: ex.image, beforeDate: before ? iso(before.taken_at)!.slice(0, 10) : null, afterDate: iso(ex.taken_at)!.slice(0, 10), note: ex.note?.split('|')[1] ?? '' });
    }
    return c.json(out);
  });
  r.post('/handover/:id/approve', async (c) => {
    const b = await body(c, z.object({ code: z.string().max(10).optional() }));
    const u = c.get('user');
    const h = await one<any>(db, 'SELECT * FROM handovers WHERE id=$1', [idParam(c)]);
    if (!h) throw notFound('Tutanak bulunamadı.');
    const { l, party } = await leaseFor(db, u, h.lease_id, ['tenant', 'landlord']);
    if (h.status === 'approved') throw conflict('Tutanak zaten onaylandı.', 'already_approved');
    const ap = await pendingApprovalFor(db, u, l.id, 'handover');
    if (ap) { await approveApproval(db, u, ap.id, b.code); }
    else {
      await db.query(`UPDATE handovers SET ${party === 'tenant' ? 'signed_by_tenant' : 'signed_by_landlord'}=true WHERE id=$1`, [h.id]);
      await db.query(`UPDATE handovers SET status='approved' WHERE id=$1 AND signed_by_tenant AND signed_by_landlord`, [h.id]);
    }
    return c.json(await handoverOut(await one(db, 'SELECT * FROM handovers WHERE id=$1', [h.id])));
  });

  // ---------- Arıza talepleri ----------
  const TICKET_LABEL: Record<string, string> = { open: 'Açık', in_progress: 'İşlemde', resolved: 'Çözüldü', closed: 'Kapandı' };
  async function ticketOut(t: any, detail: boolean | string = false) {
    const base: any = {
      id: t.id, leaseId: t.lease_id, title: t.title, description: t.description, category: t.category, status: t.status,
      statusLabel: t.status === 'open' && !t.landlord_replied ? 'Yanıt bekliyor' : TICKET_LABEL[t.status], createdAt: iso(t.created_at), createdBy: t.created_by, createdByName: t.by_name,
      photos: t.photos, address: t.p_title, tenantName: t.t_name,
    };
    if (!detail) return base;
    const ev = await many(db, `SELECT e.*, u.name FROM ticket_events e LEFT JOIN users u ON u.id=e.user_id WHERE ticket_id=$1 ORDER BY e.created_at, e.kind`, [t.id]);
    const me = detail === true ? null : detail;
    base.events = ev.map((e) => ({ id: e.id, kind: e.kind, title: e.title, body: e.body, at: iso(e.created_at), byName: e.name ?? null, mine: me ? e.user_id === me : false }));
    const tl_ = ev.filter((e) => e.kind !== 'comment');
    const closed = ['resolved', 'closed'].includes(t.status);
    base.timeline = tl_.map((e, i) => ({ key: e.kind, title: e.title ?? e.kind, desc: e.body, at: iso(e.created_at), state: i === tl_.length - 1 && !closed ? 'current' : 'done' }));
    base.replies = base.events.filter((e: any) => e.kind === 'comment');
    return base;
  }
  const TICKET_SQL = `SELECT t.*, u.name AS by_name, p.title AS p_title, tn.name AS t_name,
     EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id=t.id AND e.kind IN ('seen','scheduled','status','comment') AND e.user_id IS DISTINCT FROM t.created_by) AS landlord_replied
     FROM tickets t JOIN users u ON u.id=t.created_by JOIN leases l ON l.id=t.lease_id JOIN properties p ON p.id=l.property_id LEFT JOIN users tn ON tn.id=l.tenant_id`;
  r.get('/leases/:id/tickets', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const rows = await many(db, `${TICKET_SQL} WHERE t.lease_id=$1 ORDER BY t.created_at DESC`, [l.id]);
    return c.json(await Promise.all(rows.map((t) => ticketOut(t))));
  });
  r.post('/leases/:id/tickets', role('tenant'), async (c) => {
    const b = await body(c, z.object({ title: z.string().trim().min(3).max(120), description: z.string().trim().max(2000).default(''), category: z.string().trim().max(40).default('Diğer'), imageBase64: z.string().max(12_000_000).optional(), demoImage: z.string().max(80).optional(), photos: z.array(z.string().max(80)).max(6).optional() }));
    const u = c.get('user');
    const { l } = await leaseFor(db, u, idParam(c), ['tenant']);
    const t = await tx(db, async (cx) => {
      const photos: string[] = [...(b.photos ?? []).filter((x) => /^[A-Za-z0-9_-]+\.(jpg|jpeg|png)$/.test(x))];
      if (b.imageBase64 || b.demoImage) photos.push(await resolveImage(cx, u.id, l.id, b));
      const row = await one<any>(cx, 'INSERT INTO tickets(lease_id,title,description,category,created_by,photos,created_at) VALUES ($1,$2,$3,$4,$5,$6,demo_now()) RETURNING *', [l.id, b.title, b.description, b.category, u.id, JSON.stringify(photos)]);
      await cx.query(`INSERT INTO ticket_events(ticket_id,user_id,kind,title,body) VALUES ($1,$2,'created','Talep açıldı','')`, [row.id, u.id]);
      await notify(cx, l.landlord_id, { title: 'Yeni arıza talebi', body: `${l.t_name} · ${l.p_title}: ${b.title}`, kind: 'ticket', link: 'M56' });
      if (l.agent_id) await notify(cx, l.agent_id, { title: 'Yeni arıza talebi', body: `${l.p_title}: ${b.title}`, kind: 'ticket' });
      return row.id;
    });
    return c.json(await ticketOut(await one(db, `${TICKET_SQL} WHERE t.id=$1`, [t]), u.id), 201);
  });
  async function ticketFor(u: any, id: string) {
    const t = await one<any>(db, `${TICKET_SQL} WHERE t.id=$1`, [id]);
    if (!t) throw notFound('Talep bulunamadı.');
    const { l, party } = await leaseFor(db, u, t.lease_id);
    return { t, l, party };
  }
  r.get('/tickets/:id', async (c) => {
    const u = c.get('user');
    const { t, party } = await ticketFor(u, idParam(c));
    if (party === 'landlord' || party === 'agent') {
      const seen = await one(db, `SELECT 1 FROM ticket_events WHERE ticket_id=$1 AND kind='seen'`, [t.id]);
      if (!seen) await db.query(`INSERT INTO ticket_events(ticket_id,user_id,kind,title,body) VALUES ($1,$2,'seen','Ev sahibi gördü','')`, [t.id, u.id]);
    }
    return c.json(await ticketOut(await one(db, `${TICKET_SQL} WHERE t.id=$1`, [t.id]), u.id));
  });
  r.post('/tickets/:id/events', async (c) => {
    const b = await body(c, z.object({ body: z.string().trim().min(1).max(2000) }));
    const u = c.get('user');
    const { t, l, party } = await ticketFor(u, idParam(c));
    if (['closed'].includes(t.status)) throw conflict('Kapanmış talebe yanıt eklenemez.', 'ticket_closed');
    await db.query(`INSERT INTO ticket_events(ticket_id,user_id,kind,title,body) VALUES ($1,$2,'comment','Yanıt',$3)`, [t.id, u.id, b.body]);
    const others = [l.tenant_id, l.landlord_id, l.agent_id].filter((x) => x && x !== u.id);
    for (const o of others) await notify(db, o, { title: `${t.title}: yeni yanıt`, body: b.body.slice(0, 140), kind: 'ticket', link: party === 'tenant' ? 'M56' : 'M37' });
    return c.json(await ticketOut(await one(db, `${TICKET_SQL} WHERE t.id=$1`, [t.id]), u.id), 201);
  });
  r.patch('/tickets/:id', async (c) => {
    const b = await body(c, z.object({ status: z.enum(['open', 'in_progress', 'resolved', 'closed']).optional(), scheduledAt: z.string().max(60).optional(), scheduledNote: z.string().max(200).optional() }));
    const u = c.get('user');
    const { t, l, party } = await ticketFor(u, idParam(c));
    if (party === 'tenant') throw forbidden('Talep durumunu yalnızca ev sahibi veya danışman değiştirebilir.');
    await tx(db, async (cx) => {
      if (b.scheduledAt) {
        await cx.query(`INSERT INTO ticket_events(ticket_id,user_id,kind,title,body) VALUES ($1,$2,'scheduled','Servis planlandı',$3)`, [t.id, u.id, b.scheduledNote ?? b.scheduledAt]);
        if (!b.status && t.status === 'open') await cx.query(`UPDATE tickets SET status='in_progress' WHERE id=$1`, [t.id]);
      }
      if (b.status && b.status !== t.status) {
        await cx.query('UPDATE tickets SET status=$2 WHERE id=$1', [t.id, b.status]);
        await cx.query(`INSERT INTO ticket_events(ticket_id,user_id,kind,title,body) VALUES ($1,$2,'status',$3,'')`, [t.id, u.id, b.status === 'resolved' ? 'Çözüldü olarak işaretlendi' : b.status === 'closed' ? 'Talep kapatıldı' : b.status === 'in_progress' ? 'İşleme alındı' : 'Yeniden açıldı']);
      }
      await notify(cx, l.tenant_id, { title: `${t.title}: durum güncellendi`, body: b.scheduledAt ? `Servis planlandı: ${b.scheduledNote ?? b.scheduledAt}` : `Talebiniz: ${TICKET_LABEL[b.status ?? t.status]}.`, kind: 'ticket', link: 'M37' });
    });
    return c.json(await ticketOut(await one(db, `${TICKET_SQL} WHERE t.id=$1`, [t.id]), u.id));
  });

  // ---------- Mesajlar ----------
  const threadOf = (c: any) => (c.req.query('thread') === 'support' ? 'support' : 'party') as 'party' | 'support';
  const msgOut = (m: any, me: string) => ({ id: m.id, senderId: m.sender_id, senderName: m.sender_id ? m.name : 'Anahtar Destek', mine: m.sender_id === me, body: m.body, createdAt: iso(m.created_at), thread: m.thread });
  r.get('/leases/:id/messages', async (c) => {
    const u = c.get('user');
    const { l } = await leaseFor(db, u, idParam(c), ['tenant', 'landlord']);
    const th = threadOf(c);
    await db.query(`UPDATE messages SET read=true WHERE lease_id=$1 AND thread=$2 AND (sender_id IS DISTINCT FROM $3) AND NOT read`, [l.id, th, u.id]);
    const rows = await many(db, `SELECT m.*, u.name FROM messages m LEFT JOIN users u ON u.id=m.sender_id WHERE m.lease_id=$1 AND m.thread=$2 ORDER BY m.created_at`, [l.id, th]);
    return c.json(rows.map((m) => msgOut(m, u.id)));
  });
  r.post('/leases/:id/messages', async (c) => {
    const b = await body(c, z.object({ body: z.string().trim().min(1).max(2000) }));
    const u = c.get('user');
    const { l, party } = await leaseFor(db, u, idParam(c), ['tenant', 'landlord']);
    const th = threadOf(c);
    const m = await one<any>(db, 'INSERT INTO messages(lease_id,thread,sender_id,body) VALUES ($1,$2,$3,$4) RETURNING *', [l.id, th, u.id, b.body]);
    if (th === 'party') await notify(db, party === 'tenant' ? l.landlord_id : l.tenant_id, { title: `${u.name} mesaj gönderdi`, body: b.body.slice(0, 140), kind: 'message', link: 'M38' });
    return c.json(msgOut({ ...m, name: u.name }, u.id), 201);
  });
  r.get('/conversations', async (c) => {
    const u = c.get('user');
    const leases = await many(db, `${LEASE_SQL} WHERE (l.tenant_id=$1 OR l.landlord_id=$1) AND l.status IN ('active','in_review','draft') ORDER BY l.start_date DESC`, [u.id]);
    const out: any[] = [];
    for (const l of leases) {
      const party = partyOf(u, l)!;
      const other = party === 'tenant' ? { name: l.l_name } : { name: l.t_name };
      if (!other.name) continue;
      for (const th of ['party', 'support'] as const) {
        const last = await one<any>(db, 'SELECT * FROM messages WHERE lease_id=$1 AND thread=$2 ORDER BY created_at DESC LIMIT 1', [l.id, th]);
        const un = (await one<any>(db, `SELECT count(*)::int n FROM messages WHERE lease_id=$1 AND thread=$2 AND NOT read AND sender_id IS DISTINCT FROM $3`, [l.id, th, u.id]))!.n;
        if (th === 'support' && !last) continue;
        out.push({ id: `${l.id}:${th}`, leaseId: l.id, thread: th, kind: th === 'support' ? 'support' : 'person', name: th === 'support' ? 'Anahtar Destek' : other.name, initials: th === 'support' ? 'A' : (other.name as string).split(' ').map((w: string) => w[0]).slice(0, 2).join(''), property: l.p_title, last: last?.body ?? '', lastAt: iso(last?.created_at), unread: un });
      }
    }
    return c.json(out);
  });

  // ---------- Kira artışı ----------
  const incOut = (l: any, i: any) => {
    const cap = Math.floor(l.rent * (1 + config.legalCapPercent / 100));
    return {
      id: i?.id ?? null, current: tl(l.rent), proposed: i ? tl(i.proposed_rent) : null, effective: i?.effective ?? null,
      legalCap: tl(cap), legalCapPercent: i ? Number(i.legal_cap_percent) : config.legalCapPercent, status: i ? i.status : 'none',
      percent: i ? Math.round((i.proposed_rent / i.current_rent - 1) * 1000) / 10 : null, ...(i?.response_note ? { responseNote: i.response_note } : {}),
    };
  };
  r.get('/leases/:id/rent-increase', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    return c.json(incOut(l, await one(db, 'SELECT * FROM rent_increases WHERE lease_id=$1 ORDER BY created_at DESC LIMIT 1', [l.id])));
  });
  r.post('/leases/:id/rent-increase', role('landlord'), async (c) => {
    const b = await body(c, z.object({ proposed: money, effective: isoDate }));
    const { l } = await leaseFor(db, c.get('user'), idParam(c), ['landlord']);
    const prop = kurus(b.proposed);
    const cap = Math.floor(l.rent * (1 + config.legalCapPercent / 100));
    if (prop <= l.rent) throw bad('Önerilen tutar mevcut kiradan yüksek olmalı.', 'invalid_amount');
    if (prop > cap) throw new HttpError(422, 'above_legal_cap', `Önerilen tutar yasal üst sınırı (%${config.legalCapPercent}, ${tlStr(cap)}) aşıyor.`, { legalCap: tl(cap) });
    if (b.effective <= today()) throw bad('Geçerlilik tarihi ileri bir tarih olmalı.', 'invalid_date');
    const pend = await one(db, `SELECT 1 FROM rent_increases WHERE lease_id=$1 AND status='proposed'`, [l.id]);
    if (pend) throw conflict('Bu kira için yanıt bekleyen bir artış önerisi var.', 'increase_pending');
    const row = await one(db, 'INSERT INTO rent_increases(lease_id,current_rent,proposed_rent,effective,legal_cap_percent) VALUES ($1,$2,$3,$4,$5) RETURNING *', [l.id, l.rent, prop, b.effective, config.legalCapPercent]);
    await notify(db, l.tenant_id, { title: 'Kira artışı bildirimi', body: 'Ev sahibiniz yeni dönem için bir kira tutarı önerdi.', kind: 'increase', link: 'M40' });
    return c.json(incOut(l, row), 201);
  });
  r.post('/rent-increases/:id/respond', role('tenant'), async (c) => {
    const b = await body(c, z.object({ accept: z.boolean(), note: z.string().max(1000).optional() }));
    const u = c.get('user');
    const inc = await one<any>(db, 'SELECT * FROM rent_increases WHERE id=$1', [idParam(c)]);
    if (!inc) throw notFound('Artış önerisi bulunamadı.');
    const { l } = await leaseFor(db, u, inc.lease_id, ['tenant']);
    if (inc.status !== 'proposed') throw conflict('Bu öneri zaten yanıtlandı.', 'already_responded');
    const row = await tx(db, async (cx) => {
      const upd = await one<any>(cx, `UPDATE rent_increases SET status=$2, response_note=$3, responded_at=now() WHERE id=$1 RETURNING *`, [inc.id, b.accept ? 'accepted' : 'rejected', b.note ?? null]);
      if (b.accept) {
        const bd = breakdown(inc.proposed_rent, Number(l.fee_rate));
        await cx.query(`UPDATE payments SET rent=$2, fee=$3, tax=$4, total=$5 WHERE lease_id=$1 AND status IN ('upcoming','due') AND kind='rent' AND due_date >= $6`, [l.id, bd.rent, bd.fee, bd.tax, bd.total, inc.effective]);
        if (inc.effective <= today()) {
          await cx.query('UPDATE leases SET rent=$2, fee=$3, tax=$4, total=$5 WHERE id=$1', [l.id, bd.rent, bd.fee, bd.tax, bd.total]);
          await snapshotTerms(cx, l.id, u.id, 'Kira artışı kabul edildi');
        }
      }
      await notify(cx, l.landlord_id, { title: b.accept ? 'Kira artışı kabul edildi' : 'Kira artışına itiraz edildi', body: `${l.t_name} · ${l.p_title}${b.note ? `: ${b.note.slice(0, 120)}` : ''}`, kind: 'increase', link: 'M55' });
      return upd;
    });
    return c.json(incOut(await loadLease(db, l.id), row));
  });

  // ---------- Çizelge ----------
  r.get('/leases/:id/timeline', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    const f = await one<any>(db, 'SELECT id FROM agent_files WHERE lease_id=$1 ORDER BY created_at DESC LIMIT 1', [l.id]);
    if (f) {
      const steps = await many(db, 'SELECT * FROM file_steps WHERE file_id=$1 ORDER BY idx', [f.id]);
      return c.json(steps.map((s) => ({ key: s.key, title: s.title, done: s.status === 'done', ...(s.at ? { at: iso(s.at) } : {}), ...(s.status === 'current' ? { current: true } : {}) })));
    }
    const steps = [
      { key: 'contract', title: 'Sözleşme', done: ['verified', 'uploaded', 'in_review'].includes(l.contract_status) },
      { key: 'deposit', title: 'Depozito', done: l.deposit_status === 'received' },
      { key: 'active', title: 'Kira başladı', done: l.status === 'active' },
    ];
    const cur = steps.findIndex((s) => !s.done);
    return c.json(steps.map((s, i) => ({ ...s, ...(i === cur ? { current: true } : {}) })));
  });
  return r;
}

/** Oturumsuz uçlar: ödeme bağlantısı ve 3DS onayı (oturum veya token'a bağlı). */
export function paymentPublic(db: DB, optUser: (c: any) => Promise<any>) {
  const r = new Hono<Env>();
  async function linkOf(token: string) {
    const lk = await one<any>(db, `SELECT k.*, p.*, k.token, k.expires_at AS k_exp, p.id AS pid, l.id AS lid, pr.title, ll.name AS l_name FROM payment_links k JOIN payments p ON p.id=k.payment_id JOIN leases l ON l.id=p.lease_id JOIN properties pr ON pr.id=l.property_id JOIN users ll ON ll.id=l.landlord_id WHERE k.token=$1`, [token]);
    if (!lk) throw notFound('Ödeme bağlantısı bulunamadı.');
    return lk;
  }
  r.get('/payment-links/:token', async (c) => {
    const lk = await linkOf(c.req.param('token'));
    const expired = iso(lk.k_exp)!.slice(0, 10) < today();
    const paid = lk.status === 'paid';
    return c.json({
      payment: paymentOut({ ...lk, id: lk.pid, lease_id: lk.lid }), landlordFirstName: String(lk.l_name).split(' ')[0], address: lk.title, expired, paid,
      expiresAt: iso(lk.k_exp),
    });
  });
  r.post('/payment-links/:token/pay', async (c) => {
    const b = await body(c, z.object({ card: z.object({ number: z.string(), exp: z.string(), holder: z.string().trim().min(2).max(80), cvc: z.string().optional() }) }));
    const lk = await linkOf(c.req.param('token'));
    if (iso(lk.k_exp)!.slice(0, 10) < today()) throw new HttpError(410, 'link_expired', 'Bu ödeme bağlantısının süresi dolmuş. Ev sahibinizden yeni bağlantı isteyin.');
    const digits = checkCard(b.card.number, b.card.exp);
    return c.json(await startPayment(db, { paymentId: lk.pid, card: { last4: digits.slice(-4) }, userId: null, linkToken: lk.token }));
  });
  r.post('/payments/:id/3ds', async (c) => {
    const b = await body(c, z.object({ sessionId: z.string().uuid(), code: z.string().max(10) }));
    const user = await optUser(c);
    return c.json(await confirm3ds(db, { paymentId: idParam(c), sessionId: b.sessionId, code: b.code, user }));
  });
  r.post('/payments/:id/cancel', async (c) => {
    const user = await optUser(c);
    const b = await c.req.json().catch(() => ({} as any));
    return c.json(await cancelPayment(db, { paymentId: idParam(c), user, linkToken: typeof b?.linkToken === 'string' ? b.linkToken : undefined }));
  });
  r.post('/payments/:id/cancel', async (c) => {
    const user = await optUser(c);
    const b = await c.req.json().catch(() => ({} as any));
    return c.json(await cancelPayment(db, { paymentId: idParam(c), user, linkToken: typeof b?.linkToken === 'string' ? b.linkToken : undefined }));
  });
  return r;
}
