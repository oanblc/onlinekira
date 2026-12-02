import { boot } from '../src/boot.ts';
import { wipe, migrate } from '../src/db/migrate.ts';
import { seed } from '../src/seed.ts';
// Sıfırlamada eski veriye migrasyon uygulanmaz: önce silinir, sonra şema baştan kurulur
const b = await boot((s) => console.log(`[reset] ${s}`), { migrate: false });
await wipe(b.db);
await migrate(b.db, (s) => console.log(`[reset] ${s}`));
await seed(b.db);
console.log('[reset] veritabanı sıfırlandı ve demo veri yüklendi');
await b.stop();
