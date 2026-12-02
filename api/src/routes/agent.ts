import { assertNotArchived } from '../services/privacy.ts';
import { logEvent, propertyKey, snapshotTerms } from '../services/filemodel.ts';
import { setting } from '../services/settings.ts';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import { role } from '../middleware.ts';
import { bad, conflict, forbidden, HttpError, notFound } from '../lib/errors.ts';
import { body, idParam, isoDate, money } from '../lib/validate.ts';
import { addMonths, dateLabel, demoNow, iso, today } from '../lib/dates.ts';
import { breakdown, kurus, tl, tlStr } from '../lib/money.ts';
import { PHONE_RE, normalizePhone, initials } from '../lib/phone.ts';
import { config } from '../config.ts';
import { egov } from '../adapters/index.ts';
import { notify } from '../services/notify.ts';
import { resolveImage } from '../services/images.ts';
import { LEASE_SQL, leaseOut, maskLicense, termLabel } from '../services/model.ts';
import { FILE_SQL, STEP_DEFS, activateLease, createApprovals, defaultClauses, ensureHandover, fileDetail, fileSummary, newInviteCode, setStage, syncSteps, STAGE_LABEL } from '../services/files.ts';
import { photoOut } from './tenant.ts';

const IMGS = ['E_bina_1.jpg', 'E_bina_2.jpg', 'E_bina_3.jpg', 'app-bina-4.jpg', 'app-bina-5.jpg', 'app-bina-6.jpg'];
const party = z.object({ name: z.string().trim().min(2).max(80), phone: z.string() });

export function agentRoutes(db: DB) {
  const r = new Hono<Env>();

  // ---------- Başvuru ----------
  r.post('/agent/apply', async (c) => {
    const b = await body(c, z.object({ office: z.string().trim().min(2).max(120), license: z.string().trim().min(3).max(30), city: z.string().trim().min(2).max(60) }));
    const u = c.get('user');
    const ex = await one(db, 'SELECT 1 FROM agents WHERE user_id=$1', [u.id]);
    if (ex) throw conflict('Danışman başvurunuz zaten var.', 'already_applied');
    await tx(db, async (cx) => {
      await cx.query('INSERT INTO agents(user_id,office,license,city) VALUES ($1,$2,$3,$4)', [u.id, b.office, b.license, b.city]);
      await cx.query(`UPDATE users SET roles = CASE WHEN 'agent' = ANY(roles) THEN roles ELSE array_append(roles,'agent') END WHERE id=$1`, [u.id]);
      await notify(cx, u.id, { title: 'Başvurunuz alındı', body: 'Danışman başvurunuz incelemeye alındı. Sonucu bildirimle ileteceğiz.', kind: 'system', link: 'A02' });
    });
    return c.json({ status: 'in_review' }, 201);
  });
  const appOut = (a: any) => ({
    status: a.status, office: a.office, license: a.license, city: a.city, appliedAt: iso(a.applied_at),
    steps: [
      { key: 'received', title: 'Başvuru alındı', done: true },
      { key: 'docs', title: 'Yetki belgesi kontrolü', done: a.status !== 'in_review', current: a.status === 'in_review' },
      { key: 'result', title: a.status === 'rejected' ? 'Başvuru reddedildi' : 'Onaylandı', done: a.status === 'approved' },
    ],
  });
  r.get('/agent/application', async (c) => {
    const a = await one(db, 'SELECT * FROM agents WHERE user_id=$1', [c.get('user').id]);
    if (!a) throw notFound('Danışman başvurusu bulunamadı.');
    return c.json(appOut(a));
  });
  r.post('/agent/application/demo-approve', async (c) => {
    if (!config.demo) throw forbidden();
    const a = await one<any>(db, `UPDATE agents SET status='approved', decided_at=now() WHERE user_id=$1 RETURNING *`, [c.get('user').id]);
    if (!a) throw notFound('Danışman başvurusu bulunamadı.');
    await notify(db, c.get('user').id, { title: 'Başvurunuz onaylandı', body: 'Anlaşmalı danışman olarak dosya açabilirsiniz.', kind: 'system', link: 'A03' });
    return c.json(appOut(a));
  });

  // ---------- Onaylı danışman şartı ----------
  const A = role('agent');
  const approved = async (c: any, next: any) => {
    const a = await one<any>(db, 'SELECT status FROM agents WHERE user_id=$1', [c.get('user').id]);
    if (!a) throw forbidden('Danışman olarak kayıtlı değilsiniz.');
    if (a.status === 'suspended') throw new HttpError(403, 'agent_suspended', 'Danışman hesabınız askıya alındı. Dosyalarınız yeni bir danışmana devredilecek; destek ekibiyle görüşün.');
    if (a.status !== 'approved') throw new HttpError(403, 'agent_not_approved', 'Danışman başvurunuz henüz onaylanmadı.');
    await next();
  };
  const AG = [A, approved] as const;

  async function agentCardOwn(userId: string) {
    const x = await one<any>(db, `SELECT u.id,u.name,a.office,a.license,a.rating,a.city,(SELECT count(*)::int FROM agent_files WHERE agent_id=u.id) AS n FROM users u JOIN agents a ON a.user_id=u.id WHERE u.id=$1`, [userId]);
    return { id: x.id, name: x.name, initials: initials(x.name), office: x.office, licenseMasked: maskLicense(x.license), city: x.city, rating: x.rating != null ? Number(x.rating) : null, fileCount: x.n, verified: true };
  }
  r.get('/agent/card', ...AG, async (c) => c.json(await agentCardOwn(c.get('user').id)));
  r.get('/agent/profile', A, async (c) => {
    const a = await one<any>(db, 'SELECT status FROM agents WHERE user_id=$1', [c.get('user').id]);
    if (!a) throw notFound('Danışman başvurusu bulunamadı.');
    return c.json({ ...(await agentCardOwn(c.get('user').id)), status: a.status });
  });

  async function ownFile(c: any, id: string) {
    const f = await one<any>(db, `${FILE_SQL} WHERE f.id=$1`, [id]);
    if (!f) throw notFound('Dosya bulunamadı.');
    if (f.agent_id !== c.get('user').id) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
    await assertNotArchived(db, f.lease_id);
    return f;
  }

  r.get('/agent/home', ...AG, async (c) => {
    const u = c.get('user');
    const files = await many<any>(db, `${FILE_SQL} WHERE f.agent_id=$1 ORDER BY f.file_no`, [u.id]);
    const sums = await Promise.all(files.map((f) => fileSummary(db, f)));
    const open = sums.filter((s) => s.stage !== 'done').length;
    const awaiting = sums.filter((s) => s.stage !== 'done' && s.awaitingApproval).length;
    const month = today().slice(0, 7);
    const comp = files.filter((f) => f.stage === 'done' && f.completed_at && iso(f.completed_at)!.slice(0, 7) === month).length;
    const todayItems: any[] = [];
    for (const f of files.filter((x) => x.stage === 'handover')) {
      const h = await one<any>(db, `SELECT date FROM handovers WHERE lease_id=$1 AND kind='entry'`, [f.lease_id]);
      if (h && h.date === today()) todayItems.push({ fileId: f.id, fileNo: f.file_no, time: '14:00', title: `${f.p_title} teslim günü`, desc: `${f.tenant_name} ve ${f.landlord_name} ile buluşma. Teslim tutanağını yerinde hazırlarsınız.` });
    }
    const awaitingList: any[] = [];
    for (const s of sums.filter((x) => x.stage !== 'done' && x.awaitingApproval)) {
      const ap = await many<any>(db, `SELECT party, step FROM approvals WHERE file_id=$1 AND status='pending'`, [s.id]);
      const p = ap[0]!;
      const who = p.party === 'tenant' ? `Kiracı ${s.tenantName}` : `Ev sahibi ${s.landlordName}`;
      const text = p.step === 'terms' ? `${who} şartları onaylamadı` : p.step === 'handover' ? `${who} teslim tutanağını okuyor` : `${who} sözleşme taslağını okuyor`;
      awaitingList.push({ fileId: s.id, fileNo: s.fileNo, address: s.address, party: p.party, step: p.step, text });
    }
    return c.json({ agent: await agentCardOwn(u.id), stats: { open, awaiting, completedThisMonth: comp }, today: todayItems, awaiting: awaitingList, files: sums });
  });

  r.get('/agent/files', ...AG, async (c) => {
    const stage = c.req.query('stage'); const filter = c.req.query('filter');
    const rows = await many<any>(db, `${FILE_SQL} WHERE f.agent_id=$1 ORDER BY f.file_no`, [c.get('user').id]);
    let sums = await Promise.all(rows.map((f) => fileSummary(db, f)));
    if (stage) sums = sums.filter((s) => s.stage === stage);
    if (filter === 'awaiting') sums = sums.filter((s) => s.awaitingApproval && s.stage !== 'done');
    return c.json(sums);
  });

  // ---------- Yeni dosya ----------
  r.post('/agent/files', ...AG, async (c) => {
    const b = await body(c, z.object({
      property: z.object({ address: z.string().trim().min(3).max(150), district: z.string().trim().min(2).max(60), type: z.string().trim().max(40).default('Konut'), floor: z.string().max(20).optional(), rooms: z.string().max(20).optional() }),
      terms: z.object({ rent: money, deposit: z.number().min(0).max(100_000_000), startDate: isoDate, endDate: isoDate, payDay: z.number().int().min(1).max(31), firstPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), increase: z.object({ type: z.enum(['inflation', 'percent', 'other']), value: z.string().trim().max(200).optional() }).optional() }),
      landlord: party, tenant: party,
    }));
    const u = c.get('user');
    const lp = normalizePhone(b.landlord.phone), tp = normalizePhone(b.tenant.phone);
    if (!PHONE_RE.test(lp) || !PHONE_RE.test(tp)) throw bad('Taraflardan birinin telefonu geçersiz.', 'invalid_phone');
    if (lp === tp) throw bad('Ev sahibi ve kiracı aynı kişi olamaz.', 'invalid_party');
    if (lp === u.phone || tp === u.phone) throw bad('Danışman dosyada taraf olamaz.', 'invalid_party');
    if (b.terms.endDate <= b.terms.startDate) throw bad('Bitiş tarihi başlangıçtan sonra olmalı.', 'invalid_date');
    const maxEnd = `${Number(b.terms.startDate.slice(0, 4)) + 10}${b.terms.startDate.slice(4)}`;
    if (b.terms.endDate > maxEnd) throw bad('Kira süresi en çok 10 yıl olabilir.', 'invalid_date');
    const inc = b.terms.increase;
    if (inc?.type === 'percent') {
      const n = Number((inc.value ?? '').replace(',', '.'));
      if (!/^\d{1,3}([.,]\d{1,2})?$/.test(inc.value ?? '') || !(n > 0 && n <= 100)) throw bad('Yıllık artış oranı 0 ile 100 arasında olmalı.', 'invalid_increase');
    }
    if (inc?.type === 'other' && (inc.value ?? '').length < 3) throw bad('Artış koşulunu en az 3 karakterle yazın.', 'invalid_increase');
    if (b.terms.firstPeriod && (b.terms.firstPeriod < b.terms.startDate.slice(0, 7) || b.terms.firstPeriod > b.terms.endDate.slice(0, 7))) throw bad('Sisteme alış dönemi sözleşme tarihleri arasında olmalı.', 'invalid_date');
    const incType = inc?.type ?? null, incValue = inc?.type === 'inflation' ? null : (inc?.value?.replace(',', '.') ?? null);
    // Mülk anahtarı: adres yazım farkı, farklı ev sahibi veya farklı emlakçı bu kuralı aşamaz (D1, D2). Diğer dosyanın kime ait olduğu söylenmez.
    const dup = await one(db, `SELECT 1 FROM leases WHERE property_key=$1 AND file_state<>'closed'`, [propertyKey(b.property.address, b.property.district)]);
    if (dup) throw conflict('Bu mülk için devam eden bir dosya zaten var.', 'duplicate_file');
    const id = await tx(db, async (cx) => {
      const mk = async (p: { name: string; phone: string }, ph: string, rl: string) => {
        let x = await one<any>(cx, 'SELECT * FROM users WHERE phone=$1 AND deleted_at IS NULL', [ph]);
        if (!x) { x = await one(cx, 'INSERT INTO users(phone,name,roles) VALUES ($1,$2,$3) RETURNING *', [ph, p.name, [rl]]); await cx.query('INSERT INTO notification_prefs(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [x.id]); }
        else await cx.query('UPDATE users SET roles = CASE WHEN $2 = ANY(roles) THEN roles ELSE array_append(roles,$2) END WHERE id=$1', [x.id, rl]);
        return x;
      };
      const ll = await mk(b.landlord, lp, 'landlord'), tt = await mk(b.tenant, tp, 'tenant');
      const nProps = (await one<any>(cx, 'SELECT count(*)::int n FROM properties WHERE owner_id=$1', [ll.id]))!.n;
      const rent = kurus(b.terms.rent), dep = kurus(b.terms.deposit);
      const prop = await one<any>(cx, 'INSERT INTO properties(owner_id,title,district,type,rent,deposit,pay_day,floor,rooms,image) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *', [ll.id, b.property.address, b.property.district, b.property.type, rent, dep, b.terms.payDay, b.property.floor ?? null, b.property.rooms ?? null, IMGS[nProps % IMGS.length]]);
      const bd = breakdown(rent);
      const lease = await one<any>(cx, `INSERT INTO leases(property_id,landlord_id,tenant_id,agent_id,rent,fee,tax,total,pay_day,start_date,end_date,status,deposit_amount,increase_type,increase_value,fee_rate,agent_share_rate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft',$12,$13,$14,$15,$16) RETURNING *`,
        [prop.id, ll.id, tt.id, u.id, bd.rent, bd.fee, bd.tax, bd.total, b.terms.payDay, b.terms.startDate, b.terms.endDate, dep, incType, incValue, setting('fee_rate'), setting('agent_share_rate')]);
      if (b.terms.firstPeriod) await cx.query('UPDATE leases SET onboarded_from=$2 WHERE id=$1', [lease.id, b.terms.firstPeriod]);
      const fno = await one<any>(cx, `SELECT 'DSY-' || extract(year from now())::int || '-' || lpad(nextval('file_no_seq')::text, 4, '0') AS n`);
      const f = await one<any>(cx, `INSERT INTO agent_files(file_no,agent_id,lease_id,stage,landlord_name,landlord_phone,tenant_name,tenant_phone) VALUES ($1,$2,$3,'invited',$4,$5,$6,$7) RETURNING *`, [fno.n, u.id, lease.id, b.landlord.name, lp, b.tenant.name, tp]);
      await logEvent(cx, lease.id, u.id, 'file_created', { fileNo: fno.n });
      await snapshotTerms(cx, lease.id, u.id, 'Dosya açıldı');
      await syncSteps(cx, f.id);
      await ensureHandover(cx, lease.id, b.terms.startDate);
      await createApprovals(cx, f.id, 'terms');
      const inv: Record<string, string> = {};
      for (const [rl, p, ph] of [['landlord', b.landlord, lp], ['tenant', b.tenant, tp]] as const) {
        const code = await newInviteCode(cx); inv[rl] = code;
        await cx.query(`INSERT INTO invites(code,property_id,lease_id,file_id,inviter_id,role,name,phone,sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [code, prop.id, lease.id, f.id, u.id, rl, p.name, ph, today()]);
      }
      await notify(cx, tt.id, { title: 'Kira dosyası daveti', body: `${u.name} sizi ${b.property.address} için bir kira dosyasına davet etti. Şartları inceleyip onaylayın.`, kind: 'approval', link: 'M72' });
      await notify(cx, ll.id, { title: 'Kira dosyası daveti', body: `${u.name} ${b.property.address} için kira şartlarını hazırladı. Şartları inceleyip onaylayın.`, kind: 'approval', link: 'M73' });
      await cx.query(`INSERT INTO documents(file_id,lease_id,kind,value,created_by) VALUES ($1,$2,'invite_codes',$3,$4)`, [f.id, lease.id, JSON.stringify(inv), u.id]);
      return f.id as string;
    });
    const f = await one<any>(db, `${FILE_SQL} WHERE f.id=$1`, [id]);
    const inv = await many<any>(db, `SELECT code, role FROM invites WHERE file_id=$1`, [id]);
    return c.json({ ...(await fileDetail(db, f)), invites: inv.map((i) => ({ role: i.role, code: i.code, link: `https://anahtar.app/davet/${i.code}` })) }, 201);
  });
  r.get('/agent/files/:id', ...AG, async (c) => {
    const f = await ownFile(c, idParam(c));
    const inv = await many<any>(db, `SELECT code, role, status FROM invites WHERE file_id=$1`, [f.id]);
    return c.json({ ...(await fileDetail(db, f)), invites: inv.map((i) => ({ role: i.role, code: i.code, status: i.status, link: `https://anahtar.app/davet/${i.code}` })) });
  });
  r.post('/agent/files/:id/terms/resend', ...AG, async (c) => {
    const f = await ownFile(c, idParam(c));
    if (!['invited', 'terms'].includes(f.stage)) throw conflict('Şartlar bu aşamada yeniden gönderilemez.', 'wrong_stage');
    await createApprovals(db, f.id, 'terms');
    for (const ph of [f.tenant_phone, f.landlord_phone]) { const x = await one<any>(db, 'SELECT id FROM users WHERE phone=$1', [ph]); await notify(db, x?.id, { title: 'Kira şartları yeniden onayınızda', body: `${f.p_title} için şartlar güncellendi.`, kind: 'approval', link: ph === f.tenant_phone ? 'M72' : 'M73' }); }
    return c.json(await fileDetail(db, (await one<any>(db, `${FILE_SQL} WHERE f.id=$1`, [f.id]))!));
  });

  // ---------- Teslim ----------
  async function handoverOf(f: any) {
    const h = await ensureHandover(db, f.lease_id, today());
    return h;
  }
  async function handoverView(f: any) {
    const h = await handoverOf(f);
    const rooms = await many<any>(db, 'SELECT * FROM handover_rooms WHERE handover_id=$1 ORDER BY sort', [h.id]);
    const photos = await many<any>(db, `SELECT * FROM handover_photos WHERE handover_id=$1 AND phase='entry' ORDER BY taken_at`, [h.id]);
    const l = await one<any>(db, 'SELECT * FROM leases WHERE id=$1', [f.lease_id]);
    const inv = await many<any>(db, 'SELECT * FROM inventory_items WHERE property_id=$1 ORDER BY sort', [l.property_id]);
    const roomsOut = rooms.map((x) => ({ key: x.key, name: x.name, note: x.note, condition: x.condition, done: x.done, photos: photos.filter((p) => p.room_key === x.key).map(photoOut) }));
    const meters = h.meters as any[];
    const checklist: any[] = [];
    for (const ro of roomsOut.filter((x) => x.key !== 'sayaclar')) {
      const n = ro.photos.length;
      checklist.push({ key: ro.key, title: ro.name, desc: n ? `${n} fotoğraf · ${ro.note ? 'Not var' : 'Not yok'}` : 'Henüz fotoğraf yok', photoCount: n, status: ro.done ? 'done' : n ? 'now' : 'todo' });
    }
    const mph = roomsOut.find((x) => x.key === 'sayaclar')?.photos.length ?? 0;
    checklist.push({ key: 'sayaclar', title: 'Sayaçlar', desc: 'Elektrik, su, doğalgaz', photoCount: mph, status: meters.length >= 3 ? 'done' : meters.length ? 'now' : 'todo' });
    checklist.push({ key: 'demirbas', title: 'Demirbaş', desc: inv.length ? inv.slice(0, 3).map((i) => i.name.split(' ')[0]).join(', ') : 'Kombi, klima, buzdolabı', status: inv.length ? 'done' : 'todo' });
    checklist.push({ key: 'depozito', title: 'Depozito', desc: 'Dekont ve tutar', status: l.deposit_status === 'received' && l.deposit_receipt_uploaded_at ? 'done' : 'todo' });
    return { h, rooms: roomsOut, meters, inv, lease: l, checklist };
  }
  r.get('/agent/files/:id/handover', ...AG, async (c) => {
    const f = await ownFile(c, idParam(c));
    const v = await handoverView(f);
    const doneN = v.checklist.filter((x) => x.status === 'done').length;
    return c.json({
      id: v.h.id, status: v.h.status, date: v.h.date, fileNo: f.file_no, address: f.p_title, rooms: v.rooms, meters: v.meters, keysCount: v.h.keys_count ?? null,
      signedByTenant: v.h.signed_by_tenant, signedByLandlord: v.h.signed_by_landlord, checklist: v.checklist, progress: { done: doneN, total: v.checklist.length },
      inventory: v.inv.map((i) => ({ id: i.id, name: i.name, detail: i.detail, status: i.status, image: i.image })),
      deposit: { amount: tl(v.lease.deposit_amount), status: v.lease.deposit_status, receiptUploaded: !!v.lease.deposit_receipt_uploaded_at },
    });
  });
  async function editableHandover(f: any) {
    if (f.stage !== 'handover') throw conflict('Teslim tutanağı şu an düzenlemeye açık değil.', 'wrong_stage');
    const h = await handoverOf(f);
    if (h.status === 'pending_approval') throw conflict('Tutanak onaya gönderildi; düzenlenemez.', 'locked');
    return h;
  }
  r.put('/agent/files/:id/handover/rooms/:roomKey', ...AG, async (c) => {
    const b = await body(c, z.object({ condition: z.enum(['ok', 'note']), note: z.string().max(1000).default(''), done: z.boolean().default(true) }));
    const f = await ownFile(c, idParam(c));
    const h = await editableHandover(f);
    const row = await one<any>(db, 'UPDATE handover_rooms SET condition=$3, note=$4, done=$5 WHERE handover_id=$1 AND key=$2 RETURNING *', [h.id, c.req.param('roomKey'), b.condition, b.note, b.done]);
    if (!row) throw notFound('Oda bulunamadı.');
    return c.json({ key: row.key, name: row.name, condition: row.condition, note: row.note, done: row.done });
  });
  r.post('/agent/files/:id/handover/rooms/:roomKey/photos', ...AG, async (c) => {
    const b = await body(c, z.object({ imageBase64: z.string().max(12_000_000).optional(), demoImage: z.string().max(80).optional(), lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(), note: z.string().max(200).optional() }));
    const f = await ownFile(c, idParam(c));
    const h = await editableHandover(f);
    const ro = await one(db, 'SELECT 1 FROM handover_rooms WHERE handover_id=$1 AND key=$2', [h.id, c.req.param('roomKey')]);
    if (!ro) throw notFound('Oda bulunamadı.');
    const image = await resolveImage(db, c.get('user').id, f.lease_id, b);
    const row = await one(db, `INSERT INTO handover_photos(handover_id,room_key,phase,image,note,taken_at,lat,lng,created_by) VALUES ($1,$2,'entry',$3,$4,demo_now(),$5,$6,$7) RETURNING *`, [h.id, c.req.param('roomKey'), image, b.note ?? null, b.lat ?? null, b.lng ?? null, c.get('user').id]);
    return c.json(photoOut(row), 201);
  });
  r.put('/agent/files/:id/handover/meters', ...AG, async (c) => {
    let json: unknown; try { json = await c.req.json(); } catch { json = null; }
    const m = z.array(z.object({ kind: z.string().trim().min(2).max(30), value: z.union([z.string().max(30), z.number()]) })).min(1).max(6).safeParse(json);
    if (!m.success) throw bad('Sayaç bilgileri geçersiz.');
    const f = await ownFile(c, idParam(c));
    const h = await editableHandover(f);
    await db.query('UPDATE handovers SET meters=$2 WHERE id=$1', [h.id, JSON.stringify(m.data.map((x) => ({ kind: x.kind, value: String(x.value) })))]);
    return c.json(m.data.map((x) => ({ kind: x.kind, value: String(x.value) })));
  });
  r.post('/agent/files/:id/handover/inventory', ...AG, async (c) => {
    let json: unknown; try { json = await c.req.json(); } catch { json = null; }
    const m = z.array(z.object({ name: z.string().trim().min(2).max(80), detail: z.string().max(120).default(''), status: z.string().max(40).default('Çalışıyor'), notes: z.string().max(500).optional() })).min(1).max(40).safeParse(json);
    if (!m.success) throw bad('Demirbaş bilgileri geçersiz.');
    const f = await ownFile(c, idParam(c));
    const h = await editableHandover(f);
    const l = await one<any>(db, 'SELECT * FROM leases WHERE id=$1', [f.lease_id]);
    await tx(db, async (cx) => {
      let n = (await one<any>(cx, 'SELECT count(*)::int n FROM inventory_items WHERE property_id=$1', [l.property_id]))!.n;
      for (const it of m.data) {
        const ex = await one<any>(cx, 'SELECT id FROM inventory_items WHERE property_id=$1 AND lower(name)=lower($2)', [l.property_id, it.name]);
        if (ex) await cx.query('UPDATE inventory_items SET detail=$2, status=$3, notes=COALESCE($4,notes) WHERE id=$1', [ex.id, it.detail, it.status, it.notes ?? null]);
        else await cx.query('INSERT INTO inventory_items(property_id,name,detail,status,notes,sort) VALUES ($1,$2,$3,$4,$5,$6)', [l.property_id, it.name, it.detail, it.status, it.notes ?? null, n++]);
      }
    });
    void h;
    return c.json((await many(db, 'SELECT id,name,detail,status,image,notes FROM inventory_items WHERE property_id=$1 ORDER BY sort', [l.property_id])));
  });
  r.post('/agent/files/:id/deposit-receipt', ...AG, async (c) => {
    const b = await body(c, z.object({ amount: money, method: z.string().trim().min(2).max(40), reference: z.string().trim().max(60).default(''), imageBase64: z.string().max(12_000_000).optional(), demoImage: z.string().max(80).optional() }));
    const f = await ownFile(c, idParam(c));
    const l = await one<any>(db, 'SELECT * FROM leases WHERE id=$1', [f.lease_id]);
    if (kurus(b.amount) !== Number(l.deposit_amount)) throw new HttpError(422, 'deposit_mismatch', `Dekont tutarı dosyadaki depozitoyla (${tlStr(l.deposit_amount)}) uyuşmuyor.`);
    const img = b.imageBase64 || b.demoImage ? await resolveImage(db, c.get('user').id, l.id, b, 'receipt') : null;
    await db.query(`UPDATE leases SET deposit_status='received', deposit_received_at=$2, deposit_recorded_at=COALESCE(deposit_recorded_at,$2), deposit_receipt_uploaded_at=$2, deposit_method=$3, deposit_reference=$4, deposit_receipt_image=COALESCE($5,deposit_receipt_image) WHERE id=$1`, [l.id, today(), b.method, b.reference, img]);
    await notify(db, l.landlord_id, { title: 'Depozito kaydı oluşturuldu', body: `${tlStr(l.deposit_amount)} tutarındaki depozito dosyaya kaydedildi.`, kind: 'file', link: 'M52' });
    await notify(db, l.tenant_id, { title: 'Depozito kaydı oluşturuldu', body: `${tlStr(l.deposit_amount)} tutarındaki depozitonuz dosyanıza kaydedildi.`, kind: 'file', link: 'M30' });
    return c.json({ status: 'received', amount: tl(l.deposit_amount), receivedAt: today(), receiptImage: img });
  });
  async function summary(f: any) {
    const v = await handoverView(f);
    const missing: string[] = [];
    for (const ro of v.rooms.filter((x) => x.key !== 'sayaclar')) if (!ro.photos.length) missing.push(`${ro.name}: en az bir fotoğraf gerekli`);
    if (v.meters.length < 1) missing.push('Sayaç endeksleri girilmedi');
    if (v.lease.deposit_status !== 'received') missing.push('Depozito dekontu girilmedi');
    const photoCount = v.rooms.reduce((s, x) => s + x.photos.length, 0);
    return {
      fileNo: f.file_no, address: `${f.p_title}, ${f.p_district}`, status: v.h.status,
      rooms: v.rooms.map((x) => ({ key: x.key, name: x.name, photoCount: x.photos.length, note: x.note, condition: x.condition, label: `${x.name} · ${x.photos.length} fotoğraf` })),
      roomCount: v.rooms.filter((x) => x.key !== 'sayaclar').length, photoCount, meters: v.meters,
      inventory: { count: v.inv.length, notes: v.inv.filter((i) => i.notes).length }, keysCount: v.h.keys_count ?? null,
      deposit: { amount: tl(v.lease.deposit_amount), status: v.lease.deposit_status, receiptUploaded: !!v.lease.deposit_receipt_uploaded_at },
      ready: missing.length === 0, missing,
    };
  }
  r.get('/agent/files/:id/handover/summary', ...AG, async (c) => c.json(await summary(await ownFile(c, idParam(c)))));
  r.post('/agent/files/:id/handover/finish', ...AG, async (c) => {
    const f = await ownFile(c, idParam(c));
    const h = await editableHandover(f);
    const s = await summary(f);
    if (!s.ready) throw conflict('Tutanak henüz tamamlanmadı.', 'not_ready', { missing: s.missing });
    await tx(db, async (cx) => {
      await cx.query(`UPDATE handovers SET status='pending_approval', finished_at=now(), signed_by_tenant=false, signed_by_landlord=false WHERE id=$1`, [h.id]);
      await createApprovals(cx, f.id, 'handover');
      for (const [ph, link] of [[f.tenant_phone, 'M74'], [f.landlord_phone, 'M75']] as const) {
        const x = await one<any>(cx, 'SELECT id FROM users WHERE phone=$1', [ph]);
        await notify(cx, x?.id, { title: 'Teslim tutanağı onayınızda', body: `${f.p_title} teslim tutanağını inceleyip kodla onaylayın.`, kind: 'approval', link });
      }
    });
    return c.json({ ...(await summary(f)), status: 'pending_approval' });
  });

  // ---------- Sözleşme taslağı ----------
  async function draftView(f: any) {
    const l = await one<any>(db, `${LEASE_SQL} WHERE l.id=$1`, [f.lease_id]);
    const aps = await many<any>(db, `SELECT * FROM approvals WHERE file_id=$1 AND step='draft'`, [f.id]);
    const status = !aps.length ? 'none' : aps.some((a) => a.status === 'rejected') ? 'needs_changes' : aps.every((a) => a.status === 'approved') ? 'approved' : 'pending';
    return { fileNo: f.file_no, status, generatedFrom: 'template', clauses: f.draft_clauses ?? defaultClauses(l), notes: f.draft_notes ?? '', sentAt: f.draft_sent_at ? iso(f.draft_sent_at) : null, pages: 3, address: `${f.p_title}, ${f.p_district}` };
  }
  r.get('/agent/files/:id/contract-draft', ...AG, async (c) => c.json(await draftView(await ownFile(c, idParam(c)))));
  r.post('/agent/files/:id/contract-draft', ...AG, async (c) => {
    const b = await body(c, z.object({ clauses: z.array(z.object({ no: z.number().int().optional(), title: z.string().trim().min(2).max(120), text: z.string().trim().min(2).max(3000) })).min(1).max(40).optional(), notes: z.string().max(2000).optional() }));
    const f = await ownFile(c, idParam(c));
    if (f.stage !== 'draft') throw conflict('Sözleşme taslağı, teslim tutanağı onaylandıktan sonra hazırlanır.', 'wrong_stage');
    const l = await one<any>(db, `${LEASE_SQL} WHERE l.id=$1`, [f.lease_id]);
    const clauses = (b.clauses ?? defaultClauses(l)).map((x, i) => ({ no: i + 1, title: x.title, text: x.text }));
    await tx(db, async (cx) => {
      await cx.query('UPDATE agent_files SET draft_clauses=$2, draft_notes=$3, draft_sent_at=now() WHERE id=$1', [f.id, JSON.stringify(clauses), b.notes ?? '']);
      await createApprovals(cx, f.id, 'draft');
      for (const [ph, link] of [[f.tenant_phone, 'M76'], [f.landlord_phone, 'M77']] as const) {
        const x = await one<any>(cx, 'SELECT id FROM users WHERE phone=$1', [ph]);
        await notify(cx, x?.id, { title: 'Sözleşme taslağı onayınızda', body: `${f.p_title} için hazırlanan sözleşme taslağını inceleyin.`, kind: 'approval', link });
      }
    });
    return c.json(await draftView((await one<any>(db, `${FILE_SQL} WHERE f.id=$1`, [f.id]))!), 201);
  });

  // ---------- e-Devlet / tamamla ----------
  async function submitBarcode(f: any, userId: string, barcode: string) {
    if (f.stage !== 'egov') throw conflict('e-Devlet barkodu, sözleşme taslağı onaylandıktan sonra yüklenir.', 'wrong_stage');
    const v = await egov.validate(barcode);
    if (!v.valid) throw new HttpError(422, 'invalid_barcode', 'Barkod doğrulanamadı. En az 16 haneli barkodu kontrol edin.');
    await tx(db, async (cx) => {
      await cx.query(`DELETE FROM documents WHERE file_id=$1 AND kind='egov_barcode'`, [f.id]);
      await cx.query(`INSERT INTO documents(file_id,lease_id,kind,value,created_by) VALUES ($1,$2,'egov_barcode',$3,$4)`, [f.id, f.lease_id, barcode.replace(/\s+/g, ''), userId]);
      await syncSteps(cx, f.id);
      await notify(cx, f.agent_id, { title: 'e-Devlet barkodu yüklendi', body: `${f.file_no}: barkod doğrulandı, dosya incelemeye hazır.`, kind: 'file', link: 'A08' });
    });
    return { kind: 'egov_barcode', valid: true, fileNo: f.file_no };
  }
  r.post('/agent/files/:id/egov', ...AG, async (c) => {
    const b = await body(c, z.object({ barcode: z.string().trim().min(4).max(60) }));
    return c.json(await submitBarcode(await ownFile(c, idParam(c)), c.get('user').id, b.barcode), 201);
  });
  r.post('/files/:fileId/egov-barcode', async (c) => {
    const b = await body(c, z.object({ barcode: z.string().trim().min(4).max(60) }));
    const u = c.get('user');
    const f = await one<any>(db, `${FILE_SQL} WHERE f.id=$1`, [idParam(c, 'fileId')]);
    if (!f) throw notFound('Dosya bulunamadı.');
    if (f.tenant_phone !== u.phone && f.landlord_phone !== u.phone) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
    return c.json(await submitBarcode(f, u.id, b.barcode), 201);
  });
  r.post('/agent/files/:id/complete', ...AG, async (c) => {
    const f = await ownFile(c, idParam(c));
    if (f.stage === 'done') throw conflict('Dosya zaten tamamlandı.', 'already_done');
    const out = await tx(db, async (cx) => {
      await cx.query('SELECT 1 FROM agent_files WHERE id=$1 FOR UPDATE', [f.id]);
      const missing: string[] = [];
      const aps = await many<any>(cx, 'SELECT * FROM approvals WHERE file_id=$1', [f.id]);
      for (const step of ['terms', 'handover', 'draft'] as const) for (const pty of ['tenant', 'landlord'] as const) {
        const a = aps.find((x) => x.step === step && x.party === pty);
        if (!a || a.status !== 'approved') missing.push(`${pty === 'tenant' ? 'Kiracı' : 'Ev sahibi'} ${step === 'terms' ? 'şartları' : step === 'handover' ? 'teslim tutanağını' : 'sözleşme taslağını'} onaylamadı`);
      }
      const l = await one<any>(cx, 'SELECT * FROM leases WHERE id=$1', [f.lease_id]);
      if (l.deposit_status !== 'received') missing.push('Depozito dekontu girilmedi');
      if (!(await one(cx, `SELECT 1 FROM documents WHERE file_id=$1 AND kind='egov_barcode'`, [f.id]))) missing.push('e-Devlet barkodu yüklenmedi');
      if (missing.length) throw conflict('Dosya tamamlanamaz: eksik adımlar var.', 'not_ready', { missing });
      await cx.query(`UPDATE agent_files SET stage='done', completed_at=demo_now(), needs_changes=false WHERE id=$1`, [f.id]);
      await syncSteps(cx, f.id);
      await activateLease(cx, f.lease_id);
      for (const uid of [l.tenant_id, l.landlord_id]) await notify(cx, uid, { title: 'Kira dosyanız tamamlandı', body: `${f.p_title} kira dosyası onaylandı. ${uid === l.tenant_id ? 'Kira ödemeniz açıldı.' : 'Kira ödemeleri en geç 3 iş günü içinde hesabınıza aktarılır.'}`, kind: 'file', link: uid === l.tenant_id ? 'M28' : 'M45' });
      await notify(cx, f.agent_id, { title: 'Dosya tamamlandı', body: `${f.file_no} · ${f.p_title} tamamlandı.`, kind: 'file', link: 'A16' });
      return true;
    });
    void out;
    return c.json(await fileDetail(db, (await one<any>(db, `${FILE_SQL} WHERE f.id=$1`, [f.id]))!));
  });

  return r;
}
