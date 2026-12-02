import { boot } from '../src/boot.ts';
import { seed } from '../src/seed.ts';
const b = await boot((s) => console.log(`[seed] ${s}`));
await seed(b.db);
console.log('[seed] demo veri yüklendi');
await b.stop();
