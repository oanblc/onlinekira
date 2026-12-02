import pg from 'pg';
import { config } from '../config.ts';
// bigint -> number (kuruş değerleri güvenle sığar)
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));
pg.types.setTypeParser(1082, (v) => v); // date -> 'YYYY-MM-DD'

export type DB = pg.Pool;
export type Q = pg.Pool | pg.PoolClient;

export function makePool(url: string): DB {
  // demo saati: DEMO_TODAY günü + gerçek saat (bkz. demo_now()); oturum ayarı olarak bağlantıyla gönderilir
  return new pg.Pool({ connectionString: url, max: 10, options: `-c app.demo_today=${config.demoToday}` });
}

export async function tx<T>(db: DB, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch {}
    throw e;
  } finally { c.release(); }
}

export async function one<T = any>(q: Q, sql: string, params: any[] = []): Promise<T | null> {
  const r = await q.query(sql, params);
  return (r.rows[0] as T) ?? null;
}
export async function many<T = any>(q: Q, sql: string, params: any[] = []): Promise<T[]> {
  return (await q.query(sql, params)).rows as T[];
}
