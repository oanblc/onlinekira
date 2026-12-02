import { checkCard } from '../lib/card.ts';
import { Hono } from 'hono';
import { z } from 'zod';
import crypto from 'node:crypto';
import type { Env } from '../ctx.ts';
import type { DB } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import { config } from '../config.ts';
import { sms } from '../adapters/index.ts';
import { nfc } from '../adapters/index.ts';
import { setting } from '../services/settings.ts';
import { bad, conflict, forbidden, HttpError, notFound, unauthorized } from '../lib/errors.ts';
import { body, idParam } from '../lib/validate.ts';
import { normalizePhone, PHONE_RE } from '../lib/phone.ts';
import { signToken } from '../lib/token.ts';
import { userOut } from '../services/model.ts';
import { audit, notify } from '../services/notify.ts';
import { anonymizeUser } from '../services/privacy.ts';
import { iso, today } from '../lib/dates.ts';

const phoneSchema = z.string().transform(normalizePhone).refine((p) => PHONE_RE.test(p), 'Geçerli bir cep telefonu girin (05xx xxx xx xx).');
const MAX_ATTEMPTS = 5;

export function authPublic(db: DB) {
  const r = new Hono<Env>();

  r.post('/auth/otp/request', async (c) => {
    const { phone } = await body(c, z.object({ phone: z.string() }));
    const p = normalizePhone(phone);
    if (!PHONE_RE.test(p)) throw bad('Geçerli bir cep telefonu girin (05xx xxx xx xx).', 'invalid_phone');
    const ex = await one<any>(db, 'SELECT locked_until FROM otp_codes WHERE phone=$1', [p]);
    if (ex?.locked_until && new Date(ex.locked_until) > new Date()) throw new HttpError(429, 'otp_locked', 'Çok fazla hatalı deneme yaptınız. Lütfen 15 dakika sonra tekrar deneyin.');
    await db.query(
      `INSERT INTO otp_codes(phone,code,attempts,locked_until,expires_at) VALUES ($1,$2,0,NULL, now() + interval '5 minutes')
       ON CONFLICT (phone) DO UPDATE SET code=$2, attempts=0, locked_until=NULL, expires_at=now() + interval '5 minutes', created_at=now()`,
      [p, config.otpCode]);
    await sms.send(p, `Anahtar doğrulama kodunuz: ${config.otpCode}`);
    return c.json({ ok: true, ...(config.demo ? { devCode: config.otpCode } : {}) });
  });

  r.post('/auth/otp/verify', async (c) => {
    const b = await body(c, z.object({ phone: z.string(), code: z.string().min(1).max(10), name: z.string().trim().max(80).optional(), role: z.enum(['tenant', 'landlord']).optional(), intent: z.literal('agent').optional() }));
    const p = normalizePhone(b.phone);
    if (!PHONE_RE.test(p)) throw bad('Geçerli bir cep telefonu girin.', 'invalid_phone');
    const row = await one<any>(db, 'SELECT * FROM otp_codes WHERE phone=$1', [p]);
    if (row?.locked_until && new Date(row.locked_until) > new Date()) throw new HttpError(429, 'otp_locked', 'Çok fazla hatalı deneme yaptınız. Lütfen 15 dakika sonra tekrar deneyin.');
    if (!row || new Date(row.expires_at) < new Date()) throw unauthorized('Doğrulama kodu geçersiz veya süresi dolmuş. Yeni kod isteyin.', 'otp_invalid');
    if (row.code !== b.code) {
      const attempts = row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await db.query(`UPDATE otp_codes SET attempts=$2, locked_until=now() + interval '15 minutes' WHERE phone=$1`, [p, attempts]);
        throw new HttpError(429, 'otp_locked', 'Çok fazla hatalı deneme yaptınız. Lütfen 15 dakika sonra tekrar deneyin.');
      }
      await db.query('UPDATE otp_codes SET attempts=$2 WHERE phone=$1', [p, attempts]);
      throw unauthorized(`Kod hatalı. Kalan deneme hakkınız: ${MAX_ATTEMPTS - attempts}.`, 'otp_invalid');
    }
    const out = await tx(db, async (cx) => {
      await cx.query('DELETE FROM otp_codes WHERE phone=$1', [p]);
      let u = await one<any>(cx, 'SELECT * FROM users WHERE phone=$1 AND deleted_at IS NULL', [p]);
      let isNew = false;
      if (!u && setting('identity_gate') >= 1 && b.intent !== 'agent') {
        // Kimlik kapısı açıkken yalnız bir dosyada veya davette adı geçen numara hesap açabilir (U1).
        const claim = await one(cx, `SELECT 1 FROM agent_files WHERE tenant_phone=$1 OR landlord_phone=$1 UNION ALL SELECT 1 FROM invites WHERE phone=$1 AND status='pending' LIMIT 1`, [p]);
        if (!claim) throw new HttpError(403, 'no_file', 'Henüz bir kira dosyanız yok. Emlakçınızın sizi dosyaya eklemesi gerekir.');
      }
      if (!u) {
        isNew = true;
        u = await one(cx, `INSERT INTO users(phone,name,roles) VALUES ($1,$2,$3) RETURNING *`, [p, b.name ?? '', [b.role ?? 'tenant']]);
        await cx.query('INSERT INTO notification_prefs(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
        await notify(cx, u.id, { title: 'Anahtar’a hoş geldiniz', body: 'Hesabınız oluşturuldu. Kimliğinizi doğrulayarak devam edebilirsiniz.', kind: 'system' });
      } else if (b.name && !u.name) {
        u = await one(cx, 'UPDATE users SET name=$2 WHERE id=$1 RETURNING *', [u.id, b.name]);
      }
      const sid = crypto.randomUUID();
      const exp = Date.now() + 30 * 86400_000;
      await cx.query('INSERT INTO sessions(id,user_id,expires_at) VALUES ($1,$2,$3)', [sid, u.id, new Date(exp)]);
      await audit(cx, u.id, 'login', u.id);
      return { token: signToken({ sid, uid: u.id, exp }), user: userOut(u), isNew };
    });
    return c.json(out);
  });

  r.get('/support/faq', (c) => c.json(FAQ));
  return r;
}

export function authRoutes(db: DB) {
  const a = new Hono<Env>();

  a.post('/auth/logout', async (c) => {
    await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [c.get('sid')]);
    return c.json({ ok: true });
  });
  a.get('/me', (c) => c.json(userOut(c.get('user'))));
  a.patch('/me', async (c) => {
    const b = await body(c, z.object({ name: z.string().trim().min(2).max(80).optional(), email: z.string().email().max(120).nullable().optional(), appLock: z.boolean().optional(), biometric: z.boolean().optional() }));
    const u = c.get('user');
    const row = await one(db, `UPDATE users SET name=COALESCE($2,name), email=CASE WHEN $3::boolean THEN $4 ELSE email END, app_lock=COALESCE($5,app_lock), biometric=COALESCE($6,biometric) WHERE id=$1 RETURNING *`,
      [u.id, b.name ?? null, 'email' in b, b.email ?? null, b.appLock ?? null, b.biometric ?? null]);
    return c.json(userOut(row));
  });
  a.post('/me/roles', async (c) => {
    const b = await body(c, z.object({ role: z.enum(['tenant', 'landlord']) }));
    const u = c.get('user');
    const row = await one(db, `UPDATE users SET roles = CASE WHEN $2 = ANY(roles) THEN roles ELSE array_append(roles,$2) END WHERE id=$1 RETURNING *`, [u.id, b.role]);
    return c.json(userOut(row));
  });
  a.post('/me/identity', async (c) => {
    const b = await body(c, z.object({ method: z.enum(['nfc', 'manual']), tcMasked: z.string().max(30).optional(), birthYear: z.number().int().min(1900).max(2010).optional() }));
    if (setting('identity_gate') >= 1) throw forbidden('Kimlik yalnızca kartı okutarak doğrulanır.');
    const res = await nfc.read({ tcMasked: b.tcMasked, birthYear: b.birthYear });
    if (!res.ok) throw bad('Kimlik doğrulanamadı.', 'identity_failed');
    await db.query('UPDATE users SET verified=true, tc_masked=$2, birth_year=COALESCE($3,birth_year) WHERE id=$1', [c.get('user').id, res.tcMasked, b.birthYear ?? null]);
    return c.json({ verified: true });
  });
  a.delete('/me', async (c) => {
    const u = c.get('user');
    // Açık kira dosyası varsa hesap silinmez: talep kaydedilir, dosyalar kapanıp arşiv süresi dolunca anonimleştirilir
    const open = await one(db, `SELECT 1 FROM file_members m JOIN leases l ON l.id=m.lease_id WHERE m.user_id=$1 AND m.left_at IS NULL AND m.role IN ('tenant','landlord') AND l.file_state<>'closed' LIMIT 1`, [u.id]);
    if (open) {
      await db.query('UPDATE users SET deletion_requested_at=COALESCE(deletion_requested_at, now()) WHERE id=$1', [u.id]);
      await audit(db, u.id, 'account_deletion_requested', u.id);
      return c.json({ ok: true, scheduled: true, message: 'Açık kira dosyanız olduğu için hesabınız şimdi silinmez. Dosyalarınız kapanıp yasal saklama süresi dolunca hesabınız silinecek.' }, 202);
    }
    await tx(db, (cx) => anonymizeUser(cx, u.id));
    return c.json({ ok: true });
  });
  a.get('/me/export', async (c) => {
    const u = c.get('user');
    const [cards, leases, notifs] = await Promise.all([
      many(db, 'SELECT last4,exp,brand,is_default FROM cards WHERE user_id=$1 AND deleted_at IS NULL', [u.id]),
      many(db, 'SELECT id,rent,start_date,end_date,status FROM leases WHERE tenant_id=$1 OR landlord_id=$1 OR agent_id=$1', [u.id]),
      many(db, 'SELECT title,body,created_at FROM notifications WHERE user_id=$1 ORDER BY created_at DESC', [u.id]),
    ]);
    const pays = await many(db, `SELECT p.period,p.total,p.status,p.paid_at FROM payments p JOIN leases l ON l.id=p.lease_id WHERE l.tenant_id=$1 OR l.landlord_id=$1`, [u.id]);
    return c.json({ exportedAt: iso(new Date()), user: userOut(u), cards, leases, payments: pays, notifications: notifs });
  });
  const prefOut = (p: any) => ({ rentReminders: p.rent_reminders, payments: p.payments, tickets: p.tickets, messages: p.messages, marketing: p.marketing });
  a.get('/me/notification-prefs', async (c) => {
    await db.query('INSERT INTO notification_prefs(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [c.get('user').id]);
    return c.json(prefOut(await one(db, 'SELECT * FROM notification_prefs WHERE user_id=$1', [c.get('user').id])));
  });
  a.put('/me/notification-prefs', async (c) => {
    const b = await body(c, z.object({ rentReminders: z.boolean(), payments: z.boolean(), tickets: z.boolean(), messages: z.boolean(), marketing: z.boolean() }));
    const row = await one(db, `INSERT INTO notification_prefs(user_id,rent_reminders,payments,tickets,messages,marketing) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id) DO UPDATE SET rent_reminders=$2,payments=$3,tickets=$4,messages=$5,marketing=$6 RETURNING *`,
      [c.get('user').id, b.rentReminders, b.payments, b.tickets, b.messages, b.marketing]);
    return c.json(prefOut(row));
  });

  // ---- kartlar ----
  const cardOut = (x: any) => ({ id: x.id, last4: x.last4, exp: x.exp, brand: x.brand, isDefault: x.is_default });
  a.get('/cards', async (c) => c.json((await many(db, 'SELECT * FROM cards WHERE user_id=$1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at', [c.get('user').id])).map(cardOut)));
  a.post('/cards', async (c) => {
    const b = await body(c, z.object({ number: z.string(), exp: z.string(), holder: z.string().trim().min(2).max(80) }));
    const digits = checkCard(b.number, b.exp);
    const brand = digits.startsWith('4') ? 'Visa' : /^(5[1-5]|2[2-7])/.test(digits) ? 'Mastercard' : digits.startsWith('9792') ? 'Troy' : digits.startsWith('3') ? 'Amex' : 'Kart';
    const u = c.get('user');
    const row = await tx(db, async (cx) => {
      const n = await one<any>(cx, 'SELECT count(*)::int n FROM cards WHERE user_id=$1 AND deleted_at IS NULL', [u.id]);
      if (await one(cx, 'SELECT 1 FROM cards WHERE user_id=$1 AND deleted_at IS NULL AND last4=$2 AND exp=$3 AND brand=$4', [u.id, digits.slice(-4), b.exp, brand])) throw conflict('Bu kart zaten kayıtlı.', 'duplicate_card');
      return one(cx, 'INSERT INTO cards(user_id,last4,exp,brand,holder,is_default) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [u.id, digits.slice(-4), b.exp, brand, b.holder, n.n === 0]);
    });
    return c.json(cardOut(row), 201);
  });
  a.patch('/cards/:id', async (c) => {
    const id = idParam(c);
    const b = await body(c, z.object({ isDefault: z.boolean() }));
    const u = c.get('user');
    const row = await tx(db, async (cx) => {
      const ex = await one<any>(cx, 'SELECT * FROM cards WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [id, u.id]);
      if (!ex) throw notFound('Kart bulunamadı.');
      if (b.isDefault) await cx.query('UPDATE cards SET is_default=false WHERE user_id=$1', [u.id]);
      return one(cx, 'UPDATE cards SET is_default=$2 WHERE id=$1 RETURNING *', [id, b.isDefault]);
    });
    return c.json(cardOut(row));
  });
  a.delete('/cards/:id', async (c) => {
    const id = idParam(c); const u = c.get('user');
    await tx(db, async (cx) => {
      const ex = await one<any>(cx, 'SELECT * FROM cards WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [id, u.id]);
      if (!ex) throw notFound('Kart bulunamadı.');
      await cx.query('UPDATE cards SET deleted_at=now(), is_default=false WHERE id=$1', [id]);
      if (ex.is_default) await cx.query('UPDATE cards SET is_default=true WHERE id=(SELECT id FROM cards WHERE user_id=$1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1)', [u.id]);
    });
    return c.json({ ok: true });
  });

  // ---- bildirimler / destek ----
  const nOut = (n: any) => ({ id: n.id, title: n.title, body: n.body, kind: n.kind, category: n.category, read: n.read, createdAt: iso(n.created_at), ...(n.link ? { link: n.link } : {}) });
  a.get('/notifications', async (c) => c.json((await many(db, 'SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [c.get('user').id])).map(nOut)));
  a.get('/agent/notifications', async (c) => c.json((await many(db, 'SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [c.get('user').id])).map(nOut)));
  a.post('/notifications/read-all', async (c) => {
    const r = await db.query('UPDATE notifications SET read=true WHERE user_id=$1 AND read=false', [c.get('user').id]);
    return c.json({ ok: true, updated: r.rowCount });
  });
  a.post('/notifications/:id/read', async (c) => {
    const row = await one(db, 'UPDATE notifications SET read=true WHERE id=$1 AND user_id=$2 RETURNING *', [idParam(c), c.get('user').id]);
    if (!row) throw notFound('Bildirim bulunamadı.');
    return c.json(nOut(row));
  });
  a.post('/support', async (c) => {
    const b = await body(c, z.object({ subject: z.string().trim().min(2).max(120), message: z.string().trim().min(2).max(4000), category: z.string().max(40).optional() }));
    const no = await one<any>(db, `SELECT 'DST-' || nextval('support_seq') AS n`);
    const row = await one<any>(db, 'INSERT INTO support_requests(ticket_no,user_id,subject,message,category) VALUES ($1,$2,$3,$4,$5) RETURNING *', [no.n, c.get('user').id, b.subject, b.message, b.category ?? null]);
    await notify(db, c.get('user').id, { title: 'Destek talebiniz alındı', body: `${no.n} numaralı talebiniz ekibimize iletildi.`, kind: 'system' });
    return c.json({ id: row.id, ticketNo: row.ticket_no }, 201);
  });
  a.post('/devices', async (c) => {
    const b = await body(c, z.object({ platform: z.enum(['ios', 'android', 'web']), pushToken: z.string().max(300).optional() }));
    await db.query('INSERT INTO devices(user_id,platform,push_token) VALUES ($1,$2,$3)', [c.get('user').id, b.platform, b.pushToken ?? null]);
    return c.json({ ok: true }, 201);
  });

  return a;
}

const FAQ = [
  { q: 'Kira ödememi kartla nasıl yaparım?', a: 'Ana sayfadaki “Kartla öde” düğmesiyle kartınızı seçin, banka doğrulamasını tamamlayın. Dekontunuz hemen oluşur.', category: 'Ödeme' },
  { q: 'Hizmet bedeli ne kadar?', a: 'Hizmet bedeli kira tutarının %3’ü ve üzerine %20 vergidir. Bu bedeli kiracı öder; ev sahibi kira bedelinin tamamını alır.', category: 'Ödeme' },
  { q: 'Ev sahibine ödeme ne zaman ulaşır?', a: 'Kira bedelinin tamamı, ödemenin alınmasından sonra en geç 3 iş günü içinde ev sahibinin doğrulanmış IBAN hesabına aktarılır.', category: 'Ödeme' },
  { q: 'Mükerrer çekim olursa ne olur?', a: 'Aynı dönem için birden fazla çekim yapılırsa fazla tutar kartınıza iade edilir. İade, ödeme geçmişinizde görünür.', category: 'Ödeme' },
  { q: 'Sözleşmem neden doğrulanmadı?', a: 'Sözleşmenin tüm sayfalarının, imza sayfası dahil, okunaklı yüklenmesi gerekir. Ek belge istenirse sözleşme durumu ekranından yükleyebilirsiniz.', category: 'Sözleşme' },
  { q: 'Telefon numaramı nasıl değiştiririm?', a: 'Profil ekranından numara değiştirme adımını başlatın; kimliğinizi NFC ile yeniden doğrulamanız gerekir.', category: 'Hesap' },
  { q: 'Hesabımı silebilir miyim?', a: 'Aktif kira dosyanız yoksa hesabınızı silebilirsiniz. Yasal saklama süresi gereken kayıtlar anonimleştirilerek tutulur.', category: 'Hesap' },
  { q: 'Depozito nerede saklanır?', a: 'Depozito dosyanızda kayıtlıdır; çıkışta tutanak ve taraf onaylarıyla iade süreci yürütülür.', category: 'Depozito' },
];
