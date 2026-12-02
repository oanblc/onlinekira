import type { Q } from '../db/pool.ts';
import { one } from '../db/pool.ts';
import { bad, conflict, forbidden, HttpError, notFound } from '../lib/errors.ts';
import { config } from '../config.ts';
import { sms } from '../adapters/index.ts';
import { PHONE_RE, normalizePhone } from '../lib/phone.ts';
import { logEvent } from './filemodel.ts';
import { clearMismatchIfResolved, evaluateMembers } from './identity.ts';
import { newInviteCode } from './files.ts';
import { notify } from './notify.ts';
import { today } from '../lib/dates.ts';

const ROLE_TR: Record<string, string> = { tenant: 'Kiracı', landlord: 'Ev sahibi' };

/** Danışman, dosyadaki bir tarafın telefonunu veya adını düzeltir (K6, K7). Eski numaranın dosya erişimi anında kesilir, yeni kişi kimliğini doğrulayana kadar bekler. */
export async function changeParty(cx: Q, agentId: string, fileId: string, party: 'tenant' | 'landlord', nameIn: string, phoneIn: string, code?: string) {
  const f = await one<any>(cx, `SELECT f.*, l.file_state, l.property_id, l.tenant_id, l.landlord_id, p.title FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE f.id=$1 FOR UPDATE OF f`, [fileId]);
  if (!f) throw notFound('Dosya bulunamadı.');
  if (f.agent_id !== agentId) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
  if (f.file_state === 'closed') throw conflict('Kapanmış dosyada taraf değiştirilemez.', 'file_closed');
  const phone = normalizePhone(phoneIn);
  if (!PHONE_RE.test(phone)) throw bad('Geçerli bir cep telefonu girin.', 'invalid_phone');
  const other = party === 'tenant' ? f.landlord_phone : f.tenant_phone;
  const me = await one<any>(cx, 'SELECT phone FROM users WHERE id=$1', [agentId]);
  if (phone === other) throw bad('Ev sahibi ve kiracı aynı kişi olamaz.', 'invalid_party');
  if (phone === me?.phone) throw bad('Danışman dosyada taraf olamaz.', 'invalid_party');
  const curPhone = party === 'tenant' ? f.tenant_phone : f.landlord_phone;
  const curId = party === 'tenant' ? f.tenant_id : f.landlord_id;
  const name = nameIn.trim();
  if (party === 'landlord' && phone !== curPhone) {
    const open = await one(cx, `SELECT 1 FROM payouts WHERE lease_id=$1 AND status<>'paid'`, [f.lease_id]);
    if (open) throw conflict('Bekleyen aktarım varken ev sahibi değiştirilemez. Aktarımlar tamamlandıktan sonra deneyin.', 'payouts_pending');
  }
  // Kimliği doğrulanmış ev sahibinin numarası değişirken mevcut ev sahibinin telefonuna giden SMS kodu şart (dolandırıcılık koruması)
  if (party === 'landlord' && phone !== curPhone) {
    const old = await one<any>(cx, `SELECT identity_status FROM file_members WHERE lease_id=$1 AND role='landlord' AND left_at IS NULL`, [f.lease_id]);
    if (old?.identity_status === 'verified') {
      if (!code) { await sms.send(curPhone, `Anahtar: ev sahibi numaranızın değiştirilmesi için onay kodunuz ${config.otpCode}`); throw new HttpError(401, 'code_required', 'Mevcut ev sahibinin telefonuna bir onay kodu gönderildi. Kodu girerek tekrar deneyin.'); }
      if (code !== config.otpCode) throw new HttpError(401, 'code_invalid', 'Onay kodu hatalı.');
    }
  }
  let uid = curId as string;
  if (phone !== curPhone) {
    let u = await one<any>(cx, 'SELECT * FROM users WHERE phone=$1 AND deleted_at IS NULL', [phone]);
    if (!u) {
      u = await one(cx, 'INSERT INTO users(phone,name,roles) VALUES ($1,$2,$3) RETURNING *', [phone, name, [party]]);
      await cx.query('INSERT INTO notification_prefs(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
    } else await cx.query('UPDATE users SET roles = CASE WHEN $2 = ANY(roles) THEN roles ELSE array_append(roles,$2) END WHERE id=$1', [u.id, party]);
    uid = u.id;
    const col = party === 'tenant' ? 'tenant_id' : 'landlord_id';
    await cx.query(`UPDATE leases SET ${col}=$2 WHERE id=$1`, [f.lease_id, uid]); // üyelik tetikleyicisi eski kişiyi dosyadan çıkarır
    if (party === 'landlord') await cx.query('UPDATE properties SET owner_id=$2 WHERE id=$1', [f.property_id, uid]);
    await cx.query('UPDATE approvals SET phone=$3, user_id=$4 WHERE file_id=$1 AND party=$2 AND status=\'pending\'', [f.id, party, phone, uid]);
    await cx.query(`UPDATE invites SET status='cancelled' WHERE file_id=$1 AND role=$2 AND status='pending'`, [f.id, party]);
    const code = await newInviteCode(cx);
    await cx.query(`INSERT INTO invites(code,property_id,lease_id,file_id,inviter_id,role,name,phone,sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [code, f.property_id, f.lease_id, f.id, agentId, party, name, phone, today()]);
    await notify(cx, uid, { title: 'Kira dosyası daveti', body: `${f.title} için bir kira dosyasına eklendiniz. Kimliğinizi doğrulayıp şartları inceleyin.`, kind: 'approval', link: party === 'tenant' ? 'M72' : 'M73' });
    await notify(cx, curId, { title: 'Dosyadan çıkarıldınız', body: `${f.title} dosyasında yer alan numara değiştirildi.`, kind: 'file' });
  }
  await cx.query(party === 'tenant' ? 'UPDATE agent_files SET tenant_name=$2, tenant_phone=$3 WHERE id=$1' : 'UPDATE agent_files SET landlord_name=$2, landlord_phone=$3 WHERE id=$1', [f.id, name, phone]);
  await cx.query(`UPDATE file_members SET name=$3 WHERE lease_id=$1 AND role=$2 AND left_at IS NULL`, [f.lease_id, party, name]);
  await logEvent(cx, f.lease_id, agentId, 'party_changed', { role: party, phoneChanged: phone !== curPhone });
  await evaluateMembers(cx, uid); // kişi kimliğini daha önce doğrulamışsa ad eşleşirse doğrudan doğrulanır
  await clearMismatchIfResolved(cx, f.lease_id);
  return { role: party, phoneChanged: phone !== curPhone, label: ROLE_TR[party] };
}

/** Dosyayı başka bir onaylı danışmana devreder (D3). Eski danışmanın erişimi kesilir. */
export async function transferFile(cx: Q, fileId: string, toPhoneIn: string, actorId: string | null, requireOwner: boolean) {
  const f = await one<any>(cx, `SELECT f.*, l.file_state, p.title FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id WHERE f.id=$1 FOR UPDATE OF f`, [fileId]);
  if (!f) throw notFound('Dosya bulunamadı.');
  if (requireOwner && f.agent_id !== actorId) throw forbidden('Bu dosyaya erişim yetkiniz yok.');
  if (f.file_state === 'closed') throw conflict('Kapanmış dosya devredilemez.', 'file_closed');
  const phone = normalizePhone(toPhoneIn);
  const to = await one<any>(cx, `SELECT u.id, u.name, a.status FROM users u LEFT JOIN agents a ON a.user_id=u.id WHERE u.phone=$1 AND u.deleted_at IS NULL`, [phone]);
  if (!to || to.status !== 'approved') throw bad('Bu numara onaylı bir danışmana ait değil.', 'not_agent');
  if (to.id === f.agent_id) throw bad('Dosya zaten bu danışmanda.', 'same_agent');
  const inFile = await one(cx, `SELECT 1 FROM file_members WHERE lease_id=$1 AND user_id=$2 AND left_at IS NULL`, [f.lease_id, to.id]);
  if (inFile) throw bad('Danışman dosyada taraf olamaz.', 'invalid_party');
  const old = f.agent_id as string;
  await cx.query('UPDATE leases SET agent_id=$2 WHERE id=$1', [f.lease_id, to.id]); // üyelik tetikleyicisi erişimi devreder
  await cx.query('UPDATE agent_files SET agent_id=$2 WHERE id=$1', [f.id, to.id]);
  await cx.query(`UPDATE invites SET inviter_id=$2 WHERE file_id=$1 AND status='pending'`, [f.id, to.id]);
  await logEvent(cx, f.lease_id, actorId, 'agent_changed', { to: to.name });
  await notify(cx, to.id, { title: 'Yeni dosya devredildi', body: `${f.file_no} · ${f.title} dosyası size devredildi.`, kind: 'file', link: 'A08' });
  await notify(cx, old, { title: 'Dosya devredildi', body: `${f.file_no} · ${f.title} dosyası ${to.name} adlı danışmana devredildi.`, kind: 'file' });
  const parties = await cx.query(`SELECT user_id FROM file_members WHERE lease_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord')`, [f.lease_id]);
  for (const r of parties.rows) await notify(cx, r.user_id, { title: 'Danışmanınız değişti', body: `${f.title} dosyanızın yeni danışmanı ${to.name}.`, kind: 'file' });
  return { fileId: f.id, agent: to.name };
}
