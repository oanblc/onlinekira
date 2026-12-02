import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { tx } from '../db/pool.ts';
import { config } from '../config.ts';
import { role } from '../middleware.ts';
import { unauthorized } from '../lib/errors.ts';
import { body, idParam } from '../lib/validate.ts';
import { agentIbanOut, agentSetLandlordIban, confirmLandlordIban, earningsSummary, overdueFor, setAgentIban } from '../services/finance.ts';

/** Para yolu uçları: danışman kazancı ve IBAN'ı, gecikmeler, ev sahibi IBAN'ının danışmanca girilmesi ve onayı (F5). */
export function financeRoutes(db: DB) {
  const r = new Hono<Env>();
  r.get('/agent/earnings', role('agent'), async (c) => c.json(await earningsSummary(db, c.get('user').id)));
  r.get('/agent/iban', role('agent'), async (c) => c.json(await agentIbanOut(db, c.get('user').id)));
  r.put('/agent/iban', role('agent'), async (c) => {
    const b = await body(c, z.object({ holder: z.string().trim().min(2).max(120), iban: z.string().max(40), taxNo: z.string().regex(/^\d{10,11}$/, 'Vergi numarası 10 veya 11 haneli olmalı.').optional(), taxOffice: z.string().trim().max(80).optional(), companyTitle: z.string().trim().max(120).optional() }));
    await setAgentIban(db, c.get('user').id, b);
    return c.json(await agentIbanOut(db, c.get('user').id));
  });
  r.get('/agent/overdue', role('agent'), async (c) => c.json(await overdueFor(db, c.get('user').id)));
  r.post('/agent/files/:id/landlord-iban', role('agent'), async (c) => {
    const b = await body(c, z.object({ holder: z.string().trim().min(2).max(120), iban: z.string().max(40) }));
    const id = idParam(c);
    return c.json(await tx(db, (cx) => agentSetLandlordIban(cx, c.get('user').id, id, b)));
  });
  /** Ev sahibi, danışmanın girdiği veya değiştirdiği IBAN'ı SMS koduyla onaylar. */
  r.post('/landlord/account/confirm', role('landlord'), async (c) => {
    const b = await body(c, z.object({ code: z.string().min(4).max(10) }));
    if (b.code !== config.otpCode) throw unauthorized('Onay kodu hatalı.', 'code_invalid');
    const row = await tx(db, (cx) => confirmLandlordIban(cx, c.get('user').id));
    return c.json({ verified: true, holder: row.holder });
  });
  return r;
}
