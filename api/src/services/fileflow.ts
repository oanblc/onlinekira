import type { DB, Q } from '../db/pool.ts';
import { many, one } from '../db/pool.ts';
import { bad, conflict, forbidden, notFound } from '../lib/errors.ts';
import { addDays, diffDays, today } from '../lib/dates.ts';
import { breakdown, kurus, tl } from '../lib/money.ts';
import { logEvent, snapshotTerms } from './filemodel.ts';
import { createApprovals, setStage } from './files.ts';
import { notify } from './notify.ts';

export interface TermsPatch { rent?: number; deposit?: number; startDate?: string; endDate?: string; payDay?: number; increase?: { type: 'inflation' | 'percent' | 'other'; value?: string } }

/** Danışman, taraflar onaylamadan veya onay sürecindeyken şartları düzeltir. Değişen şart sürümlenir, önceki onaylar sıfırlanır ve iki taraftan yeniden onay istenir (O2, O3). */
export async function editTerms(cx: Q, agentId: string, fileId: string, p: TermsPatch) {
  const f = await one<any>(cx, `SELECT f.*, p.title FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE f.id=$1 FOR UPDATE OF f`, [fileId]);
  if (!f) throw notFound('Dosya bulunamadı.');
  if (f.agent_id !== agentId) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
  const l = (await one<any>(cx, 'SELECT * FROM leases WHERE id=$1 FOR UPDATE', [f.lease_id]))!;
  if (l.file_state === 'closed') throw conflict('Kapanmış dosyanın şartları değiştirilemez.', 'file_closed');
  if (l.status === 'active') throw conflict('Aktif kiranın şartları bu uçtan değiştirilemez; kira artışı veya değişiklik önerisi kullanın.', 'active_lease');
  const rent = p.rent !== undefined ? kurus(p.rent) : l.rent, dep = p.deposit !== undefined ? kurus(p.deposit) : l.deposit_amount;
  const start = p.startDate ?? l.start_date, end = p.endDate ?? l.end_date, payDay = p.payDay ?? l.pay_day;
  if (end <= start) throw bad('Bitiş tarihi başlangıçtan sonra olmalı.', 'invalid_date');
  if (end > `${Number(start.slice(0, 4)) + 10}${start.slice(4)}`) throw bad('Kira süresi en çok 10 yıl olabilir.', 'invalid_date');
  if (dep !== l.deposit_amount && l.deposit_status === 'received') throw conflict('Depozito dekontu kaydedilmiş; tutar değiştirilemez.', 'deposit_received');
  let incType = l.increase_type, incValue = l.increase_value;
  if (p.increase) {
    const inc = p.increase;
    if (inc.type === 'percent') { const n = Number((inc.value ?? '').replace(',', '.')); if (!/^\d{1,3}([.,]\d{1,2})?$/.test(inc.value ?? '') || !(n > 0 && n <= 100)) throw bad('Yıllık artış oranı 0 ile 100 arasında olmalı.', 'invalid_increase'); }
    if (inc.type === 'other' && (inc.value ?? '').length < 3) throw bad('Artış koşulunu en az 3 karakterle yazın.', 'invalid_increase');
    incType = inc.type; incValue = inc.type === 'inflation' ? null : (inc.value?.replace(',', '.') ?? null);
  }
  const bd = breakdown(rent, Number(l.fee_rate)); // dosyaya kilitli hizmet bedeli oranı
  await cx.query(`UPDATE leases SET rent=$2, fee=$3, tax=$4, total=$5, deposit_amount=$6, start_date=$7, end_date=$8, pay_day=$9, increase_type=$10, increase_value=$11 WHERE id=$1`,
    [l.id, bd.rent, bd.fee, bd.tax, bd.total, dep, start, end, payDay, incType, incValue]);
  const version = await snapshotTerms(cx, l.id, agentId, 'Danışman şartları düzeltti');
  if (version === null) return { changed: false as const };
  // tüm adımların onayı sıfırlanır: şartlar değiştiği için tutanak ve taslak da yeniden onaylanmalı
  await cx.query(`DELETE FROM approvals WHERE file_id=$1`, [f.id]);
  await cx.query(`UPDATE handovers SET signed_by_tenant=false, signed_by_landlord=false WHERE lease_id=$1 AND kind='entry'`, [l.id]);
  await setStage(cx, f.id, 'terms');
  await createApprovals(cx, f.id, 'terms');
  await logEvent(cx, l.id, agentId, 'terms_changed', { version });
  const members = await many<any>(cx, `SELECT user_id, role FROM file_members WHERE lease_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord')`, [l.id]);
  for (const m of members) await notify(cx, m.user_id, { title: 'Kira şartları değişti', body: `${f.title} için şartlar güncellendi. Yeniden onaylamanız gerekiyor.`, kind: 'approval', link: m.role === 'tenant' ? 'M72' : 'M73' });
  return { changed: true as const, version, total: tl(bd.total) };
}

/** Bekleyen onayları yeniden gönderir: 7 günlük süre yeniden başlar, hatırlatmalar sıfırlanır (O1). */
export async function resendApprovals(cx: Q, agentId: string, fileId: string) {
  const f = await one<any>(cx, `SELECT f.*, p.title FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE f.id=$1`, [fileId]);
  if (!f) throw notFound('Dosya bulunamadı.');
  if (f.agent_id !== agentId) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
  const pend = await many<any>(cx, `SELECT id, user_id, party FROM approvals WHERE file_id=$1 AND status='pending'`, [fileId]);
  if (!pend.length) throw conflict('Bekleyen onay yok.', 'nothing_pending');
  await cx.query(`UPDATE approvals SET created_at=demo_now() WHERE file_id=$1 AND status='pending'`, [fileId]);
  await cx.query(`DELETE FROM approval_reminders WHERE approval_id = ANY($1::uuid[])`, [pend.map((a) => a.id)]);
  for (const a of pend) await notify(cx, a.user_id, { title: 'Onayınız bekleniyor', body: `${f.title} dosyasında onayınız bekleniyor.`, kind: 'approval', link: a.party === 'tenant' ? 'M72' : 'M73' });
  await logEvent(cx, f.lease_id, agentId, 'invite_resent', { count: pend.length });
  return { resent: pend.length };
}

/** Onay hatırlatmaları: 2., 4. ve 6. günde taraflara; 7. günde süre doldu bilgisi danışmana (O1). Aynı hatırlatma bir kez gider. */
export async function approvalReminders(db: DB, onDate: string = today()) {
  const rows = await many<any>(db, `SELECT a.id, a.user_id, a.party, a.step, a.created_at, f.file_no, f.agent_id, f.lease_id, p.title, l.file_state
    FROM approvals a JOIN agent_files f ON f.id=a.file_id JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id
    WHERE a.status='pending' AND l.file_state NOT IN ('closed','suspended')`);
  let reminded = 0, expired = 0;
  for (const a of rows) {
    const age = diffDays(onDate, new Date(a.created_at).toISOString().slice(0, 10));
    const day = age >= 7 ? 7 : [6, 4, 2].find((d) => age >= d);
    if (!day) continue;
    const ins = await db.query('INSERT INTO approval_reminders(approval_id, day) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1', [a.id, day]);
    if (!ins.rowCount) continue;
    if (day === 7) {
      expired++;
      await notify(db, a.agent_id, { title: 'Onay süresi doldu', body: `${a.file_no} · ${a.title}: ${a.party === 'tenant' ? 'kiracı' : 'ev sahibi'} 7 gündür yanıt vermedi. Yeniden gönderebilirsiniz.`, kind: 'approval', link: 'A08' });
      await logEvent(db, a.lease_id, null, 'approval_expired', { party: a.party });
    } else {
      reminded++;
      await notify(db, a.user_id, { title: 'Onayınız bekleniyor', body: `${a.title} dosyasında onayınız hâlâ bekleniyor.`, kind: 'approval', link: a.party === 'tenant' ? 'M72' : 'M73' });
    }
  }
  return { reminded, expired };
}
export const approvalAgeDays = (createdAt: string | Date, onDate: string = today()) => diffDays(onDate, new Date(createdAt).toISOString().slice(0, 10));
void addDays;

// ---------- Dosya yaşam döngüsü: bitiş, uzatma, fesih, depozito iadesi, kapanış (D8, D9) ----------
import { periodsBetween, dueDateFor } from '../lib/dates.ts';
import { transition, snapshotTerms as snap } from './filemodel.ts';

async function agentFile(cx: Q, agentId: string, fileId: string) {
  const f = await one<any>(cx, `SELECT f.*, p.title, l.file_state, l.status AS lease_status, l.end_date, l.start_date, l.rent, l.fee, l.tax, l.total, l.pay_day, l.deposit_status, l.deposit_refund_status FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE f.id=$1 FOR UPDATE OF f`, [fileId]);
  if (!f) throw notFound('Dosya bulunamadı.');
  if (f.agent_id !== agentId) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
  return f;
}
const parties = (cx: Q, leaseId: string) => many<any>(cx, `SELECT user_id, role FROM file_members WHERE lease_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord')`, [leaseId]);

/** Bitişe 60 gün kala aktif dosyalar "bitiyor" durumuna geçer; danışman ve taraflara bilgi gider (bir kez). */
export async function endingNotices(db: DB, onDate: string = today()) {
  const rows = await many<any>(db, `SELECT l.id, l.end_date, f.agent_id, f.file_no, p.title FROM leases l JOIN agent_files f ON f.lease_id=l.id JOIN properties p ON p.id=l.property_id WHERE l.status='active' AND l.file_state='active'`);
  let n = 0;
  for (const l of rows) {
    const left = diffDays(l.end_date, onDate);
    if (left > 60 || left < 0) continue;
    await transition(db, l.id, 'ending', null, `Bitişe ${left} gün kaldı`);
    n++;
    await notify(db, l.agent_id, { title: 'Kira bitişe yaklaşıyor', body: `${l.file_no} · ${l.title}: sözleşme ${l.end_date} tarihinde bitiyor. Uzatma veya tahliye için işlem yapın.`, kind: 'file', link: 'A08' });
    for (const m of await parties(db, l.id)) await notify(db, m.user_id, { title: 'Kira sözleşmeniz bitişe yaklaşıyor', body: `${l.title} kirası ${l.end_date} tarihinde sona eriyor. Danışmanınız sizinle iletişime geçecek.`, kind: 'file' });
  }
  return { ending: n };
}

/** Süre uzatma: aynı dosyada yeni dönemler açılır, şart sürümü kaydedilir. */
export async function extendLease(cx: Q, agentId: string, fileId: string, newEnd: string) {
  const f = await agentFile(cx, agentId, fileId);
  if (f.lease_status !== 'active' || !['active', 'ending'].includes(f.file_state)) throw conflict('Yalnız aktif veya bitişe yaklaşan kira uzatılabilir.', 'wrong_state');
  if (newEnd <= f.end_date) throw bad('Yeni bitiş tarihi mevcut bitişten sonra olmalı.', 'invalid_date');
  if (newEnd > `${Number(f.start_date.slice(0, 4)) + 10}${f.start_date.slice(4)}`) throw bad('Kira süresi en çok 10 yıl olabilir.', 'invalid_date');
  const last = (await one<any>(cx, `SELECT max(period) AS m FROM payments WHERE lease_id=$1 AND kind='rent'`, [f.lease_id]))!.m as string | null;
  let added = 0;
  for (const per of periodsBetween(f.start_date, newEnd)) {
    if (last && per <= last) continue;
    await cx.query(`INSERT INTO payments(lease_id,period,rent,fee,tax,total,due_date,status) VALUES ($1,$2,$3,$4,$5,$6,$7,'upcoming')`, [f.lease_id, per, f.rent, f.fee, f.tax, f.total, dueDateFor(per, f.pay_day)]);
    added++;
  }
  await cx.query('UPDATE leases SET end_date=$2 WHERE id=$1', [f.lease_id, newEnd]);
  await snap(cx, f.lease_id, agentId, 'Süre uzatıldı');
  if (f.file_state === 'ending') await transition(cx, f.lease_id, 'active', agentId, 'Süre uzatıldı');
  await logEvent(cx, f.lease_id, agentId, 'lease_extended', { endDate: newEnd });
  for (const m of await parties(cx, f.lease_id)) await notify(cx, m.user_id, { title: 'Kira süresi uzatıldı', body: `${f.title} kirası ${newEnd} tarihine kadar uzatıldı.`, kind: 'file' });
  return { endDate: newEnd, periodsAdded: added };
}

/** Erken fesih: danışman öneri açar, ceza veya bedeli taraflar kendi arasında çözer; iki taraf onaylayınca kalan dönemler kapanır. */
export async function proposeTermination(cx: Q, agentId: string, fileId: string, endDate: string, reason: string) {
  const f = await agentFile(cx, agentId, fileId);
  if (f.lease_status !== 'active' || !['active', 'ending'].includes(f.file_state)) throw conflict('Yalnız aktif kira feshedilebilir.', 'wrong_state');
  if (endDate < today() || endDate > f.end_date) throw bad('Fesih tarihi bugünden önce veya sözleşme bitişinden sonra olamaz.', 'invalid_date');
  const open = await one(cx, `SELECT 1 FROM terminations WHERE lease_id=$1 AND status='pending'`, [f.lease_id]);
  if (open) throw conflict('Bu kirada bekleyen bir fesih önerisi var.', 'termination_pending');
  const t = await one<any>(cx, `INSERT INTO terminations(lease_id,end_date,reason,proposed_by) VALUES ($1,$2,$3,$4) RETURNING *`, [f.lease_id, endDate, reason, agentId]);
  await logEvent(cx, f.lease_id, agentId, 'termination_proposed', { endDate });
  for (const m of await parties(cx, f.lease_id)) await notify(cx, m.user_id, { title: 'Kira feshi onayınızda', body: `${f.title} kirasının ${endDate} tarihinde sona ermesi öneriliyor. Onaylayın veya reddedin.`, kind: 'approval' });
  return { id: t.id, endDate, status: 'pending' as const };
}
export async function respondTermination(cx: Q, user: { id: string }, leaseId: string, accept: boolean, party: 'tenant' | 'landlord') {
  const t = await one<any>(cx, `SELECT * FROM terminations WHERE lease_id=$1 AND status='pending' FOR UPDATE`, [leaseId]);
  if (!t) throw notFound('Bekleyen fesih önerisi yok.');
  const col = party === 'tenant' ? 'tenant_ok' : 'landlord_ok';
  if (!accept) {
    await cx.query(`UPDATE terminations SET status='cancelled' WHERE id=$1`, [t.id]);
    await logEvent(cx, leaseId, user.id, 'termination_rejected', { role: party });
    const f = await one<any>(cx, 'SELECT agent_id FROM agent_files WHERE lease_id=$1', [leaseId]);
    await notify(cx, f?.agent_id, { title: 'Fesih önerisi reddedildi', body: `${party === 'tenant' ? 'Kiracı' : 'Ev sahibi'} fesih önerisini reddetti.`, kind: 'approval', link: 'A08' });
    return { status: 'cancelled' as const };
  }
  await cx.query(`UPDATE terminations SET ${col}=true WHERE id=$1`, [t.id]);
  const u = (await one<any>(cx, 'SELECT * FROM terminations WHERE id=$1', [t.id]))!;
  if (!(u.tenant_ok && u.landlord_ok)) return { status: 'pending' as const };
  await cx.query(`UPDATE terminations SET status='approved' WHERE id=$1`, [t.id]);
  const removed = await cx.query(`DELETE FROM payments WHERE lease_id=$1 AND kind='rent' AND status IN ('upcoming','due','failed') AND due_date > $2 RETURNING id`, [leaseId, u.end_date]);
  await cx.query('UPDATE leases SET end_date=$2 WHERE id=$1', [leaseId, u.end_date]);
  await snap(cx, leaseId, user.id, 'Erken fesih');
  await transition(cx, leaseId, 'ending', user.id, 'Fesih onaylandı').catch(() => {});
  await logEvent(cx, leaseId, user.id, 'termination_approved', { endDate: u.end_date, cancelledPayments: removed.rowCount ?? 0 });
  const f = await one<any>(cx, 'SELECT agent_id FROM agent_files WHERE lease_id=$1', [leaseId]);
  await notify(cx, f?.agent_id, { title: 'Fesih onaylandı', body: `İki taraf ${u.end_date} tarihli feshi onayladı.`, kind: 'approval', link: 'A08' });
  for (const m of await parties(cx, leaseId)) await notify(cx, m.user_id, { title: 'Kira feshi onaylandı', body: `Kira ${u.end_date} tarihinde sona erecek. Sonraki dönemlerin ödemeleri kapatıldı.`, kind: 'file' });
  return { status: 'approved' as const, endDate: u.end_date, cancelledPayments: removed.rowCount ?? 0 };
}
export async function terminationOf(q: Q, leaseId: string) {
  const t = await one<any>(q, `SELECT * FROM terminations WHERE lease_id=$1 ORDER BY created_at DESC LIMIT 1`, [leaseId]);
  return t ? { id: t.id, endDate: t.end_date, reason: t.reason, status: t.status, tenantApproved: t.tenant_ok, landlordApproved: t.landlord_ok } : null;
}

/** Çıkışta depozito iadesinin yapıldığı kaydedilir. */
export async function recordDepositRefund(cx: Q, agentId: string, fileId: string, note: string) {
  const f = await agentFile(cx, agentId, fileId);
  if (f.deposit_status !== 'received') throw conflict('Kaydedilmiş bir depozito yok.', 'no_deposit');
  if (f.deposit_refund_status === 'refunded') throw conflict('Depozito iadesi zaten kaydedilmiş.', 'already_refunded');
  await cx.query(`UPDATE leases SET deposit_refund_status='refunded', deposit_refund_note=$2, deposit_refunded_at=$3 WHERE id=$1`, [f.lease_id, note, today()]);
  await logEvent(cx, f.lease_id, agentId, 'deposit_refunded', { note });
  for (const m of await parties(cx, f.lease_id)) await notify(cx, m.user_id, { title: 'Depozito iadesi kaydedildi', body: `${f.title} depozito iadesi kaydedildi: ${note}`, kind: 'file' });
  return { refunded: true };
}

/** Dosya kapanır: bitiş tarihi geçmiş, ödenmemiş dönem yok, depozito iadesi kaydedilmiş olmalı. Kapalı dosyanın mülkü yeniden kiralanabilir (D1). */
export async function closeFile(cx: Q, agentId: string, fileId: string) {
  const f = await agentFile(cx, agentId, fileId);
  if (f.file_state === 'closed') throw conflict('Dosya zaten kapalı.', 'file_closed');
  if (f.end_date > today()) throw conflict('Sözleşme bitiş tarihi gelmeden dosya kapatılamaz.', 'not_ended');
  const unpaid = await one(cx, `SELECT 1 FROM payments WHERE lease_id=$1 AND kind='rent' AND status NOT IN ('paid','refunded')`, [f.lease_id]);
  if (unpaid) throw conflict('Ödenmemiş kira dönemi var.', 'unpaid_payments');
  const open = await one(cx, `SELECT 1 FROM payouts WHERE lease_id=$1 AND status IN ('scheduled','failed')`, [f.lease_id]);
  if (open) throw conflict('Ev sahibine aktarılmamış tutar var.', 'payouts_pending');
  if (f.deposit_status === 'received' && f.deposit_refund_status !== 'refunded') throw conflict('Depozito iadesi kaydedilmeden dosya kapatılamaz.', 'deposit_refund_missing');
  await cx.query(`UPDATE leases SET status='ended' WHERE id=$1`, [f.lease_id]);
  await cx.query(`UPDATE agent_files SET stage='done', completed_at=COALESCE(completed_at, now()) WHERE id=$1`, [f.id]);
  await logEvent(cx, f.lease_id, agentId, 'file_closed', {});
  for (const m of await parties(cx, f.lease_id)) await notify(cx, m.user_id, { title: 'Kira dosyanız kapandı', body: `${f.title} dosyası kapatıldı. Sözleşme ve dekontlarınıza yine de ulaşabilirsiniz.`, kind: 'file' });
  return { closed: true };
}
