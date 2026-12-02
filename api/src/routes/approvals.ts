import { Hono } from 'hono';
import { z } from 'zod';
import fs from 'node:fs';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one } from '../db/pool.ts';
import { forbidden, HttpError, notFound } from '../lib/errors.ts';
import { setting } from '../services/settings.ts';
import { body, idParam } from '../lib/validate.ts';
import { dateLabel, iso } from '../lib/dates.ts';
import { tl, tlStr } from '../lib/money.ts';
import { maskPhone } from '../lib/phone.ts';
import { LEASE_SQL, partyOf, increaseLabel } from '../services/model.ts';
import { approveApproval, defaultClauses, isMine, rejectApproval } from '../services/files.ts';

const TITLE: Record<string, string> = { terms: 'Kira şartlarını onayla', handover: 'Teslim tutanağını onayla', draft: 'Sözleşme taslağını onayla' };

export function approvalRoutes(db: DB) {
  const r = new Hono<Env>();
  const SQL = `SELECT a.*, f.file_no, f.agent_id, f.lease_id, f.stage, f.tenant_name, f.landlord_name, f.draft_clauses, f.draft_notes, p.title AS p_title, p.district AS p_district
    FROM approvals a JOIN agent_files f ON f.id=a.file_id JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id`;
  const shortSummary = (a: any) => a.step === 'terms' ? `${a.p_title} · kira şartları` : a.step === 'handover' ? `${a.p_title} · teslim tutanağı` : `${a.p_title} · sözleşme taslağı`;
  const out = (a: any) => ({ id: a.id, fileId: a.file_id, fileNo: a.file_no, step: a.step, party: a.party, status: a.status, title: TITLE[a.step], summary: shortSummary(a), address: a.p_title, createdAt: iso(a.created_at), ...(a.reason ? { reason: a.reason } : {}) });

  // Kimlik kapısı açıkken kimliğini doğrulamamış taraf onay veremez ve onay ayrıntısını göremez
  r.use('/approvals/:id/*', async (c, next) => {
    if (setting('identity_gate') >= 1 && c.req.param('id') !== 'mine') {
      const pending = await one(db, `SELECT 1 FROM file_members WHERE user_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord') AND identity_status IN ('pending','mismatch','disowned')`, [c.get('user').id]);
      if (pending) throw new HttpError(403, 'identity_required', 'Devam etmek için önce kimliğinizi kartınızı okutarak doğrulayın.');
    }
    await next();
  });
  r.get('/approvals/mine', async (c) => {
    const u = c.get('user');
    const rows = await many<any>(db, `${SQL} WHERE a.status='pending' AND (a.user_id=$1 OR a.phone=$2) AND f.stage<>'done' ORDER BY a.created_at DESC`, [u.id, u.phone]);
    return c.json(rows.map(out));
  });
  r.get('/approvals/:id', async (c) => {
    const u = c.get('user');
    const a = await one<any>(db, `${SQL} WHERE a.id=$1`, [idParam(c)]);
    if (!a) throw notFound('Onay kaydı bulunamadı.');
    if (!isMine(a, u) && a.agent_id !== u.id) throw forbidden('Bu onay kaydına erişim yetkiniz yok.');
    const l = await one<any>(db, `${LEASE_SQL} WHERE l.id=$1`, [a.lease_id]);
    const others = await many<any>(db, `SELECT party,status FROM approvals WHERE file_id=$1 AND step=$2 AND id<>$3`, [a.file_id, a.step, a.id]);
    const base: any = {
      ...out(a), agent: { name: l.a_name, office: l.a_office }, otherParty: others[0] ? { party: others[0].party, name: others[0].party === 'tenant' ? a.tenant_name : a.landlord_name, status: others[0].status } : null,
      phoneMasked: maskPhone(a.phone), codeHint: 'Telefonunuza gönderilen 6 haneli kodu girin.',
    };
    if (a.step === 'terms') {
      const months = Math.round((Date.parse(l.end_date) - Date.parse(l.start_date)) / 86400000 / 30.4);
      base.detail = { rows: [
        { label: 'Aylık kira', value: tlStr(l.rent) }, { label: 'Süre', value: `${months} ay · ${dateLabel(l.start_date)} – ${dateLabel(l.end_date)}` }, { label: 'Ödeme günü', value: `Her ayın ${l.pay_day}’si` },
        { label: 'Depozito', value: tlStr(l.deposit_amount) }, { label: 'Hizmet bedeli', value: `%${Math.round(Number(l.fee_rate) * 100)} · ${tlStr(l.fee)} (kiracı öder)` }, { label: 'Aylık toplam', value: `${tlStr(l.total)} (vergi dahil)` }, { label: 'Artış koşulu', value: increaseLabel(l) },
      ], rent: tl(l.rent), fee: tl(l.fee), tax: tl(l.tax), total: tl(l.total), deposit: tl(l.deposit_amount), startDate: l.start_date, endDate: l.end_date, payDay: l.pay_day };
    } else if (a.step === 'handover') {
      const h = await one<any>(db, `SELECT * FROM handovers WHERE lease_id=$1 AND kind='entry'`, [a.lease_id]);
      const rooms = h ? await many<any>(db, `SELECT r.*, (SELECT count(*)::int FROM handover_photos p WHERE p.handover_id=r.handover_id AND p.room_key=r.key AND p.phase='entry') AS n FROM handover_rooms r WHERE handover_id=$1 ORDER BY sort`, [h.id]) : [];
      const photos = await many<any>(db, `SELECT room_key, image FROM handover_photos WHERE handover_id=$1 AND phase='entry' ORDER BY taken_at`, [h?.id]);
      base.detail = {
        date: h?.date, rooms: rooms.map((x) => ({ key: x.key, name: x.name, note: x.note, condition: x.condition, photoCount: x.n, photos: photos.filter((p) => p.room_key === x.key).map((p) => p.image) })), meters: h?.meters ?? [], keysCount: h?.keys_count ?? null,
        deposit: { amount: tl(l.deposit_amount), status: l.deposit_status, label: `${tlStr(l.deposit_amount)} · ev sahibine ödendi` },
        inventoryCount: (await one<any>(db, 'SELECT count(*)::int n FROM inventory_items WHERE property_id=$1', [l.property_id]))!.n,
      };
    } else {
      base.detail = { clauses: a.draft_clauses ?? defaultClauses(l), notes: a.draft_notes ?? '', pages: 3 };
    }
    return c.json(base);
  });
  r.post('/approvals/:id/approve', async (c) => {
    const b = await body(c, z.object({ code: z.string().max(10).optional() }));
    return c.json(await approveApproval(db, c.get('user'), idParam(c), b.code));
  });
  r.post('/approvals/:id/reject', async (c) => {
    const b = await body(c, z.object({ reason: z.string().trim().min(3).max(1000) }));
    return c.json(await rejectApproval(db, c.get('user'), idParam(c), b.reason));
  });

  // ---------- Dosya (fotoğraf) sunumu ----------
  r.get('/files/:id', async (c) => {
    const u = c.get('user');
    const f = await one<any>(db, 'SELECT * FROM files WHERE id=$1', [idParam(c)]);
    if (!f) throw notFound('Dosya bulunamadı.');
    let ok = f.owner_id === u.id;
    if (!ok && f.lease_id) {
      const l = await one<any>(db, 'SELECT * FROM leases WHERE id=$1', [f.lease_id]);
      ok = !!l && !!partyOf(u, l);
    }
    if (!ok) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
    if (!fs.existsSync(f.path)) throw notFound('Dosya bulunamadı.');
    return new Response(new Uint8Array(fs.readFileSync(f.path)), { headers: { 'content-type': f.mime, 'cache-control': 'private, max-age=3600' } });
  });
  return r;
}
