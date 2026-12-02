import { memberAccess } from './filemodel.ts';
import { assertNotArchived } from './privacy.ts';
import type { Q } from '../db/pool.ts';
import { one, many } from '../db/pool.ts';
import type { AuthUser } from '../ctx.ts';
import { forbidden, HttpError, notFound } from '../lib/errors.ts';
import { tl } from '../lib/money.ts';
import { maskPhone, initials } from '../lib/phone.ts';
import { dateLabel, diffDays, iso, periodLabel, today } from '../lib/dates.ts';

export const LEASE_SQL = `
SELECT l.*, p.title AS p_title, p.district AS p_district, p.type AS p_type, p.floor AS p_floor, p.rooms AS p_rooms, p.image AS p_image,
       p.rent AS p_rent, p.deposit AS p_deposit, p.pay_day AS p_pay_day,
       t.name AS t_name, t.phone AS t_phone, ll.name AS l_name, ll.phone AS l_phone, ll.id AS l_id,
       ag.name AS a_name, ag.phone AS a_phone, a.office AS a_office, a.license AS a_license, a.rating AS a_rating
FROM leases l
JOIN properties p ON p.id = l.property_id
LEFT JOIN users t ON t.id = l.tenant_id
JOIN users ll ON ll.id = l.landlord_id
LEFT JOIN users ag ON ag.id = l.agent_id
LEFT JOIN agents a ON a.user_id = l.agent_id`;

export type LeaseRow = any;
export async function loadLease(q: Q, id: string): Promise<LeaseRow | null> {
  return one(q, `${LEASE_SQL} WHERE l.id=$1`, [id]);
}
export type Party = 'tenant' | 'landlord' | 'agent';
export function partyOf(u: { id: string }, l: LeaseRow): Party | null {
  if (l.tenant_id === u.id) return 'tenant';
  if (l.landlord_id === u.id) return 'landlord';
  if (l.agent_id === u.id) return 'agent';
  return null;
}
/** Kullanıcı bu kiranın tarafı değilse 403. İzin verilen taraflar kısıtlanabilir. */
export async function leaseFor(q: Q, u: AuthUser, id: string, allow: Party[] = ['tenant', 'landlord', 'agent'], opts: { allowArchived?: boolean } = {}): Promise<{ l: LeaseRow; party: Party }> {
  const l = await loadLease(q, id);
  if (!l) throw notFound('Kira dosyası bulunamadı.');
  const acc = await memberAccess(q, id, u.id);
  if (acc.blocked === 'identity_required') throw new HttpError(403, 'identity_required', 'Dosyayı görmek için önce kimliğinizi kartınızı okutarak doğrulayın.');
  if (acc.blocked === 'identity_blocked') throw new HttpError(403, 'identity_blocked', 'Bu dosyadaki kimlik bilgisi sizinle uyuşmuyor. Emlakçınız bilgileri düzeltecek.');
  const party = acc.role;
  if (!party || !allow.includes(party)) throw forbidden('Bu kira dosyasına erişim yetkiniz yok.');
  if (party === 'agent' && !opts.allowArchived) await assertNotArchived(q, id);
  return { l, party };
}

export const brief = (id: string | null, name: string | null, phone: string | null) =>
  id ? { id, name: name ?? '', initials: initials(name ?? ''), phoneMasked: phone ? maskPhone(phone) : '' } : null;

export function maskLicense(lic: string): string {
  const parts = lic.split('-');
  return parts.length >= 2 ? `${parts[0]}-••••-${parts[parts.length - 1]}` : `••••${lic.slice(-4)}`;
}
export async function agentCard(q: Q, l: LeaseRow) {
  if (!l.agent_id) return null;
  const f = await one<{ file_no: string }>(q, 'SELECT file_no FROM agent_files WHERE lease_id=$1 ORDER BY created_at DESC LIMIT 1', [l.id]);
  const c = await one<{ n: number }>(q, 'SELECT count(*)::int n FROM agent_files WHERE agent_id=$1', [l.agent_id]);
  return {
    id: l.agent_id, name: l.a_name, initials: initials(l.a_name ?? ''), office: l.a_office, licenseMasked: maskLicense(l.a_license ?? ''),
    rating: l.a_rating != null ? Number(l.a_rating) : null, fileCount: c?.n ?? 0, fileNo: f?.file_no ?? null, verified: true,
  };
}
export const propertyOut = (r: any) => ({
  id: r.property_id ?? r.id, address: r.p_title ?? r.title, district: r.p_district ?? r.district, fullAddress: `${r.p_title ?? r.title}, ${r.p_district ?? r.district}`,
  type: r.p_type ?? r.type, rent: tl(r.p_rent ?? r.rent), deposit: tl(r.p_deposit ?? r.deposit), payDay: r.p_pay_day ?? r.pay_day,
  floor: r.p_floor ?? r.floor ?? null, rooms: r.p_rooms ?? r.rooms ?? null, image: r.p_image ?? r.image ?? null,
});
export const termLabel = (l: LeaseRow) => `${dateLabel(l.start_date)} – ${dateLabel(l.end_date)}`;
export const depositOut = (l: LeaseRow) => ({ amount: tl(l.deposit_amount), status: l.deposit_status, ...(l.deposit_received_at ? { receivedAt: l.deposit_received_at } : {}) });

export async function leaseOut(q: Q, l: LeaseRow) {
  return {
    id: l.id, property: propertyOut({ ...l, id: l.property_id }),
    tenant: brief(l.tenant_id, l.t_name, l.t_phone), landlord: brief(l.landlord_id, l.l_name, l.l_phone), agent: await agentCard(q, l),
    rent: tl(l.rent), feeRate: Number(l.fee_rate), fee: tl(l.fee), tax: tl(l.tax), total: tl(l.total), payDay: l.pay_day,
    startDate: l.start_date, endDate: l.end_date, status: l.status, contractStatus: l.contract_status,
    deposit: depositOut(l), term: termLabel(l),
  };
}
export const leaseSummary = (l: LeaseRow, me?: string) => ({
  id: l.id, propertyId: l.property_id, address: l.p_title, district: l.p_district, image: l.p_image,
  tenantName: l.t_name ?? null, landlordName: l.l_name, rent: tl(l.rent), total: tl(l.total), payDay: l.pay_day,
  status: l.status, contractStatus: l.contract_status, startDate: l.start_date, endDate: l.end_date, term: termLabel(l),
  ...(me ? { myRole: partyOf({ id: me }, l) } : {}),
});

export function paymentOut(p: any) {
  const dueDate: string = p.due_date;
  let status: string = p.status;
  if (status === 'upcoming' && diffDays(dueDate, today()) <= 10) status = 'due';
  const open = ['upcoming', 'due', 'failed'].includes(p.status);
  return {
    id: p.id, leaseId: p.lease_id, period: p.period, periodLabel: p.kind === 'deposit' ? 'Depozito' : periodLabel(p.period), kind: p.kind,
    rent: tl(p.rent), fee: tl(p.fee), tax: tl(p.tax), total: tl(p.total), dueDate, status,
    ...(p.paid_at ? { paidAt: iso(p.paid_at) } : {}),
    ...(p.card_last4 ? { cardLast4: p.card_last4 } : {}),
    ...(p.receipt_no ? { receiptNo: p.receipt_no } : {}),
    ...(p.refunded_at ? { refundedAt: iso(p.refunded_at) } : {}),
    ...(p.refund_note ? { refundNote: p.refund_note } : {}),
    ...(open ? { daysLeft: diffDays(dueDate, today()), overdue: diffDays(dueDate, today()) < 0 } : {}),
  };
}

export async function loadPayment(q: Q, id: string) {
  return one(q, `SELECT * FROM payments WHERE id=$1`, [id]);
}
export async function paymentFor(q: Q, u: AuthUser, id: string, allow: Party[] = ['tenant', 'landlord', 'agent']) {
  const p = await loadPayment(q, id);
  if (!p) throw notFound('Ödeme bulunamadı.');
  const { l, party } = await leaseFor(q, u, p.lease_id, allow);
  return { p, l, party };
}

export async function receiptOut(q: Q, p: any, l: LeaseRow) {
  const po = await one<any>(q, 'SELECT * FROM payouts WHERE payment_id=$1', [p.id]);
  const steps = [{ title: 'Ödeme alındı', desc: p.paid_at ? `${dateLabel(iso(p.paid_at)!.slice(0, 10))}, ${iso(p.paid_at)!.slice(11, 16)}` : '', state: 'done' }];
  steps.push({ title: 'Ev sahibinin hesabında', desc: po ? (po.sent_at ? dateLabel(po.sent_at) : `En geç ${dateLabel(po.due_by)}`) : '', state: po?.sent_at ? 'done' : 'current' });
  return {
    receiptNo: p.receipt_no, paidAt: iso(p.paid_at), kind: p.kind, period: p.period, periodLabel: p.kind === 'deposit' ? 'Depozito' : periodLabel(p.period),
    amount: tl(p.total), rent: tl(p.rent), fee: tl(p.fee), tax: tl(p.tax), cardLast4: p.card_last4,
    landlordName: l.l_name, address: l.p_title, district: l.p_district, payoutDueBy: po?.due_by ?? null,
    payout: po ? { status: po.status, dueBy: po.due_by, sentAt: po.sent_at ?? null } : null, steps,
  };
}

export const userOut = (u: any) => ({
  id: u.id, name: u.name, initials: initials(u.name), phone: u.phone, phoneMasked: maskPhone(u.phone), ...(u.email ? { email: u.email } : {}),
  roles: u.roles, verified: u.verified, ...(u.tc_masked ? { tcMasked: u.tc_masked } : {}), appLock: u.app_lock, biometric: u.biometric, createdAt: iso(u.created_at),
});

export const q1 = one; export const qn = many;

/** Kira artış koşulunun okunur metni; belirtilmemişse mevzuat varsayılanı. */
export function increaseLabel(l: LeaseRow): string {
  if (l.increase_type === 'inflation') return 'Yıllık enflasyon (TÜFE) oranında, mevzuat sınırı içinde';
  if (l.increase_type === 'percent' && l.increase_value) return `Yıllık %${l.increase_value}, mevzuat sınırı içinde`;
  if (l.increase_type === 'other' && l.increase_value) return l.increase_value;
  return 'Yıllık, mevzuat sınırı içinde';
}
