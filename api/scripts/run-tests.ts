import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startEmbedded } from '../src/db/embedded.ts';

const dir = path.join(os.tmpdir(), `anahtar-pg-test-${process.pid}`);
const pg = await startEmbedded({ dir, port: Number(process.env.TEST_PG_PORT ?? 54331), db: 'anahtar_test', fresh: true });
let code = 1;
try {
  const files = fs.readdirSync(path.resolve(import.meta.dirname, '../tests')).filter((f) => f.endsWith('.test.ts') && (process.argv.length < 3 || process.argv.slice(2).some((a) => f.includes(a)))).map((f) => `tests/${f}`);
  code = await new Promise<number>((resolve) => {
    const p = spawn(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', ...files], {
      stdio: 'inherit', cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, DATABASE_URL: pg.url, DEMO_TODAY: '2026-12-02' },
    });
    p.on('exit', (c) => resolve(c ?? 1));
  });
} finally {
  await pg.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
