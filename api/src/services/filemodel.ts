import type { Q } from '../db/pool.ts';
import { many, one } from '../db/pool.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { setting } from './settings.ts';

/** Adres anahtarı: migrasyondaki norm_key() ile aynı kural (Türkçe harfleri sadeleştir, harf ve rakam dışını at). */
const norm = (t: string) => (t ?? '').replace(/[İIıŞşĞğÜüÖöÇç]/g, (c) => ({ İ: 'i', I: 'i', ı: 'i', Ş: 's', ş: 's', Ğ: 'g', ğ: 'g', Ü: 'u', ü: 'u', Ö: 'o', ö: 'o', Ç: 'c', ç: 'c' } as Record<string, string>)[c]!).toLowerCase().replace(/[^a-z0-9]/g, '');
export const propertyKey = (title: string, district: string) => `${norm(title)}|${norm(district)}`;

export type FileState = 'preparing' | 'awaiting' | 'active' | 'ending' | 'closed' | 'suspended' | 'identity_mismatch';
export const STATE_LABEL: Record<FileState, string> = {
  preparing: 'Hazırlanıyor', awaiting: 'Onay bekliyor', active: 'Aktif', ending: 'Bitiyor', closed: 'Kapalı', suspended: 'Askıda', identity_mismatch: 'Kimlik uyuşmazlığı',
};
/** İzin verilen geçişler. Kapalı dosya yeniden açılmaz. */
const ALLOWED: Record<FileState, FileState[]> = {
  preparing: ['awaiting', 'active', 'suspended', 'identity_mismatch', 'closed'],
  awaiting: ['preparing', 'active', 'suspended', 'identity_mismatch', 'closed'],
  active: ['ending', 'suspended', 'identity_mismatch', 'closed'],
  ending: ['active', 'closed', 'suspended'],
  suspended: ['preparing', 'awaiting', 'active', 'ending', 'closed'],
  identity_mismatch: ['preparing', 'awaiting', 'active', 'closed'],
  closed: [],
};
export async function transition(q: Q, leaseId: string, to: FileState, actorId: string | null, reason?: string) {
  const l = await one<{ file_state: FileState }>(q, 'SELECT file_state FROM leases WHERE id=$1 FOR UPDATE', [leaseId]);
  if (!l) throw notFound('Kira dosyası bulunamadı.');
  if (l.file_state === to) return to;
  if (!ALLOWED[l.file_state].includes(to)) throw conflict(`Dosya "${STATE_LABEL[l.file_state]}" durumundan "${STATE_LABEL[to]}" durumuna geçemez.`, 'invalid_transition');
  await q.query('UPDATE leases SET file_state=$2 WHERE id=$1', [leaseId, to]);
  await q.query(`UPDATE file_events SET actor_id=$2, data = data || jsonb_build_object('reason', $3::text)
    WHERE id = (SELECT id FROM file_events WHERE lease_id=$1 AND kind='state_changed' ORDER BY id DESC LIMIT 1)`, [leaseId, actorId, reason ?? null]);
  return to;
}

export type Access = { role: 'tenant' | 'landlord' | 'agent' | null; blocked: 'identity_required' | 'identity_blocked' | null };
/** Dosya üyeliğinden erişim: kimliği uyuşmayan veya "bu ben değilim" diyen taraf dosyayı göremez; kimlik kapısı açıkken doğrulanmamış taraf da göremez. */
export async function memberAccess(q: Q, leaseId: string, userId: string): Promise<Access> {
  const m = await one<{ role: 'tenant' | 'landlord' | 'agent'; identity_status: string }>(q, 'SELECT role, identity_status FROM file_members WHERE lease_id=$1 AND user_id=$2 AND left_at IS NULL', [leaseId, userId]);
  if (!m) return { role: null, blocked: null };
  if (m.role === 'agent') return { role: 'agent', blocked: null };
  if (m.identity_status === 'mismatch' || m.identity_status === 'disowned') return { role: null, blocked: 'identity_blocked' };
  if (m.identity_status === 'pending' && setting('identity_gate') >= 1) return { role: null, blocked: 'identity_required' };
  return { role: m.role, blocked: null };
}
/** Kullanıcının bu dosyadaki rolü (dosya üyeliğinden). Üye değilse null. */
export async function memberRole(q: Q, leaseId: string, userId: string) { return (await memberAccess(q, leaseId, userId)).role; }

export async function logEvent(q: Q, leaseId: string, actorId: string | null, kind: string, data: Record<string, unknown> = {}) {
  await q.query('INSERT INTO file_events(lease_id, actor_id, kind, data) VALUES ($1,$2,$3,$4)', [leaseId, actorId, kind, JSON.stringify(data)]);
}

const KEYS = ['rent', 'deposit', 'startDate', 'endDate', 'payDay', 'increaseType', 'increaseValue', 'feeRate'] as const;
const shape = (t: any) => JSON.stringify(KEYS.map((k) => (k === 'feeRate' ? Number(t?.[k]) : t?.[k] ?? null)));
/** Dosyanın şartlarının anlık görüntüsünü yeni sürüm olarak kaydeder; önceki sürümle aynıysa yeni sürüm açmaz. */
export async function snapshotTerms(q: Q, leaseId: string, actorId: string | null, reason: string): Promise<number | null> {
  const l = await one<any>(q, 'SELECT * FROM leases WHERE id=$1', [leaseId]);
  if (!l) throw notFound('Kira dosyası bulunamadı.');
  const terms = { rent: l.rent, deposit: l.deposit_amount, startDate: l.start_date, endDate: l.end_date, payDay: l.pay_day, increaseType: l.increase_type, increaseValue: l.increase_value, feeRate: Number(l.fee_rate) };
  const last = await one<any>(q, 'SELECT version, terms FROM terms_versions WHERE lease_id=$1 ORDER BY version DESC LIMIT 1', [leaseId]);
  if (last && shape(last.terms) === shape(terms)) return null;
  const version = (last?.version ?? 0) + 1;
  await q.query('INSERT INTO terms_versions(lease_id, version, terms, reason, created_by) VALUES ($1,$2,$3,$4,$5)', [leaseId, version, JSON.stringify(terms), reason, actorId]);
  await logEvent(q, leaseId, actorId, 'terms_version', { version, reason });
  return version;
}

const EVENT_LABEL: Record<string, (d: any, name: string) => string> = {
  file_created: () => 'Dosya açıldı',
  terms_version: (d) => `Şartlar kaydedildi (sürüm ${d.version})${d.reason ? `: ${d.reason}` : ''}`,
  member_joined: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} dosyaya eklendi`,
  member_left: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} dosyadan ayrıldı`,
  identity_verified: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} kimliği doğrulandı (${d.method === 'nfc' ? 'kart okutularak' : d.method === 'manual' ? 'danışman elle' : 'demo'})`,
  identity_mismatch: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} kimliği dosyadaki bilgiyle uyuşmuyor`,
  identity_disowned: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} "bu ben değilim" dedi`,
  identity_manual: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} kimliği danışman tarafından elle doğrulandı${d.note ? `: ${d.note}` : ''}`,
  party_changed: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} bilgisi danışman tarafından ${d.phoneChanged ? 'değiştirildi (yeni numara)' : 'düzeltildi'}`,
  agent_changed: (d) => `Dosya ${d.to ?? 'başka bir danışmana'} devredildi`,
  terms_changed: (d) => `Şartlar değişti, onaylar sıfırlandı (sürüm ${d.version})`,
  invite_resent: (d) => `Bekleyen onaylar yeniden gönderildi (${d.count})`,
  approval_expired: (d) => `${ROLE_TR[d.party] ?? 'Taraf'} onayının süresi doldu`,
  lease_extended: (d) => `Süre ${d.endDate} tarihine uzatıldı`,
  termination_proposed: (d) => `Fesih önerildi (${d.endDate})`,
  termination_rejected: (d) => `${ROLE_TR[d.role] ?? 'Taraf'} fesih önerisini reddetti`,
  termination_approved: (d) => `Fesih onaylandı (${d.endDate}), ${d.cancelledPayments} dönemin ödemesi kapatıldı`,
  deposit_refunded: (d) => `Depozito iadesi kaydedildi: ${d.note}`,
  file_closed: () => 'Dosya kapandı',
  iban_entered: (d) => `Ev sahibi IBAN’ı girildi (${d.ibanMasked})`,
  agent_suspended: () => 'Danışman hesabı askıya alındı',
  state_changed: (d) => `Durum: ${STATE_LABEL[d.from as FileState] ?? d.from} → ${STATE_LABEL[d.to as FileState] ?? d.to}${d.reason ? ` (${d.reason})` : ''}`,
};
const ROLE_TR: Record<string, string> = { tenant: 'Kiracı', landlord: 'Ev sahibi', agent: 'Danışman' };
export async function eventsOf(q: Q, leaseId: string) {
  const rows = await many<any>(q, `SELECT e.id, e.kind, e.data, e.created_at, u.name AS actor FROM file_events e LEFT JOIN users u ON u.id=e.actor_id WHERE e.lease_id=$1 ORDER BY e.id`, [leaseId]);
  return rows.map((r) => ({ id: Number(r.id), kind: r.kind, label: (EVENT_LABEL[r.kind] ?? (() => r.kind))(r.data, r.actor ?? ''), actor: r.actor ?? null, at: new Date(r.created_at).toISOString() }));
}
