import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { one, tx } from '../db/pool.ts';
import { role } from '../middleware.ts';
import { notFound } from '../lib/errors.ts';
import { body, idParam, isoDate, money } from '../lib/validate.ts';
import { fileDetail, FILE_SQL } from '../services/files.ts';
import { closeFile, editTerms, extendLease, proposeTermination, recordDepositRefund, resendApprovals, respondTermination, terminationOf } from '../services/fileflow.ts';
import { leaseFor } from '../services/model.ts';

/** Danışmanın onay ve şart işlemleri (F3). */
export function fileFlowRoutes(db: DB) {
  const r = new Hono<Env>();
  const detail = async (id: string) => { const f = await one<any>(db, `${FILE_SQL} WHERE f.id=$1`, [id]); if (!f) throw notFound('Dosya bulunamadı.'); return fileDetail(db, f); };
  r.put('/agent/files/:id/terms', role('agent'), async (c) => {
    const b = await body(c, z.object({
      rent: money.optional(), deposit: z.number().min(0).max(100_000_000).optional(), startDate: isoDate.optional(), endDate: isoDate.optional(), payDay: z.number().int().min(1).max(31).optional(),
      increase: z.object({ type: z.enum(['inflation', 'percent', 'other']), value: z.string().trim().max(200).optional() }).optional(),
    }).refine((x) => Object.keys(x).length > 0, 'Değiştirilecek bir alan gönderin.'));
    const id = idParam(c);
    const res = await tx(db, (cx) => editTerms(cx, c.get('user').id, id, b));
    return c.json({ ...res, file: await detail(id) });
  });
  r.post('/agent/files/:id/approvals/resend', role('agent'), async (c) => {
    const id = idParam(c);
    return c.json(await tx(db, (cx) => resendApprovals(cx, c.get('user').id, id)));
  });
  r.post('/agent/files/:id/extend', role('agent'), async (c) => {
    const b = await body(c, z.object({ endDate: isoDate }));
    const id = idParam(c);
    return c.json(await tx(db, (cx) => extendLease(cx, c.get('user').id, id, b.endDate)));
  });
  r.post('/agent/files/:id/terminate', role('agent'), async (c) => {
    const b = await body(c, z.object({ endDate: isoDate, reason: z.string().trim().min(3).max(200) }));
    const id = idParam(c);
    return c.json(await tx(db, (cx) => proposeTermination(cx, c.get('user').id, id, b.endDate, b.reason)), 201);
  });
  r.post('/agent/files/:id/deposit-refund', role('agent'), async (c) => {
    const b = await body(c, z.object({ note: z.string().trim().min(3).max(200) }));
    const id = idParam(c);
    return c.json(await tx(db, (cx) => recordDepositRefund(cx, c.get('user').id, id, b.note)));
  });
  r.post('/agent/files/:id/close', role('agent'), async (c) => {
    const id = idParam(c);
    return c.json(await tx(db, (cx) => closeFile(cx, c.get('user').id, id)));
  });
  // taraflar: fesih önerisini görür, onaylar veya reddeder
  r.get('/leases/:id/termination', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    return c.json({ termination: await terminationOf(db, l.id) });
  });
  const respond = (accept: boolean) => async (c: any) => {
    const { l, party } = await leaseFor(db, c.get('user'), idParam(c), ['tenant', 'landlord']);
    return c.json(await tx(db, (cx) => respondTermination(cx, c.get('user'), l.id, accept, party as 'tenant' | 'landlord')));
  };
  r.post('/leases/:id/termination/approve', respond(true));
  r.post('/leases/:id/termination/reject', respond(false));
  return r;
}
