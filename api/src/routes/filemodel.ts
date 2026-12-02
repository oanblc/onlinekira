import { Hono } from 'hono';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one } from '../db/pool.ts';
import { idParam } from '../lib/validate.ts';
import { tl } from '../lib/money.ts';
import { leaseFor } from '../services/model.ts';
import { eventsOf, STATE_LABEL, type FileState } from '../services/filemodel.ts';
import { partiesOf } from '../services/privacy.ts';

/** Dosya modeli uçları: işlem günlüğü ve şart sürümleri. Dosyanın her üyesi (kiracı, ev sahibi, danışman) okuyabilir. */
export function fileModelRoutes(db: DB) {
  const r = new Hono<Env>();
  r.get('/leases/:id/events', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c), ['tenant', 'landlord', 'agent'], { allowArchived: true });
    const st = (await one<{ file_state: FileState }>(db, 'SELECT file_state FROM leases WHERE id=$1', [l.id]))!.file_state;
    return c.json({ state: st, stateLabel: STATE_LABEL[st], events: await eventsOf(db, l.id) });
  });
  r.get('/leases/:id/terms-versions', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c), ['tenant', 'landlord', 'agent'], { allowArchived: true });
    const rows = await many<any>(db, `SELECT v.version, v.terms, v.reason, v.created_at, u.name AS by FROM terms_versions v LEFT JOIN users u ON u.id=v.created_by WHERE v.lease_id=$1 ORDER BY v.version DESC`, [l.id]);
    return c.json(rows.map((v) => ({
      version: v.version, reason: v.reason, by: v.by ?? null, at: new Date(v.created_at).toISOString(),
      terms: { rent: tl(v.terms.rent), deposit: tl(v.terms.deposit), startDate: v.terms.startDate, endDate: v.terms.endDate, payDay: v.terms.payDay, increaseType: v.terms.increaseType ?? null, increaseValue: v.terms.increaseValue ?? null },
    })));
  });
  /** Kişinin tüm dosyaları (kiracı ve ev sahibi rolleriyle): dosya seçici ve "hazırlanıyor" ekranı için. */
  r.get('/me/files', async (c) => {
    const u = c.get('user');
    const rows = await many<any>(db, `SELECT l.id, l.status, l.file_state, l.rent, l.start_date, l.end_date, p.title, p.district, m.role, m.identity_status
      FROM file_members m JOIN leases l ON l.id=m.lease_id JOIN properties p ON p.id=l.property_id
      WHERE m.user_id=$1 AND m.left_at IS NULL AND m.role IN ('tenant','landlord') ORDER BY (l.file_state='closed'), (l.status='active') DESC, l.start_date DESC, l.created_at, l.id`, [u.id]);
    return c.json(rows.map((x) => ({
      leaseId: x.id, address: x.title, district: x.district, role: x.role, state: x.file_state, stateLabel: STATE_LABEL[x.file_state as FileState], rent: tl(x.rent),
      startDate: x.start_date, endDate: x.end_date, identityStatus: x.identity_status, ready: x.status === 'active', closed: x.file_state === 'closed',
    })));
  });
  /** Tarafların kimlik bilgileri: dosyanın üyeleri tam kimlik numarasını görür; dosya kapanıp 90 gün geçince numara maskelenir. */
  r.get('/leases/:id/parties', async (c) => {
    const { l } = await leaseFor(db, c.get('user'), idParam(c));
    return c.json(await partiesOf(db, l.id));
  });
  return r;
}
