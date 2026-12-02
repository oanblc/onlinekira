import type { DB } from '../db/pool.ts';
import { today } from '../lib/dates.ts';
import { approvalReminders, endingNotices } from './fileflow.ts';
import { paymentReminders } from './finance.ts';
import { anonymizeRequested } from './privacy.ts';

/** Günlük işler: hatırlatmalar ve süre kontrolleri. Yönetim ucundan veya zamanlayıcıdan çağrılır; her iş yinelenen çağrıda çift bildirim üretmez. */
export async function runDaily(db: DB, onDate: string = today()) {
  const approvals = await approvalReminders(db, onDate);
  const payments = await paymentReminders(db, onDate);
  const ending = await endingNotices(db, onDate);
  const privacy = await anonymizeRequested(db, onDate);
  return { date: onDate, approvals, payments, ...ending, ...privacy };
}
