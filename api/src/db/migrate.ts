import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { DB } from './pool.ts';
import { ensureDefaults } from '../services/settings.ts';

export async function migrate(db: DB, log: (s: string) => void = () => {}) {
  await db.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const dir = path.join(config.root, 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const done = new Set((await db.query('SELECT name FROM migrations')).rows.map((r) => r.name));
  for (const f of files) {
    if (done.has(f)) continue;
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await c.query('INSERT INTO migrations(name) VALUES ($1)', [f]);
      await c.query('COMMIT');
      log(`migrasyon uygulandı: ${f}`);
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  await ensureDefaults(db);
}

/** Tüm şemayı sıfırlar (db:reset ve testler için). */
export async function wipe(db: DB) {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
}
