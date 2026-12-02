import type { DB } from '../db/pool.ts';
import { one, many, tx } from '../db/pool.ts';
import type { AuthUser } from '../ctx.ts';
import { payments as bank } from '../adapters/index.ts';
import { conflict, forbidden, HttpError, notFound, unauthorized } from '../lib/errors.ts';
import { addBusinessDays, demoNow, monthName, onDay, today } from '../lib/dates.ts';
import { tl, tlStr } from '../lib/money.ts';
import { notify, audit } from './notify.ts';
import { paymentOut } from './model.ts';
import { recordEarning } from './finance.ts';

const SESSION_TTL_MIN = 10;

/** Kart ile ödeme başlatır -> 3D Secure oturumu. */
export async function startPayment(db: DB, opts: { paymentId: string; card: { last4: string }; userId: string | null; linkToken?: string }) {
  return tx(db, async (c) => {
    const p = await one<any>(c, 'SELECT * FROM payments WHERE id=$1 FOR UPDATE', [opts.paymentId]);
    if (!p) throw notFound('Ödeme bulunamadı.');
    if (p.status === 'paid' || p.status === 'refunded') throw conflict('Bu ödeme zaten tamamlanmış.', 'already_paid');
    if (p.status === 'processing') {
      const live = await one(c, `SELECT 1 FROM payment_sessions WHERE payment_id=$1 AND status='pending' AND created_at > now() - interval '${SESSION_TTL_MIN} minutes'`, [p.id]);
      if (live) throw conflict('Bu ödeme için devam eden bir işlem var. Lütfen banka doğrulamasını tamamlayın.', 'payment_in_progress');
      await c.query(`UPDATE payment_sessions SET status='expired' WHERE payment_id=$1 AND status='pending'`, [p.id]);
    }
    const auth = await bank.authorize(opts.card, p.total);
    if (!auth.ok) {
      await c.query(`UPDATE payments SET status='failed' WHERE id=$1`, [p.id]);
      await c.query('COMMIT'); await c.query('BEGIN'); // başarısız durumu kalıcı olsun
      throw new HttpError(402, 'card_declined', 'Banka ödemeyi reddetti. Lütfen başka bir kart deneyin.');
    }
    const s = await one<any>(c, `INSERT INTO payment_sessions(payment_id,user_id,link_token,card_last4,bank,amount) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [p.id, opts.userId, opts.linkToken ?? null, opts.card.last4, auth.bank, p.total]);
    await c.query(`UPDATE payments SET status='processing' WHERE id=$1`, [p.id]);
    return { status: 'requires_3ds' as const, sessionId: s.id as string, bank: auth.bank, amount: tl(p.total) };
  });
}

/** 3D Secure'dan vazgeçme: bekleyen oturumu kapatır, ödeme tekrar ödenebilir hale gelir. */
export async function cancelPayment(db: DB, opts: { paymentId: string; user: AuthUser | null; linkToken?: string }) {
  return tx(db, async (c) => {
    const p = await one<any>(c, 'SELECT * FROM payments WHERE id=$1 FOR UPDATE', [opts.paymentId]);
    if (!p) throw notFound('Ödeme bulunamadı.');
    if (p.status !== 'processing') return { ok: true, status: p.status };
    const owned = await many<any>(c, `SELECT id FROM payment_sessions WHERE payment_id=$1 AND status='pending' AND ((user_id IS NOT NULL AND user_id=$2) OR (link_token IS NOT NULL AND link_token=$3))`, [p.id, opts.user?.id ?? null, opts.linkToken ?? null]);
    if (!owned.length) throw forbidden('Bu ödeme oturumuna erişim yetkiniz yok.');
    await c.query(`UPDATE payment_sessions SET status='expired' WHERE payment_id=$1 AND status='pending'`, [p.id]);
    await c.query(`UPDATE payments SET status='due' WHERE id=$1 AND status='processing'`, [p.id]);
    return { ok: true, status: 'due' };
  });
}

/** 3D Secure doğrulaması; başarılıysa ödeme tamamlanır, aktarım planlanır, bildirimler oluşur. */
export async function confirm3ds(db: DB, opts: { paymentId: string; sessionId: string; code: string; user: AuthUser | null }) {
  const sess = await one<any>(db, 'SELECT * FROM payment_sessions WHERE id=$1 AND payment_id=$2', [opts.sessionId, opts.paymentId]);
  if (!sess) throw notFound('Ödeme oturumu bulunamadı.');
  // oturum bir kullanıcıya aitse yalnız o kullanıcı tamamlayabilir; bağlantı oturumu token'lıdır
  if (sess.user_id) { if (!opts.user || opts.user.id !== sess.user_id) throw forbidden('Bu ödeme oturumuna erişim yetkiniz yok.'); }
  else if (!sess.link_token) throw forbidden('Bu ödeme oturumuna erişim yetkiniz yok.');
  if (sess.status === 'done') throw conflict('Bu ödeme zaten tamamlanmış.', 'already_paid');
  if (sess.status !== 'pending') throw conflict('Doğrulama oturumunun süresi doldu. Ödemeyi yeniden başlatın.', 'session_expired');
  if (Date.now() - new Date(sess.created_at).getTime() > SESSION_TTL_MIN * 60_000) {
    await db.query(`UPDATE payment_sessions SET status='expired' WHERE id=$1`, [sess.id]);
    await db.query(`UPDATE payments SET status='failed' WHERE id=$1 AND status='processing'`, [opts.paymentId]);
    throw conflict('Doğrulama süresi doldu. Ödemeyi yeniden başlatın.', 'session_expired');
  }
  if (!bank.verify3ds(opts.code)) {
    const attempts = sess.attempts + 1;
    if (attempts >= 5) {
      await db.query(`UPDATE payment_sessions SET status='failed', attempts=$2 WHERE id=$1`, [sess.id, attempts]);
      await db.query(`UPDATE payments SET status='failed' WHERE id=$1 AND status='processing'`, [opts.paymentId]);
      throw new HttpError(429, 'three_ds_locked', 'Çok fazla hatalı deneme. Ödemeyi yeniden başlatın.');
    }
    await db.query('UPDATE payment_sessions SET attempts=$2 WHERE id=$1', [sess.id, attempts]);
    throw unauthorized('Doğrulama kodu hatalı. Lütfen tekrar deneyin.', 'three_ds_failed');
  }
  return tx(db, async (c) => {
    const p = await one<any>(c, 'SELECT * FROM payments WHERE id=$1 FOR UPDATE', [opts.paymentId]);
    const s2 = await one<any>(c, 'SELECT status FROM payment_sessions WHERE id=$1 FOR UPDATE', [sess.id]);
    if (p.status === 'paid' || s2.status !== 'pending') throw conflict('Bu ödeme zaten tamamlanmış.', 'already_paid');
    const seq = await one<any>(c, `SELECT lpad(nextval('receipt_seq')::text, 4, '0') AS n`);
    const receiptNo = `ANH-${sess.card_last4}-${seq.n}`;
    const paidAt = demoNow();
    const upd = await one<any>(c, `UPDATE payments SET status='paid', paid_at=$2, card_last4=$3, receipt_no=$4 WHERE id=$1 RETURNING *`, [p.id, paidAt, sess.card_last4, receiptNo]);
    await c.query(`UPDATE payment_sessions SET status='done' WHERE id=$1`, [sess.id]);
    const l = await one<any>(c, `SELECT l.*, pr.title, t.name AS t_name, ll.name AS l_name FROM leases l JOIN properties pr ON pr.id=l.property_id LEFT JOIN users t ON t.id=l.tenant_id JOIN users ll ON ll.id=l.landlord_id WHERE l.id=$1`, [p.lease_id]);
    const acct = await one<any>(c, 'SELECT iban FROM landlord_accounts WHERE user_id=$1 AND verified', [l.landlord_id]);
    const { maskIban } = await import('../lib/iban.ts');
    const dueBy = addBusinessDays(today(), 3);
    const isDeposit = p.kind === 'deposit';
    await c.query(
      `INSERT INTO payouts(payment_id,lease_id,landlord_id,amount,status,period,due_by,iban_masked,kind) VALUES ($1,$2,$3,$4,'scheduled',$5,$6,$7,$8)`,
      [p.id, l.id, l.landlord_id, p.rent, p.period, dueBy, acct ? maskIban(acct.iban) : null, isDeposit ? 'deposit' : 'rent']);
    if (isDeposit) {
      await c.query(`UPDATE leases SET deposit_status='received', deposit_received_at=$2, deposit_recorded_at=COALESCE(deposit_recorded_at,$2), deposit_receipt_uploaded_at=$2, deposit_method='Sistem üzerinden kart', deposit_reference=$3 WHERE id=$1`, [l.id, today(), receiptNo]);
      await notify(c, l.tenant_id, { title: 'Depozito ödendi', body: `${tlStr(p.total)} tutarındaki depozito ödemeniz alındı. Dekontunuz hazır.`, kind: 'payment', link: 'M26' });
      await notify(c, l.landlord_id, { title: 'Depozito ödendi', body: `${l.title} için depozito ödemesi alındı. Tutar en geç ${onDay(dueBy)} hesabınıza aktarılır.`, kind: 'payment', link: 'M50' });
      await recordEarning(c, { id: p.id, fee: Number(p.fee) }, l);
      await audit(c, opts.user?.id ?? null, 'deposit_paid', p.id, { receiptNo });
      return upd;
    }
    await notify(c, l.tenant_id, { title: `${monthName(p.period)} kirası ödendi`, body: `${tlStr(p.total)} tutarındaki ödemeniz alındı. Dekontunuz hazır.`, kind: 'payment', link: 'M26' });
    await notify(c, l.landlord_id, { title: `${monthName(p.period)} kirası ödendi`, body: `${l.title} için kira ödemesi alındı. Tutar en geç ${onDay(dueBy)} hesabınıza aktarılır.`, kind: 'payment', link: 'M50' });
    await recordEarning(c, { id: p.id, fee: Number(p.fee) }, l);
    await audit(c, opts.user?.id ?? null, 'payment_paid', p.id, { receiptNo });
    return upd;
  }).then((p) => paymentOut(p));
}
