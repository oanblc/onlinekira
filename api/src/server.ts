import { serve } from '@hono/node-server';
import { boot } from './boot.ts';
import { config } from './config.ts';
import { createApp } from './app.ts';
import { seed } from './seed.ts';
import { one } from './db/pool.ts';
import { runDaily } from './services/jobs.ts';

const log = (s: string) => console.log(`[anahtar] ${s}`);

async function main() {
  const b = await boot(log);
  const n = await one<any>(b.db, 'SELECT count(*)::int n FROM users');
  if (!n || n.n === 0) { log('veritabanı boş, demo veri yükleniyor...'); await seed(b.db); log('demo veri yüklendi'); }
  const app = createApp(b.db);
  // günlük işler (hatırlatmalar, süre kontrolleri): açılışta ve 6 saatte bir; yinelenen çağrı çift bildirim üretmez
  const tick = () => runDaily(b.db).catch((e) => console.error('[anahtar] günlük iş hatası:', e));
  if (!config.demo) { setTimeout(tick, 5000); setInterval(tick, 6 * 3600_000).unref(); } // demoda tarih sabit; işler yönetim ucundan tetiklenir
  const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' });
  log(`HAZIR  http://0.0.0.0:${config.port}  (demo tarihi ${config.demoToday}, DEMO=${config.demo ? 1 : 0})`);
  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return; closing = true;
    log(`${sig} alındı, kapatılıyor...`);
    server.close();
    try { await b.stop(); } catch (e) { console.error(e); }
    log('kapandı');
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
main().catch((e) => { console.error('[anahtar] başlatma hatası:', e); process.exit(1); });
