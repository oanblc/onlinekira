import { push } from '../adapters/index.ts';
import type { Q } from '../db/pool.ts';
import { many } from '../db/pool.ts';

export type NKind = 'payment' | 'security' | 'file' | 'ticket' | 'message' | 'approval' | 'system' | 'increase';
const CATEGORY: Record<NKind, string> = { payment: 'Ödemeler', security: 'Güvenlik', file: 'Dosya', ticket: 'Dosya', message: 'Mesajlar', approval: 'Dosya', system: 'Dosya', increase: 'Dosya' };

export async function notify(q: Q, userId: string | null | undefined, n: { title: string; body: string; kind: NKind; link?: string; at?: string }) {
  if (!userId) return;
  await q.query(
    `INSERT INTO notifications(user_id,title,body,kind,category,link,created_at) VALUES ($1,$2,$3,$4,$5,$6, COALESCE($7::timestamptz, demo_now()))`,
    [userId, n.title, n.body, n.kind, CATEGORY[n.kind], n.link ?? null, n.at ?? null],
  );
  await push.send(userId, n.title, n.body);
}
export async function notifyPhone(q: Q, phone: string, n: Parameters<typeof notify>[2]) {
  const rows = await many<{ id: string }>(q, 'SELECT id FROM users WHERE phone=$1 AND deleted_at IS NULL', [phone]);
  for (const r of rows) await notify(q, r.id, n);
}
export async function audit(q: Q, userId: string | null, action: string, target?: string, meta?: unknown) {
  await q.query('INSERT INTO audit_log(user_id,action,target,meta) VALUES ($1,$2,$3,$4)', [userId, action, target ?? null, meta ? JSON.stringify(meta) : null]);
}
