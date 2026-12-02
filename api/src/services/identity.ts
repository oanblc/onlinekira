import crypto from 'node:crypto';
import type { Q } from '../db/pool.ts';
import { many, one } from '../db/pool.ts';
import { config } from '../config.ts';
import { conflict, forbidden, notFound } from '../lib/errors.ts';
import { logEvent, transition } from './filemodel.ts';
import { notify } from './notify.ts';
import { encryptTc } from './privacy.ts';
import { nameMatches, type ChipIdentity } from './eid.ts';

export const tcHash = (tc: string) => crypto.createHmac('sha256', `${config.secret}:tc`).update(tc).digest('hex');
const ROLE_TR: Record<string, string> = { tenant: 'Kiracı', landlord: 'Ev sahibi', agent: 'Danışman' };
const titleCase = (s: string) => s.toLocaleLowerCase('tr').split(' ').filter(Boolean).map((w) => w[0]!.toLocaleUpperCase('tr') + w.slice(1)).join(' ');

/** Çipten gelen kimliği hesaba bağlar. Bir kimlik bir hesaba bağlıdır (K10). */
export async function applyChipIdentity(cx: Q, userId: string, id: ChipIdentity, method: 'nfc' | 'demo') {
  const h = tcHash(id.tcNo);
  const other = await one(cx, 'SELECT id FROM users WHERE tc_hash=$1 AND id<>$2 AND deleted_at IS NULL', [h, userId]);
  if (other) throw conflict('Bu kimlik başka bir hesapta kayıtlı. Lütfen destek ekibimizle görüşün.', 'identity_taken');
  const cur = await one<any>(cx, 'SELECT tc_hash, name FROM users WHERE id=$1', [userId]);
  if (cur?.tc_hash && cur.tc_hash !== h) throw conflict('Hesabınıza başka bir kimlik bağlı. Lütfen destek ekibimizle görüşün.', 'identity_conflict');
  const full = `${id.givenNames} ${id.surname}`.trim();
  await cx.query(
    `UPDATE users SET tc_hash=$2, tc_last4=$3, tc_masked=$4, birth_year=$5, verified=true, chip_name=$6, identity_method=$7, identity_verified_at=demo_now(),
       nationality=$8, name=CASE WHEN name='' THEN $9 ELSE name END, tc_enc=$10 WHERE id=$1`,
    [userId, h, id.tcNo.slice(-4), '•••••••••' + id.tcNo.slice(-2), Number(id.birthDate.slice(0, 4)), full, method, id.nationality === 'TUR' ? 'TR' : id.nationality, titleCase(full), encryptTc(id.tcNo)]);
}

/** Dosya durumu "kimlik uyuşmazlığı" iken engel kalmadıysa, uyuşmazlıktan önceki duruma döner. */
export async function clearMismatchIfResolved(cx: Q, leaseId: string) {
  const l = await one<any>(cx, 'SELECT file_state FROM leases WHERE id=$1', [leaseId]);
  if (l?.file_state !== 'identity_mismatch') return;
  const bad = await one(cx, `SELECT 1 FROM file_members WHERE lease_id=$1 AND left_at IS NULL AND identity_status IN ('mismatch','disowned')`, [leaseId]);
  if (bad) return;
  const last = await one<any>(cx, `SELECT data FROM file_events WHERE lease_id=$1 AND kind='state_changed' AND data->>'to'='identity_mismatch' ORDER BY id DESC LIMIT 1`, [leaseId]);
  await transition(cx, leaseId, (last?.data?.from ?? 'preparing') as any, null, 'Kimlik uyuşmazlığı giderildi').catch(() => {});
}
async function flagMismatch(cx: Q, m: any, reason: string, text: string) {
  await cx.query(`UPDATE file_members SET identity_status=$2, identity_reason=$3 WHERE id=$1`, [m.id, reason === 'not_me' ? 'disowned' : 'mismatch', reason]);
  await logEvent(cx, m.lease_id, m.user_id, reason === 'not_me' ? 'identity_disowned' : 'identity_mismatch', { role: m.role });
  await transition(cx, m.lease_id, 'identity_mismatch', null, text).catch(() => {});
  const l = await one<any>(cx, `SELECT l.agent_id, p.title FROM leases l JOIN properties p ON p.id=l.property_id WHERE l.id=$1`, [m.lease_id]);
  await notify(cx, l?.agent_id, { title: 'Kimlik doğrulanamadı', body: `${l?.title}: ${ROLE_TR[m.role]} kimliği dosyadaki bilgiyle uyuşmuyor. Ad ve telefonu kontrol edin.`, kind: 'file', link: 'A08' });
}

/** Kimliği doğrulanmış kişinin bekleyen dosya üyeliklerini emlakçının yazdığı adla karşılaştırır. */
export async function evaluateMembers(cx: Q, userId: string) {
  const u = await one<any>(cx, 'SELECT chip_name, identity_method FROM users WHERE id=$1 AND tc_hash IS NOT NULL', [userId]);
  if (!u) return;
  const pending = await many<any>(cx, `SELECT * FROM file_members WHERE user_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord') AND identity_status='pending' ORDER BY joined_at`, [userId]);
  for (const m of pending) {
    if (!m.name || nameMatches(m.name, u.chip_name, '')) {
      await cx.query(`UPDATE file_members SET identity_status='verified', verified_at=demo_now(), identity_method=$2, identity_reason=NULL WHERE id=$1`, [m.id, u.identity_method]);
      await logEvent(cx, m.lease_id, userId, 'identity_verified', { role: m.role, method: u.identity_method });
      await clearMismatchIfResolved(cx, m.lease_id);
    } else await flagMismatch(cx, m, 'name_mismatch', 'Kimlik adı dosyadaki adla uyuşmuyor');
  }
}

/** "Bu ben değilim": dosya kişiden ayrılır, emlakçıya numara düzeltmesi için döner (K5). */
export async function disown(cx: Q, userId: string, leaseId: string) {
  const m = await one<any>(cx, `SELECT * FROM file_members WHERE lease_id=$1 AND user_id=$2 AND left_at IS NULL AND role IN ('tenant','landlord')`, [leaseId, userId]);
  if (!m) throw notFound('Bu dosyada size ait bir kayıt yok.');
  if (m.identity_status === 'verified') throw conflict('Kimliğiniz bu dosyada doğrulanmış. Dosya size aitse işlem yapılamaz; destek ekibine yazın.', 'already_verified');
  if (m.identity_status !== 'disowned') await flagMismatch(cx, m, 'not_me', 'Taraf "bu ben değilim" dedi');
}

/** Çipsiz kimlik, yabancı uyruk gibi durumlarda danışman tarafı elle doğrulanmış işaretler; işaret dosya geçmişinde görünür. */
export async function manualVerify(cx: Q, agentId: string, leaseId: string, party: 'tenant' | 'landlord', note: string) {
  const a = await one(cx, `SELECT 1 FROM file_members WHERE lease_id=$1 AND user_id=$2 AND role='agent' AND left_at IS NULL`, [leaseId, agentId]);
  if (!a) throw forbidden('Bu dosyanın danışmanı değilsiniz.');
  const m = await one<any>(cx, `SELECT * FROM file_members WHERE lease_id=$1 AND role=$2 AND left_at IS NULL`, [leaseId, party]);
  if (!m) throw notFound('Dosyada bu taraf yok.');
  if (m.identity_status === 'verified') throw conflict('Bu tarafın kimliği zaten doğrulanmış.', 'already_verified');
  if (m.identity_status === 'disowned') throw conflict('Taraf "bu ben değilim" dedi. Önce numarayı düzeltin.', 'identity_disowned');
  await cx.query(`UPDATE file_members SET identity_status='verified', verified_at=demo_now(), identity_method='manual', identity_reason=$2 WHERE id=$1`, [m.id, note]);
  await logEvent(cx, leaseId, agentId, 'identity_manual', { role: party, note });
  await clearMismatchIfResolved(cx, leaseId);
}

export async function identityStatus(q: Q, userId: string) {
  const u = await one<any>(q, 'SELECT tc_hash, tc_masked, birth_year, identity_method, chip_name, identity_verified_at FROM users WHERE id=$1', [userId]);
  const files = await many<any>(q, `SELECT m.lease_id, m.role, m.identity_status, m.identity_method, m.identity_reason, p.title FROM file_members m JOIN leases l ON l.id=m.lease_id JOIN properties p ON p.id=l.property_id
    WHERE m.user_id=$1 AND m.left_at IS NULL AND m.role IN ('tenant','landlord') ORDER BY m.joined_at`, [userId]);
  return {
    verified: !!u?.tc_hash, method: u?.identity_method ?? null, tcMasked: u?.tc_hash ? u.tc_masked : null, birthYear: u?.tc_hash ? u.birth_year : null, name: u?.chip_name ?? null,
    files: files.map((f) => ({ leaseId: f.lease_id, address: f.title, role: f.role, status: f.identity_status, method: f.identity_method, reason: f.identity_reason })),
  };
}
