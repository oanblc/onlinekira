import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import { config } from '../config.ts';
import { role } from '../middleware.ts';
import { bad, forbidden, HttpError, notFound } from '../lib/errors.ts';
import { body, idParam } from '../lib/validate.ts';
import { assertUsable, EidError, identityFromChip, loadTrustAnchors, type ChipIdentity } from '../services/eid.ts';
import { changeParty, transferFile } from '../services/agentops.ts';
import { applyChipIdentity, disown, evaluateMembers, identityStatus, manualVerify } from '../services/identity.ts';

const b64 = (max: number) => z.string().min(8).max(max).regex(/^[A-Za-z0-9+/=\s]+$/, 'Geçersiz veri.').transform((s) => Buffer.from(s.replace(/\s/g, ''), 'base64'));
const REASON_HTTP = (e: EidError) => new HttpError(422, 'identity_invalid', e.message, { reason: e.reason });

/** Kimlik çipi (NFC) ile doğrulama uçları. */
export function identityRoutes(db: DB) {
  const r = new Hono<Env>();
  r.get('/me/identity', async (c) => {
    const u = c.get('user');
    await tx(db, (cx) => evaluateMembers(cx, u.id));
    return c.json(await identityStatus(db, u.id));
  });
  /** Telefon kartı okur, ham çip verisini (DG1) ve imzasını (SOD) gönderir; doğrulama sunucuda yapılır. */
  r.post('/me/identity/nfc', async (c) => {
    const b = await body(c, z.object({ dg1: b64(4096), sod: b64(40000) }));
    let ident: ChipIdentity;
    try { ident = identityFromChip(b.dg1, b.sod, loadTrustAnchors(config.cscaDir)).id; } catch (e) { if (e instanceof EidError) throw REASON_HTTP(e); throw e; }
    const u = c.get('user');
    await tx(db, async (cx) => { await applyChipIdentity(cx, u.id, ident, 'nfc'); await evaluateMembers(cx, u.id); });
    return c.json(await identityStatus(db, u.id));
  });
  /** Yalnız demo ortamında: simülatörde NFC olmadığı için çip verisini taklit eder. İmza kontrolü yapılmaz. */
  r.post('/me/identity/demo', async (c) => {
    if (!config.demo) throw forbidden('Bu uç yalnız demo ortamında açıktır.');
    const b = await body(c, z.object({ tcNo: z.string(), givenNames: z.string().trim().min(1).max(60), surname: z.string().trim().min(1).max(60), birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }));
    const ident: ChipIdentity = { tcNo: b.tcNo, givenNames: b.givenNames, surname: b.surname, birthDate: b.birthDate, expiry: '2099-12-31', docNo: 'DEMO', nationality: 'TUR' };
    if (!/^\d{11}$/.test(b.tcNo)) throw bad('Kimlik numarası 11 haneli olmalı.', 'identity_invalid', { reason: 'tc_invalid' });
    try { assertUsable(ident); } catch (e) { if (e instanceof EidError) throw REASON_HTTP(e); throw e; }
    const u = c.get('user');
    await tx(db, async (cx) => { await applyChipIdentity(cx, u.id, ident, 'demo'); await evaluateMembers(cx, u.id); });
    return c.json(await identityStatus(db, u.id));
  });
  r.post('/leases/:id/disown', async (c) => {
    const id = idParam(c);
    await tx(db, (cx) => disown(cx, c.get('user').id, id));
    return c.json({ ok: true });
  });

  // danışman
  r.get('/agent/files/:id/identity', role('agent'), async (c) => {
    const f = await one<any>(db, 'SELECT lease_id FROM agent_files WHERE id=$1 AND agent_id=$2', [idParam(c), c.get('user').id]);
    if (!f) throw notFound('Dosya bulunamadı.');
    const rows = await many<any>(db, `SELECT role, name, identity_status, identity_method, identity_reason FROM file_members WHERE lease_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord') ORDER BY role DESC`, [f.lease_id]);
    return c.json(rows.map((m) => ({ role: m.role, name: m.name, status: m.identity_status, method: m.identity_method, reason: m.identity_reason })));
  });
  r.post('/agent/files/:id/identity-manual', role('agent'), async (c) => {
    const b = await body(c, z.object({ party: z.enum(['tenant', 'landlord']), note: z.string().trim().min(5).max(200) }));
    const f = await one<any>(db, 'SELECT lease_id FROM agent_files WHERE id=$1 AND agent_id=$2', [idParam(c), c.get('user').id]);
    if (!f) throw notFound('Dosya bulunamadı.');
    await tx(db, (cx) => manualVerify(cx, c.get('user').id, f.lease_id, b.party, b.note));
    return c.json({ ok: true });
  });
  r.post('/agent/files/:id/party', role('agent'), async (c) => {
    const b = await body(c, z.object({ party: z.enum(['tenant', 'landlord']), name: z.string().trim().min(2).max(80), phone: z.string().min(10).max(20), code: z.string().max(10).optional() }));
    const id = idParam(c);
    return c.json(await tx(db, (cx) => changeParty(cx, c.get('user').id, id, b.party, b.name, b.phone, b.code)));
  });
  r.post('/agent/files/:id/transfer', role('agent'), async (c) => {
    const b = await body(c, z.object({ toPhone: z.string().min(10).max(20) }));
    const id = idParam(c);
    return c.json(await tx(db, (cx) => transferFile(cx, id, b.toPhone, c.get('user').id, true)));
  });
  return r;
}
