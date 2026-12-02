import EmbeddedPostgres from 'embedded-postgres';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { config } from '../config.ts';

export const PG_USER = 'anahtar';
export const PG_PASS = 'anahtar';

export function urlFor(port: number, db: string) {
  return `postgres://${PG_USER}:${PG_PASS}@127.0.0.1:${port}/${db}`;
}

/** Verilen porta bağlanılabiliyor mu (sunucu zaten çalışıyor mu)? */
export async function canConnect(url: string): Promise<boolean> {
  const c = new Client({ connectionString: url, connectionTimeoutMillis: 800 });
  try { await c.connect(); await c.end(); return true; } catch { try { await c.end(); } catch {} return false; }
}

export interface Embedded { url: string; stop: () => Promise<void>; }

/** Gerçek PostgreSQL ikilisini başlatır (gerekirse dizini hazırlar, veritabanını oluşturur). */
export async function startEmbedded(opts: { dir?: string; port?: number; db?: string; fresh?: boolean } = {}): Promise<Embedded> {
  const dir = opts.dir ?? config.pgDir;
  const port = opts.port ?? config.pgPort;
  const db = opts.db ?? config.dbName;
  if (opts.fresh) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: PG_USER, password: PG_PASS, port, persistent: true, onLog: () => {}, onError: () => {} });
  if (!fs.existsSync(path.join(dir, 'PG_VERSION'))) await pg.initialise();
  await pg.start();
  const admin = pg.getPgClient('postgres');
  await admin.connect();
  const ex = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [db]);
  await admin.end();
  if (!ex.rowCount) await pg.createDatabase(db);
  let stopped = false;
  return { url: urlFor(port, db), stop: async () => { if (stopped) return; stopped = true; await pg.stop(); } };
}
