import crypto from 'node:crypto';
import type { DB, Q } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import { config } from '../config.ts';
import { diffDays, today } from '../lib/dates.ts';
import { audit } from './notify.ts';
import { HttpError } from '../lib/errors.ts';

/** Kimlik numarası AES-256-GCM ile şifrelenir; anahtar sunucu gizli anahtarından türetilir. Düz metin hiçbir yerde saklanmaz. */
const key = () => crypto.scryptSync(config.secret, 'anahtar-tc', 32);
export function encryptTc(tc: string): string {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(tc, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
export function decryptTc(blob: string | null): string | null {
  if (!blob) return null;
  try {
    const [iv, tag, enc] = blob.split('.').map((s) => Buffer.from(s, 'base64')) as [Buffer, Buffer, Buffer];
    const d = crypto.createDecipheriv('aes-256-gcm', key(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch { return null; }
}
export const maskTcLast2 = (tc: string) => '•'.repeat(9) + tc.slice(-2);

/** Dosya kapanalı kaç gün oldu (kapalı değilse null). */
export async function closedDaysAgo(q: Q, leaseId: string, onDate: string = today()): Promise<number | null> {
  const l = await one<any>(q, 'SELECT file_state FROM leases WHERE id=$1', [leaseId]);
  if (l?.file_state !== 'closed') return null;
  const e = await one<any>(q, `SELECT created_at FROM file_events WHERE lease_id=$1 AND kind='state_changed' AND data->>'to'='closed' ORDER BY id DESC LIMIT 1`, [leaseId]);
  return e ? Math.max(0, diffDays(onDate, new Date(e.created_at).toISOString().slice(0, 10))) : 0;
}
export const ARCHIVE_DAYS = 90;

/** Kapanmasının üzerinden 90 gün geçen dosya danışman için arşivdir: yalnız sözleşme kaydı (işlem günlüğü ve şart sürümleri) okunur (G2). */
export async function assertNotArchived(q: Q, leaseId: string) {
  const age = await closedDaysAgo(q, leaseId);
  if (age !== null && age > ARCHIVE_DAYS) throw new HttpError(403, 'archived', 'Dosya arşive alındı; yalnızca sözleşme kaydı saklanıyor.');
}
/** Dosyadaki tarafların kimlik bilgileri. Dosya kapanıp 90 gün geçince kimlik numarası maskelenir (G1). */
export async function partiesOf(q: Q, leaseId: string) {
  const age = await closedDaysAgo(q, leaseId);
  const masked = age !== null && age > ARCHIVE_DAYS;
  const rows = await many<any>(q, `SELECT m.role, m.name, m.identity_status, m.verified_at, u.tc_enc, u.tc_masked, u.birth_year, u.phone FROM file_members m JOIN users u ON u.id=m.user_id
    WHERE m.lease_id=$1 AND m.left_at IS NULL AND m.role IN ('tenant','landlord') ORDER BY m.role DESC`, [leaseId]);
  return rows.map((r) => {
    const tc = decryptTc(r.tc_enc);
    return { role: r.role, name: r.name, identityStatus: r.identity_status, verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : null, birthYear: r.birth_year ?? null,
      tcNo: tc ? (masked ? maskTcLast2(tc) : tc) : null, tcMasked: r.tc_masked ?? null, tcHidden: masked && !!tc };
  });
}

/** Hesabı anonimleştirir: oturumlar, kartlar ve cihazlar silinir, kimlik alanları temizlenir. Sözleşme ve ödeme kayıtları yasal süre için kalır. */
export async function anonymizeUser(cx: Q, userId: string) {
  await cx.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1', [userId]);
  await cx.query('DELETE FROM cards WHERE user_id=$1', [userId]);
  await cx.query('DELETE FROM devices WHERE user_id=$1', [userId]);
  await cx.query(`UPDATE users SET name='Silinmiş kullanıcı', phone=$2, email=NULL, tc_masked=NULL, tc_hash=NULL, tc_last4=NULL, tc_enc=NULL, chip_name=NULL, birth_year=NULL, deleted_at=now() WHERE id=$1`, [userId, `deleted-${userId}`]);
  await audit(cx, userId, 'account_deleted', userId);
}
/** Silme talebi olan hesaplar: tüm dosyaları kapanıp arşiv süresi (90 gün) dolunca anonimleştirilir (K17, G5). */
export async function anonymizeRequested(db: DB, onDate: string = today()) {
  const users = await many<any>(db, `SELECT id FROM users WHERE deletion_requested_at IS NOT NULL AND deleted_at IS NULL`);
  let done = 0;
  for (const u of users) {
    const files = await many<any>(db, `SELECT lease_id FROM file_members WHERE user_id=$1 AND role IN ('tenant','landlord')`, [u.id]);
    let ready = true;
    for (const f of files) { const age = await closedDaysAgo(db, f.lease_id, onDate); if (age === null || age <= ARCHIVE_DAYS) { ready = false; break; } }
    if (!ready) continue;
    await tx(db, (cx) => anonymizeUser(cx, u.id));
    done++;
  }
  return { anonymized: done };
}
