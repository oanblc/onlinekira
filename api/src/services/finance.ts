import type { DB, Q } from '../db/pool.ts';
import { many, one } from '../db/pool.ts';
import { bad, conflict, forbidden, HttpError, notFound } from '../lib/errors.ts';
import { addBusinessDays, diffDays, today } from '../lib/dates.ts';
import { tl, tlStr } from '../lib/money.ts';
import { maskIban, normalizeIban, validateIban } from '../lib/iban.ts';
import { logEvent } from './filemodel.ts';
import { notify } from './notify.ts';

const trNorm = (s: string) => s.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();

/** Ödeme alınınca danışmana hizmet bedelinden dosyaya kilitli pay yazılır (E1). */
export async function recordEarning(c: Q, p: { id: string; fee: number }, l: { id: string; agent_id: string | null; agent_share_rate: number | string }) {
  if (!l.agent_id) return;
  const rate = Number(l.agent_share_rate), amount = Math.round(p.fee * rate);
  if (!(amount > 0)) return;
  await c.query('INSERT INTO agent_earnings(payment_id, lease_id, agent_id, amount, rate) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (payment_id) DO NOTHING', [p.id, l.id, l.agent_id, amount, rate]);
}
/** İade veya iptalde pay geri düşülür (E3). */
export async function reverseEarning(c: Q, paymentId: string) {
  await c.query(`UPDATE agent_earnings SET status='reversed', reversed_at=demo_now() WHERE payment_id=$1 AND status IN ('pending','paid')`, [paymentId]);
}
export async function earningsSummary(q: Q, agentId: string) {
  const s = await one<any>(q, `SELECT coalesce(sum(amount) FILTER (WHERE status='pending'),0) AS pending, coalesce(sum(amount) FILTER (WHERE status='paid'),0) AS paid, coalesce(sum(amount) FILTER (WHERE status='reversed'),0) AS reversed FROM agent_earnings WHERE agent_id=$1`, [agentId]);
  const items = await many<any>(q, `SELECT e.*, pr.title, p.period, p.kind FROM agent_earnings e JOIN payments p ON p.id=e.payment_id JOIN leases l ON l.id=e.lease_id JOIN properties pr ON pr.id=l.property_id WHERE e.agent_id=$1 ORDER BY e.created_at DESC, e.id LIMIT 50`, [agentId]);
  return { pending: tl(s.pending), paid: tl(s.paid), reversed: tl(s.reversed), items: items.map((e) => ({ id: e.id, address: e.title, period: e.period, kind: e.kind, amount: tl(e.amount), rate: Number(e.rate), status: e.status, at: new Date(e.created_at).toISOString() })) };
}
/** Birikmiş kazançları IBAN'ı olan danışmanlara öder (aylık çalıştırılır). */
export async function payEarnings(db: DB) {
  const rows = await many<any>(db, `SELECT e.agent_id, sum(e.amount) AS total, count(*)::int AS n FROM agent_earnings e JOIN agents a ON a.user_id=e.agent_id WHERE e.status='pending' AND a.iban IS NOT NULL GROUP BY e.agent_id`);
  for (const r of rows) {
    await db.query(`UPDATE agent_earnings SET status='paid', paid_at=demo_now() WHERE agent_id=$1 AND status='pending'`, [r.agent_id]);
    await notify(db, r.agent_id, { title: 'Kazancınız hesabınıza aktarıldı', body: `${tlStr(Number(r.total))} tutarındaki kazancınız IBAN’ınıza gönderildi.`, kind: 'payment' });
  }
  return { agents: rows.length, total: tl(rows.reduce((a, r) => a + Number(r.total), 0)) };
}
export async function setAgentIban(q: Q, userId: string, b: { holder: string; iban: string; taxNo?: string; taxOffice?: string; companyTitle?: string }) {
  if (!validateIban(b.iban)) throw new HttpError(422, 'invalid_iban', 'IBAN geçersiz. Lütfen TR ile başlayan 26 haneli IBAN’ınızı kontrol edin.');
  const me = await one<any>(q, 'SELECT u.name, a.company_title FROM users u JOIN agents a ON a.user_id=u.id WHERE u.id=$1', [userId]);
  const ok = [me.name, b.companyTitle ?? me.company_title].filter(Boolean).some((n: string) => trNorm(n) === trNorm(b.holder));
  if (!ok) throw new HttpError(422, 'iban_holder_mismatch', 'Hesap sahibi adı, adınız veya şirket unvanınızla eşleşmiyor.');
  await q.query('UPDATE agents SET iban=$2, iban_holder=$3, tax_no=COALESCE($4,tax_no), tax_office=COALESCE($5,tax_office), company_title=COALESCE($6,company_title) WHERE user_id=$1', [userId, normalizeIban(b.iban), b.holder.trim(), b.taxNo ?? null, b.taxOffice ?? null, b.companyTitle ?? null]);
}
export async function agentIbanOut(q: Q, userId: string) {
  const a = await one<any>(q, 'SELECT iban, iban_holder, tax_no, tax_office, company_title FROM agents WHERE user_id=$1', [userId]);
  return { ibanMasked: a?.iban ? maskIban(a.iban) : null, holder: a?.iban_holder ?? null, taxNo: a?.tax_no ?? null, taxOffice: a?.tax_office ?? null, companyTitle: a?.company_title ?? null };
}

/** Danışman ev sahibinin IBAN'ını girer: hesap sahibi adı ev sahibiyle eşleşmeli ve ev sahibi onaylayana kadar aktarım bekler (Ö4). */
export async function agentSetLandlordIban(cx: Q, agentId: string, fileId: string, b: { holder: string; iban: string }) {
  const f = await one<any>(cx, `SELECT f.*, l.landlord_id, l.file_state, p.title FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE f.id=$1`, [fileId]);
  if (!f) throw notFound('Dosya bulunamadı.');
  if (f.agent_id !== agentId) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
  if (f.file_state === 'closed') throw conflict('Kapanmış dosyada IBAN girilemez.', 'file_closed');
  if (!validateIban(b.iban)) throw new HttpError(422, 'invalid_iban', 'IBAN geçersiz. Lütfen TR ile başlayan 26 haneli IBAN’ı kontrol edin.');
  const landlord = await one<any>(cx, 'SELECT name FROM users WHERE id=$1', [f.landlord_id]);
  if (![f.landlord_name, landlord?.name].filter(Boolean).some((n: string) => trNorm(n) === trNorm(b.holder))) throw new HttpError(422, 'iban_holder_mismatch', 'IBAN hesap sahibi, dosyadaki ev sahibiyle eşleşmiyor. Hesap başka bir kişiye ait olamaz.');
  const iban = normalizeIban(b.iban);
  const ex = await one<any>(cx, 'SELECT * FROM landlord_accounts WHERE user_id=$1', [f.landlord_id]);
  if (!ex) await cx.query(`INSERT INTO landlord_accounts(user_id,holder,iban,verified,entered_by) VALUES ($1,$2,$3,false,$4)`, [f.landlord_id, b.holder.trim(), iban, agentId]);
  else if (ex.iban === iban) throw conflict('Bu IBAN zaten kayıtlı.', 'same_iban');
  else await cx.query('UPDATE landlord_accounts SET pending_iban=$2, pending_holder=$3, pending_at=$4, entered_by=$5, updated_at=now() WHERE user_id=$1', [f.landlord_id, iban, b.holder.trim(), today(), agentId]);
  await logEvent(cx, f.lease_id, agentId, 'iban_entered', { ibanMasked: maskIban(iban) });
  await notify(cx, f.landlord_id, { title: 'IBAN onayınızı bekliyor', body: `${f.title} için danışmanınız ${maskIban(iban)} IBAN’ını girdi. Size aitse onaylayın; onaylayana kadar aktarım yapılmaz.`, kind: 'payment', link: 'M49' });
  return { ibanMasked: maskIban(iban), status: 'awaiting_landlord_confirmation' as const };
}
/** Ev sahibi SMS koduyla IBAN'ı onaylar; hata nedeniyle bekleyen aktarımlar yeniden planlanır (Ö6). */
export async function confirmLandlordIban(cx: Q, userId: string) {
  const row = await one<any>(cx, `UPDATE landlord_accounts SET iban=COALESCE(pending_iban,iban), holder=COALESCE(pending_holder,holder), pending_iban=NULL, pending_holder=NULL, pending_at=NULL, verified=true WHERE user_id=$1 RETURNING *`, [userId]);
  if (!row) throw notFound('Hesap bulunamadı.');
  await rescheduleFailedPayouts(cx, userId, row.iban);
  await notify(cx, userId, { title: 'IBAN doğrulandı', body: 'Hesabınız doğrulandı; aktarımlar bu hesaba yapılır.', kind: 'payment', link: 'M49' });
  return row;
}
export async function rescheduleFailedPayouts(cx: Q, landlordId: string, iban: string) {
  const r = await cx.query(`UPDATE payouts SET status='scheduled', fail_reason=NULL, due_by=$2, iban_masked=$3 WHERE landlord_id=$1 AND status='failed' RETURNING id`, [landlordId, addBusinessDays(today(), 1), maskIban(iban)]);
  return r.rowCount ?? 0;
}
/** Banka aktarımı iade ettiğinde yönetim işaretler; ev sahibine IBAN düzeltme çağrısı gider (Ö6). */
export async function failPayout(cx: Q, payoutId: string, reason: string) {
  const p = await one<any>(cx, 'SELECT * FROM payouts WHERE id=$1 FOR UPDATE', [payoutId]);
  if (!p) throw notFound('Aktarım bulunamadı.');
  if (p.status === 'paid') throw conflict('Tamamlanmış aktarım başarısız işaretlenemez.', 'already_paid');
  await cx.query(`UPDATE payouts SET status='failed', fail_reason=$2, sent_at=NULL WHERE id=$1`, [payoutId, reason]);
  await notify(cx, p.landlord_id, { title: 'Aktarım yapılamadı', body: `${tlStr(p.amount)} tutarındaki aktarım bankaca iade edildi (${reason}). IBAN’ınızı kontrol edip güncelleyin.`, kind: 'payment', link: 'M49' });
}

/** Ödeme hatırlatmaları: vadeden 3 gün önce, vade günü, +1 ve +3. gün. Ev sahibine ve danışmana gecikme bilgisi gider; aynı hatırlatma bir kez gönderilir (Ö1). */
export async function paymentReminders(db: DB, onDate: string = today()) {
  const rows = await many<any>(db, `SELECT p.id, p.period, p.total, p.due_date, l.tenant_id, l.landlord_id, l.agent_id, pr.title, t.name AS tname
    FROM payments p JOIN leases l ON l.id=p.lease_id JOIN properties pr ON pr.id=l.property_id LEFT JOIN users t ON t.id=l.tenant_id
    WHERE p.kind='rent' AND p.status IN ('upcoming','due','failed') AND l.status='active' AND l.file_state IN ('active','ending')`);
  let sent = 0;
  for (const p of rows) {
    const d = diffDays(onDate, p.due_date);
    const kind = d >= 3 ? 'late3' : d >= 1 ? 'late1' : d === 0 ? 'today' : d >= -3 ? 'soon3' : null;
    if (!kind) continue;
    const ins = await db.query('INSERT INTO payment_reminders(payment_id, kind) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1', [p.id, kind]);
    if (!ins.rowCount) continue;
    sent++;
    const amt = tlStr(p.total);
    if (kind === 'soon3') await notify(db, p.tenant_id, { title: 'Kira ödemeniz yaklaşıyor', body: `${p.title} kirası ${p.due_date} tarihinde (${amt}).`, kind: 'payment', link: 'M22' });
    else if (kind === 'today') await notify(db, p.tenant_id, { title: 'Bugün kira ödeme günü', body: `${p.title} için ${amt} ödemeniz bugün.`, kind: 'payment', link: 'M22' });
    else if (kind === 'late1') {
      await notify(db, p.tenant_id, { title: 'Kira ödemeniz gecikti', body: `${p.title} kirası (${amt}) vadesini geçti. Ödemenizi yapabilirsiniz.`, kind: 'payment', link: 'M22' });
      await notify(db, p.landlord_id, { title: 'Kira ödemesi gecikti', body: `${p.title}: ${p.tname ?? 'Kiracı'} ${p.period} kirasını vadesinde ödemedi. Bilgi amaçlı bildirimdir.`, kind: 'payment' });
      await notify(db, p.agent_id, { title: 'Gecikmiş ödeme', body: `${p.title}: ${p.tname ?? 'kiracı'} ${p.period} kirası gecikti.`, kind: 'payment', link: 'A08' });
    } else await notify(db, p.tenant_id, { title: 'Kira ödemeniz 3 gündür gecikmiş', body: `${p.title} kirası (${amt}) hâlâ ödenmedi.`, kind: 'payment', link: 'M22' });
    if (kind === 'late3') await notify(db, p.agent_id, { title: 'Gecikme sürüyor', body: `${p.title}: ${p.tname ?? 'kiracı'} ${p.period} kirası 3 gündür ödenmedi.`, kind: 'payment', link: 'A08' });
  }
  return { sent };
}
export async function overdueFor(q: Q, agentId: string, onDate: string = today()) {
  const rows = await many<any>(q, `SELECT p.id, p.period, p.total, p.due_date, f.id AS file_id, f.file_no, pr.title, t.name AS tname
    FROM payments p JOIN leases l ON l.id=p.lease_id JOIN agent_files f ON f.lease_id=l.id JOIN properties pr ON pr.id=l.property_id LEFT JOIN users t ON t.id=l.tenant_id
    WHERE f.agent_id=$1 AND p.kind='rent' AND p.status IN ('upcoming','due','failed') AND p.due_date < $2 AND l.status='active' ORDER BY p.due_date, f.file_no`, [agentId, onDate]);
  return rows.map((p) => ({ paymentId: p.id, fileId: p.file_id, fileNo: p.file_no, address: p.title, tenantName: p.tname, period: p.period, total: tl(p.total), dueDate: p.due_date, daysLate: diffDays(onDate, p.due_date) }));
}
void bad;
