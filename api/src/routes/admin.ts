import { listSettings, updateSetting } from '../services/settings.ts';
import { transition, logEvent } from '../services/filemodel.ts';
import { transferFile } from '../services/agentops.ts';
import { runDaily } from '../services/jobs.ts';
import { failPayout, payEarnings, reverseEarning } from '../services/finance.ts';
import { loadHolidays } from '../services/settings.ts';
import { conflict } from '../lib/errors.ts';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import { config } from '../config.ts';
import { forbidden, notFound } from '../lib/errors.ts';
import { body, idParam } from '../lib/validate.ts';
import { today } from '../lib/dates.ts';
import { activateLease } from '../services/files.ts';
import { notify } from '../services/notify.ts';
import { tlStr } from '../lib/money.ts';
import crypto from 'node:crypto';

export function adminRoutes(db: DB) {
  const r = new Hono<Env>();
  r.use('/admin/*', async (c, next) => {
    const k = c.req.header('x-admin-key') ?? '';
    const a = Buffer.from(k), b = Buffer.from(config.adminKey);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw forbidden('Yönetici anahtarı geçersiz.');
    await next();
  });
  r.get('/admin/settings', async (c) => c.json(await listSettings(db)));
  r.put('/admin/settings/:key', async (c) => {
    const b = await body(c, z.object({ value: z.number() }));
    await updateSetting(db, c.req.param('key'), b.value);
    return c.json(await listSettings(db));
  });
  r.post('/admin/leases/:id/state', async (c) => {
    const b = await body(c, z.object({ to: z.enum(['preparing', 'awaiting', 'active', 'ending', 'closed', 'suspended', 'identity_mismatch']), reason: z.string().trim().min(3).max(200) }));
    const id = idParam(c);
    await tx(db, (cx) => transition(cx, id, b.to, null, b.reason));
    return c.json({ id, state: b.to });
  });
  r.post('/admin/files/:id/transfer', async (c) => {
    const b = await body(c, z.object({ toPhone: z.string().min(10).max(20) }));
    const id = idParam(c);
    return c.json(await tx(db, (cx) => transferFile(cx, id, b.toPhone, null, false)));
  });
  r.post('/admin/jobs/daily', async (c) => {
    const b = await body(c, z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }));
    return c.json(await runDaily(db, b.date));
  });
  r.get('/admin/overview', async (c) => {
    const q = async (s: string) => (await one<any>(db, s))!.n as number;
    return c.json({
      users: await q('SELECT count(*)::int n FROM users WHERE deleted_at IS NULL'), leases: await q('SELECT count(*)::int n FROM leases'), files: await q('SELECT count(*)::int n FROM agent_files'),
      payments: await q('SELECT count(*)::int n FROM payments'), paidPayments: await q(`SELECT count(*)::int n FROM payments WHERE status='paid'`),
      pendingReview: await q(`SELECT count(*)::int n FROM leases WHERE contract_status IN ('uploaded','in_review')`), pendingAgents: await q(`SELECT count(*)::int n FROM agents WHERE status='in_review'`),
      scheduledPayouts: await q(`SELECT count(*)::int n FROM payouts WHERE status='scheduled'`), today: today(),
    });
  });
  r.post('/admin/leases/:id/verify-contract', async (c) => {
    const id = idParam(c);
    const l = await one<any>(db, 'SELECT l.*, p.title FROM leases l JOIN properties p ON p.id=l.property_id WHERE l.id=$1', [id]);
    if (!l) throw notFound('Kira dosyası bulunamadı.');
    await tx(db, async (cx) => {
      await cx.query(`UPDATE leases SET contract_status='verified', contract_verified_at=now(), docs_requested=false WHERE id=$1`, [id]);
      if (l.tenant_id && l.status !== 'active') await activateLease(cx, id);
      for (const uid of [l.landlord_id, l.tenant_id]) await notify(cx, uid, { title: 'Sözleşmeniz doğrulandı', body: `${l.title} sözleşme kaydınız doğrulandı.`, kind: 'file', link: 'M29' });
    });
    return c.json({ ok: true, contractStatus: 'verified' });
  });
  r.post('/admin/leases/:id/request-docs', async (c) => {
    const b = await body(c, z.object({ reason: z.string().trim().min(3).max(500) }));
    const l = await one<any>(db, 'SELECT l.*, p.title FROM leases l JOIN properties p ON p.id=l.property_id WHERE l.id=$1', [idParam(c)]);
    if (!l) throw notFound('Kira dosyası bulunamadı.');
    await db.query(`UPDATE leases SET docs_requested=true, contract_note=$2 WHERE id=$1`, [l.id, b.reason]);
    await notify(db, l.landlord_id, { title: 'Ek belge istendi', body: `${l.title} için ek belge istendi.`, kind: 'file', link: 'M48' });
    return c.json({ ok: true });
  });
  r.post('/admin/payouts/run', async (c) => {
    // IBAN'ı doğrulanmamış (veya hiç olmayan) ev sahibinin aktarımı bekler
    const rows = await many<any>(db, `UPDATE payouts SET status='sent', sent_at=$1 WHERE status='scheduled' AND due_by <= $1 AND EXISTS (SELECT 1 FROM landlord_accounts a WHERE a.user_id=payouts.landlord_id AND a.verified) RETURNING *`, [today()]);
    for (const p of rows) await notify(db, p.landlord_id, { title: 'Kira bedeli hesabınıza aktarıldı', body: `${tlStr(p.amount)} hesabınıza gönderildi.`, kind: 'payment', link: 'M51' });
    return c.json({ sent: rows.length });
  });
  r.post('/admin/payouts/:id/fail', async (c) => {
    const b = await body(c, z.object({ reason: z.string().trim().min(3).max(120) }));
    const id = idParam(c);
    await tx(db, (cx) => failPayout(cx, id, b.reason));
    return c.json({ ok: true });
  });
  r.post('/admin/earnings/run', async (c) => c.json(await payEarnings(db)));
  r.get('/admin/holidays', async (c) => c.json(await many(db, `SELECT to_char(day,'YYYY-MM-DD') AS day, name FROM holidays ORDER BY day`)));
  r.post('/admin/holidays', async (c) => {
    const b = await body(c, z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), name: z.string().trim().min(2).max(80) }));
    await db.query('INSERT INTO holidays(day,name) VALUES ($1,$2) ON CONFLICT (day) DO UPDATE SET name=EXCLUDED.name', [b.day, b.name]);
    await loadHolidays(db);
    return c.json({ ok: true });
  });
  r.delete('/admin/holidays/:day', async (c) => { await db.query('DELETE FROM holidays WHERE day=$1', [c.req.param('day')]); await loadHolidays(db); return c.json({ ok: true }); });
  /** Çift çekim veya iptalde ödemeyi iade eder: planlı aktarım kaldırılır (gönderilmişse geri alınamaz), danışman payı geri düşülür. */
  r.post('/admin/payments/:id/refund', async (c) => {
    const b = await body(c, z.object({ note: z.string().trim().min(3).max(200) }));
    const id = idParam(c);
    await tx(db, async (cx) => {
      const p = await one<any>(cx, 'SELECT * FROM payments WHERE id=$1 FOR UPDATE', [id]);
      if (!p) throw notFound('Ödeme bulunamadı.');
      if (p.status !== 'paid') throw conflict('Yalnız ödenmiş ödeme iade edilebilir.', 'not_paid');
      const po = await one<any>(cx, 'SELECT * FROM payouts WHERE payment_id=$1', [id]);
      if (po && po.status !== 'scheduled' && po.status !== 'failed') throw conflict('Aktarım ev sahibine gönderilmiş; iade edilemez.', 'payout_sent');
      if (po) await cx.query('DELETE FROM payouts WHERE id=$1', [po.id]);
      await cx.query(`UPDATE payments SET status='refunded', refunded_at=now(), refund_note=$2 WHERE id=$1`, [id, b.note]);
      await reverseEarning(cx, id);
      const l = await one<any>(cx, 'SELECT tenant_id FROM leases WHERE id=$1', [p.lease_id]);
      await notify(cx, l?.tenant_id, { title: 'Ödemeniz iade edildi', body: `${tlStr(p.total)} tutarındaki ödemeniz iade edildi: ${b.note}`, kind: 'payment' });
    });
    return c.json({ ok: true });
  });
  /** Danışman hesabını askıya alır (lisans iptali gibi): yeni işlem yapamaz; taraflar ve yürüyen ödemeler etkilenmez, dosyalar devredilmek üzere işaretlenir (D4). */
  r.post('/admin/agents/:id/suspend', async (c) => {
    const b = await body(c, z.object({ reason: z.string().trim().min(3).max(200) }));
    const id = idParam(c);
    await tx(db, async (cx) => {
      const a = await one<any>(cx, `UPDATE agents SET status='suspended' WHERE user_id=$1 AND status='approved' RETURNING user_id`, [id]);
      if (!a) throw notFound('Onaylı danışman bulunamadı.');
      await notify(cx, id, { title: 'Hesabınız askıya alındı', body: b.reason, kind: 'system' });
      for (const f of await many<any>(cx, `SELECT f.lease_id, f.file_no, p.title FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE f.agent_id=$1 AND l.file_state<>'closed'`, [id])) {
        await logEvent(cx, f.lease_id, null, 'agent_suspended', { reason: b.reason });
        for (const m of await many<any>(cx, `SELECT user_id FROM file_members WHERE lease_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord')`, [f.lease_id]))
          await notify(cx, m.user_id, { title: 'Danışmanınız değişecek', body: `${f.title} dosyanızın danışmanının hesabı askıya alındı. Ödemeleriniz ve erişiminiz sürüyor; yeni danışman atanacak.`, kind: 'file' });
      }
    });
    return c.json({ ok: true });
  });
  r.post('/admin/agents/:id/reinstate', async (c) => {
    const a = await one<any>(db, `UPDATE agents SET status='approved' WHERE user_id=$1 AND status='suspended' RETURNING user_id`, [idParam(c)]);
    if (!a) throw notFound('Askıda danışman bulunamadı.');
    await notify(db, a.user_id, { title: 'Hesabınız yeniden açıldı', body: 'Danışman hesabınız yeniden etkinleştirildi.', kind: 'system', link: 'A03' });
    return c.json({ ok: true });
  });
  r.post('/admin/agents/:id/transfer-all', async (c) => {
    const b = await body(c, z.object({ toPhone: z.string().min(10).max(20) }));
    const id = idParam(c);
    const n = await tx(db, async (cx) => {
      const files = await many<any>(cx, `SELECT f.id FROM agent_files f JOIN leases l ON l.id=f.lease_id WHERE f.agent_id=$1 AND l.file_state<>'closed' ORDER BY f.file_no`, [id]);
      for (const f of files) await transferFile(cx, f.id, b.toPhone, null, false);
      return files.length;
    });
    return c.json({ transferred: n });
  });
  r.post('/admin/agents/:id/approve', async (c) => {
    const a = await one<any>(db, `UPDATE agents SET status='approved', decided_at=now() WHERE user_id=$1 RETURNING *`, [idParam(c)]);
    if (!a) throw notFound('Başvuru bulunamadı.');
    await notify(db, a.user_id, { title: 'Başvurunuz onaylandı', body: 'Anlaşmalı danışman olarak dosya açabilirsiniz.', kind: 'system', link: 'A03' });
    return c.json({ ok: true });
  });
  return r;
}
