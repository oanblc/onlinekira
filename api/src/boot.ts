import { config } from './config.ts';
import { canConnect, startEmbedded, urlFor } from './db/embedded.ts';
import { makePool, type DB } from './db/pool.ts';
import { migrate } from './db/migrate.ts';

export interface Booted { db: DB; url: string; owned: boolean; stop: () => Promise<void>; }

/** Veritabanına bağlanır: çalışan bir sunucu varsa onu kullanır, yoksa gömülü PostgreSQL'i başlatır. */
export async function boot(log: (s: string) => void = () => {}, opts: { migrate?: boolean } = {}): Promise<Booted> {
  let url = config.databaseUrl ?? urlFor(config.pgPort, config.dbName);
  let embedded: Awaited<ReturnType<typeof startEmbedded>> | null = null;
  if (config.databaseUrl || (await canConnect(url))) log(`mevcut PostgreSQL kullanılıyor (${url.replace(/:[^:@]*@/, ':***@')})`);
  else {
    log(`gömülü PostgreSQL başlatılıyor (port ${config.pgPort}, dizin ${config.pgDir})`);
    embedded = await startEmbedded();
    url = embedded.url;
  }
  const db = makePool(url);
  if (opts.migrate !== false) await migrate(db, log);
  return { db, url, owned: !!embedded, stop: async () => { await db.end(); if (embedded) await embedded.stop(); } };
}
