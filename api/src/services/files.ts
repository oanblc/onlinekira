import type { DB, Q } from '../db/pool.ts';
import { many, one, tx } from '../db/pool.ts';
import type { AuthUser } from '../ctx.ts';
import { bad, conflict, forbidden, HttpError, notFound, unauthorized } from '../lib/errors.ts';
import { config } from '../config.ts';
import { diffDays, dueDateFor, periodsBetween, periodLabel, today, demoNow, iso, dateLabel } from '../lib/dates.ts';
import { tl, tlStr } from '../lib/money.ts';
import { notify } from './notify.ts';
import { LEASE_SQL, agentCard, brief, leaseOut, termLabel, increaseLabel } from './model.ts';

export const STEP_DEFS = [
  { key: 'draft', title: 'Taslak' },
  { key: 'invited', title: 'Taraflar davet edildi' },
  { key: 'terms', title: 'Şartlar onayda' },
  { key: 'handover', title: 'Teslim tutanağı' },
  { key: 'contract', title: 'Sözleşme taslağı' },
  { key: 'egov', title: 'e-Devlet barkodu' },
  { key: 'review', title: 'Ekip incelemesi' },
  { key: 'done', title: 'Tamamlandı' },
] as const;
export const STAGE_LABEL: Record<string, string> = { invited: 'Taraflar davet edildi', terms: 'Şartlar onayda', handover: 'Teslim tutanağı', draft: 'Sözleşme taslağı', egov: 'e-Devlet barkodu', done: 'Tamamlandı' };
const STAGE_STEP: Record<string, string> = { invited: 'invited', terms: 'terms', handover: 'handover', draft: 'contract', egov: 'egov', done: 'done' };

export async function syncSteps(c: Q, fileId: string) {
  const f = await one<any>(c, 'SELECT stage FROM agent_files WHERE id=$1', [fileId]);
  let cur = STAGE_STEP[f.stage]!;
  if (f.stage === 'egov') {
    const d = await one(c, `SELECT 1 FROM documents WHERE file_id=$1 AND kind='egov_barcode'`, [fileId]);
    if (d) cur = 'review';
  }
  const ci = STEP_DEFS.findIndex((s) => s.key === cur);
  const existing = await many<any>(c, 'SELECT key,status FROM file_steps WHERE file_id=$1', [fileId]);
  const had = new Map(existing.map((e) => [e.key, e.status]));
  for (const [i, s] of STEP_DEFS.entries()) {
    const st = f.stage === 'done' ? 'done' : i < ci ? 'done' : i === ci ? 'current' : 'todo';
    await c.query(
      `INSERT INTO file_steps(file_id,key,idx,title,status,at) VALUES ($1,$2,$3,$4,$5,CASE WHEN $5='done' THEN now() END)
       ON CONFLICT (file_id,key) DO UPDATE SET status=$5, at = CASE WHEN $5='done' THEN COALESCE(file_steps.at, now()) ELSE NULL END`,
      [fileId, s.key, i, s.title, st]);
    void had;
  }
}

export async function setStage(c: Q, fileId: string, stage: string) {
  await c.query('UPDATE agent_files SET stage=$2 WHERE id=$1', [fileId, stage]);
  await syncSteps(c, fileId);
}

export async function pendingApprovalFor(q: Q, u: AuthUser, leaseId: string, step: string) {
  return one<any>(q, `SELECT a.* FROM approvals a JOIN agent_files f ON f.id=a.file_id WHERE f.lease_id=$1 AND a.step=$2 AND a.status='pending' AND (a.user_id=$3 OR a.phone=$4)`, [leaseId, step, u.id, u.phone]);
}

const STEP_STAGE: Record<string, string> = { terms: 'terms', handover: 'handover', draft: 'draft' };

async function loadApproval(q: Q, id: string) {
  return one<any>(q, `SELECT a.*, f.file_no, f.agent_id, f.lease_id, f.stage, f.landlord_name, f.tenant_name FROM approvals a JOIN agent_files f ON f.id=a.file_id WHERE a.id=$1`, [id]);
}
export const isMine = (a: any, u: AuthUser) => a.user_id === u.id || a.phone === u.phone;

async function afterChange(c: Q, a: any) {
  const all = await many<any>(c, 'SELECT * FROM approvals WHERE file_id=$1 AND step=$2', [a.file_id, a.step]);
  const approved = all.length >= 2 && all.every((x) => x.status === 'approved');
  const f = await one<any>(c, `SELECT f.*, l.landlord_id, l.tenant_id, pr.title FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties pr ON pr.id=l.property_id WHERE f.id=$1`, [a.file_id]);
  if (!approved) return;
  if (a.step === 'terms') {
    await setStage(c, f.id, 'handover');
    await notify(c, f.agent_id, { title: 'Şartlar onaylandı', body: `${f.title}: her iki taraf kira şartlarını onayladı. Teslim tutanağına geçebilirsiniz.`, kind: 'file', link: 'A08' });
  } else if (a.step === 'handover') {
    await c.query(`UPDATE handovers SET status='approved', signed_by_tenant=true, signed_by_landlord=true WHERE lease_id=$1 AND kind='entry'`, [f.lease_id]);
    await setStage(c, f.id, 'draft');
    await notify(c, f.agent_id, { title: 'Teslim tutanağı onaylandı', body: `${f.title}: iki taraf tutanağı onayladı. Sözleşme taslağını hazırlayabilirsiniz.`, kind: 'file', link: 'A08' });
  } else if (a.step === 'draft') {
    await setStage(c, f.id, 'egov');
    await notify(c, f.agent_id, { title: 'Sözleşme taslağı onaylandı', body: `${f.title}: taslak her iki taraftan onay aldı. Sıra e-Devlet barkodunda.`, kind: 'file', link: 'A08' });
    for (const uid of [f.landlord_id, f.tenant_id]) await notify(c, uid, { title: 'e-Devlet barkodu bekleniyor', body: 'Barkodlu sözleşmeyi e-Devlet’ten alıp dosyaya yükleyin.', kind: 'file', link: 'M78' });
  }
}

export async function approveApproval(db: DB, u: AuthUser, id: string, code?: string) {
  const a0 = await loadApproval(db, id);
  if (!a0) throw notFound('Onay kaydı bulunamadı.');
  if (!isMine(a0, u)) throw forbidden('Bu onay size ait değil.');
  if (code !== undefined && code !== config.otpCode) throw unauthorized('Onay kodu hatalı.', 'code_invalid');
  if (code === undefined && config.approvalCodeRequired) throw bad('Onay kodu gerekli.', 'code_required');
  return tx(db, async (c) => {
    const a = await one<any>(c, 'SELECT * FROM approvals WHERE id=$1 FOR UPDATE', [id]);
    if (a.status !== 'pending') throw conflict('Bu onay zaten yanıtlandı.', 'already_decided');
    if (STEP_STAGE[a.step] !== a0.stage && !(a.step === 'terms' && a0.stage === 'invited')) throw conflict('Bu adım şu an onaya açık değil.', 'wrong_stage');
    await c.query(`UPDATE approvals SET status='approved', decided_at=now(), user_id=$2 WHERE id=$1`, [id, u.id]);
    if (a.step === 'handover') await c.query(`UPDATE handovers SET ${a.party === 'tenant' ? 'signed_by_tenant' : 'signed_by_landlord'}=true WHERE lease_id=$1 AND kind='entry'`, [a0.lease_id]);
    await afterChange(c, a);
    await notify(c, a0.agent_id, { title: `${a.party === 'tenant' ? 'Kiracı' : 'Ev sahibi'} onayladı`, body: `${a0.file_no}: ${a.party === 'tenant' ? a0.tenant_name : a0.landlord_name} ${a.step === 'terms' ? 'şartları' : a.step === 'handover' ? 'teslim tutanağını' : 'sözleşme taslağını'} onayladı.`, kind: 'approval', link: 'A08' });
    return { status: 'approved' as const };
  });
}

export async function rejectApproval(db: DB, u: AuthUser, id: string, reason: string) {
  const a0 = await loadApproval(db, id);
  if (!a0) throw notFound('Onay kaydı bulunamadı.');
  if (!isMine(a0, u)) throw forbidden('Bu onay size ait değil.');
  return tx(db, async (c) => {
    const a = await one<any>(c, 'SELECT * FROM approvals WHERE id=$1 FOR UPDATE', [id]);
    if (a.status !== 'pending') throw conflict('Bu onay zaten yanıtlandı.', 'already_decided');
    await c.query(`UPDATE approvals SET status='rejected', reason=$2, decided_at=now(), user_id=$3 WHERE id=$1`, [id, reason, u.id]);
    await c.query('UPDATE agent_files SET needs_changes=true WHERE id=$1', [a.file_id]);
    if (a.step === 'handover') await c.query(`UPDATE handovers SET status='needs_changes' WHERE lease_id=$1 AND kind='entry'`, [a0.lease_id]);
    await notify(c, a0.agent_id, { title: `${a.party === 'tenant' ? 'Kiracı' : 'Ev sahibi'} düzeltme istedi`, body: `${a0.file_no}: ${reason.slice(0, 140)}`, kind: 'approval', link: 'A08' });
    return { status: 'rejected' as const };
  });
}

/** İki taraf için onay kaydı oluşturur (eski bekleyen/reddedilenleri siler). */
export async function createApprovals(c: Q, fileId: string, step: 'terms' | 'handover' | 'draft') {
  const f = await one<any>(c, 'SELECT * FROM agent_files WHERE id=$1', [fileId]);
  await c.query(`DELETE FROM approvals WHERE file_id=$1 AND step=$2 AND status<>'approved'`, [fileId, step]);
  for (const party of ['tenant', 'landlord'] as const) {
    const phone = party === 'tenant' ? f.tenant_phone : f.landlord_phone;
    const has = await one(c, `SELECT 1 FROM approvals WHERE file_id=$1 AND step=$2 AND party=$3`, [fileId, step, party]);
    if (has) continue;
    const usr = await one<any>(c, 'SELECT id FROM users WHERE phone=$1 AND deleted_at IS NULL', [phone]);
    await c.query('INSERT INTO approvals(file_id,step,party,phone,user_id) VALUES ($1,$2,$3,$4,$5)', [fileId, step, party, phone, usr?.id ?? null]);
  }
  await c.query('UPDATE agent_files SET needs_changes=false WHERE id=$1', [fileId]);
}

export async function activateLease(c: Q, leaseId: string) {
  await c.query(`UPDATE leases SET status='active', contract_status='verified', contract_verified_at=COALESCE(contract_verified_at, now()), contract_version=GREATEST(contract_version,1), docs_requested=false WHERE id=$1`, [leaseId]);
  const l = await one<any>(c, 'SELECT * FROM leases WHERE id=$1', [leaseId]);
  const n = await one<any>(c, `SELECT count(*)::int n FROM payments WHERE lease_id=$1 AND kind='rent'`, [leaseId]);
  if (n.n === 0) {
    for (const p of periodsBetween(l.start_date, l.end_date)) {
      const due = dueDateFor(p, l.pay_day);
      if (due < l.start_date) continue;
      if (l.onboarded_from && p < l.onboarded_from) {
        // Sisteme sonradan alınan dosya: önceki aylar sistem dışı ödenmiş sayılır; kiracıdan geçmiş borç istenmez, ev sahibine aktarım ve danışman payı oluşmaz
        await c.query(`INSERT INTO payments(lease_id,period,rent,fee,tax,total,due_date,status,paid_at,receipt_no,refund_note) VALUES ($1,$2,$3,$4,$5,$6,$7,'paid',$8,'SİSTEM-DIŞI',$9)`, [l.id, p, l.rent, l.fee, l.tax, l.total, due, `${due}T12:00:00+03:00`, 'Sistemden önce ödendi']);
        continue;
      }
      await c.query(`INSERT INTO payments(lease_id,period,rent,fee,tax,total,due_date,status) VALUES ($1,$2,$3,$4,$5,$6,$7,'upcoming')`, [l.id, p, l.rent, l.fee, l.tax, l.total, due]);
    }
  }
}

export const DEFAULT_ROOMS = [
  { key: 'salon', name: 'Salon' }, { key: 'mutfak', name: 'Mutfak' }, { key: 'yatak-odasi', name: 'Yatak odası' }, { key: 'banyo', name: 'Banyo' }, { key: 'sayaclar', name: 'Sayaçlar' },
];
export async function ensureHandover(c: Q, leaseId: string, date: string) {
  let h = await one<any>(c, `SELECT * FROM handovers WHERE lease_id=$1 AND kind='entry'`, [leaseId]);
  if (!h) {
    h = await one(c, `INSERT INTO handovers(lease_id,kind,date) VALUES ($1,'entry',$2) RETURNING *`, [leaseId, date]);
    for (const [i, r] of DEFAULT_ROOMS.entries()) await c.query('INSERT INTO handover_rooms(handover_id,key,name,sort) VALUES ($1,$2,$3,$4)', [h.id, r.key, r.name, i]);
  }
  return h;
}

export async function newInviteCode(c: Q): Promise<string> {
  for (;;) {
    const code = 'DAVET-' + Math.random().toString(36).slice(2, 8).toUpperCase();
    if (!(await one(c, 'SELECT 1 FROM invites WHERE code=$1', [code]))) return code;
  }
}

/** Dosya özeti satırı (A03/A04). */
export async function fileSummary(q: Q, f: any) {
  const steps = await many<any>(q, 'SELECT * FROM file_steps WHERE file_id=$1 ORDER BY idx', [f.id]);
  const curIdx = steps.findIndex((s) => s.status === 'current');
  const n = f.stage === 'done' ? 8 : curIdx + 1;
  const pend = await many<any>(q, `SELECT party, step, created_at FROM approvals WHERE file_id=$1 AND status='pending'`, [f.id]);
  const st = await one<any>(q, 'SELECT file_state FROM leases WHERE id=$1', [f.lease_id]);
  const idn = await many<any>(q, `SELECT role, name, identity_status FROM file_members WHERE lease_id=$1 AND left_at IS NULL AND role IN ('tenant','landlord') AND identity_status<>'verified' ORDER BY role DESC`, [f.lease_id]);
  const who = (r: string) => (r === 'tenant' ? `Kiracı ${f.tenant_name}` : `Ev sahibi ${f.landlord_name}`);
  // "Kimde bekliyor": kimlik doğrulama ve onaylar tek listede
  const waitingOn = [
    ...idn.map((m) => ({ party: m.role, what: 'identity', text: m.identity_status === 'pending' ? `${who(m.role)} kimliğini okutmadı` : m.identity_status === 'mismatch' ? `${who(m.role)} kimliği dosyadaki bilgiyle uyuşmuyor` : `${who(m.role)} "bu ben değilim" dedi, numarayı düzeltin` })),
    ...pend.map((p) => ({ party: p.party, what: p.step, expired: diffDays(today(), new Date(p.created_at).toISOString().slice(0, 10)) >= 7, text: (p.step === 'terms' ? `${who(p.party)} şartları onaylamadı` : p.step === 'handover' ? `${who(p.party)} teslim tutanağını okuyor` : `${who(p.party)} sözleşme taslağını okuyor`) + (diffDays(today(), new Date(p.created_at).toISOString().slice(0, 10)) >= 7 ? ' (7 gündür bekliyor)' : '') })),
  ];
  return {
    fileState: st?.file_state ?? 'preparing', waitingOn,
    id: f.id, fileNo: f.file_no, stage: f.stage, stageLabel: STAGE_LABEL[f.stage], n, total: 8, needsChanges: f.needs_changes,
    address: f.p_title, district: f.p_district, tenantName: f.tenant_name, landlordName: f.landlord_name, parties: `${f.tenant_name} · ${f.landlord_name}`,
    awaitingApproval: pend.length > 0, pendingParties: [...new Set(pend.map((p) => p.party))], createdAt: iso(f.created_at),
  };
}
export const FILE_SQL = `SELECT f.*, p.title AS p_title, p.district AS p_district FROM agent_files f JOIN leases l ON l.id=f.lease_id JOIN properties p ON p.id=l.property_id`;

export async function fileDetail(q: Q, f: any) {
  const l = await one<any>(q, `${LEASE_SQL} WHERE l.id=$1`, [f.lease_id]);
  const steps = await many<any>(q, 'SELECT * FROM file_steps WHERE file_id=$1 ORDER BY idx', [f.id]);
  const aps = await many<any>(q, `SELECT a.*, u.name FROM approvals a LEFT JOIN users u ON u.id=a.user_id WHERE a.file_id=$1 ORDER BY a.created_at, a.party DESC`, [f.id]);
  const sum = await fileSummary(q, f);
  return {
    ...sum, lease: await leaseOut(q, l),
    steps: steps.map((s) => ({ key: s.key, title: s.title, status: s.status, ...(s.at ? { at: iso(s.at) } : {}) })),
    approvals: aps.map((a) => ({ id: a.id, party: a.party, partyLabel: a.party === 'tenant' ? 'Kiracı' : 'Ev sahibi', name: a.party === 'tenant' ? f.tenant_name : f.landlord_name, step: a.step, status: a.status, ...(a.decided_at ? { at: iso(a.decided_at) } : {}), ...(a.reason ? { reason: a.reason } : {}) })),
    needsChanges: f.needs_changes,
  };
}

export function defaultClauses(l: any) {
  return [
    { no: 1, title: 'Taraflar', text: `Kiraya veren ${l.l_name} ile kiracı ${l.t_name} arasında akdedilmiştir.` },
    { no: 2, title: 'Kiralanan taşınmaz', text: `${l.p_title}, ${l.p_district} adresindeki ${String(l.p_type ?? 'konut').toLocaleLowerCase('tr')}.` },
    { no: 3, title: 'Kira süresi', text: `${termLabel(l)} tarihleri arasında geçerlidir.` },
    { no: 4, title: 'Kira bedeli ve ödeme günü', text: `Aylık kira bedeli ${tlStr(l.rent)}; her ayın ${l.pay_day}. günü ödenir.` },
    { no: 5, title: 'Depozito', text: `${tlStr(l.deposit_amount)} depozito, kiralananın teslimi sırasında ödenir ve çıkışta tutanak esaslarıyla iade edilir.` },
    { no: 6, title: 'Kira artış koşulu', text: `${increaseLabel(l)}. Artış, yürürlükteki mevzuatın izin verdiği üst sınırı aşamaz.` },
    { no: 7, title: 'Tahliye ve teslim', text: 'Taşınmaz, giriş tutanağındaki durumuyla ve demirbaşlarıyla teslim edilir.' },
    { no: 8, title: 'Diğer hükümler', text: 'Bu sözleşmede hüküm bulunmayan hallerde 6098 sayılı Türk Borçlar Kanunu hükümleri uygulanır.' },
  ];
}
