import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
export const config = {
  root,
  port: Number(process.env.PORT ?? 4000),
  pgPort: Number(process.env.PG_PORT ?? 54330),
  pgDir: process.env.PG_DIR ?? path.join(root, 'data', 'pg'),
  uploadsDir: process.env.UPLOADS_DIR ?? path.join(root, 'data', 'uploads'),
  dbName: process.env.DB_NAME ?? 'anahtar',
  databaseUrl: process.env.DATABASE_URL as string | undefined,
  demoToday: process.env.DEMO_TODAY ?? '2026-12-02',
  demo: (process.env.DEMO ?? '1') === '1',
  secret: process.env.TOKEN_SECRET ?? 'anahtar-demo-secret-change-me',
  adminKey: process.env.ADMIN_KEY ?? 'demo-admin',
  legalCapPercent: Number(process.env.LEGAL_CAP_PERCENT ?? 28),
  feeRate: 0.03,
  taxRate: 0.2,
  cscaDir: process.env.CSCA_DIR ?? path.join(root, 'data', 'csca'),
  otpCode: '123456',
  approvalCodeRequired: process.env.APPROVAL_CODE_REQUIRED === '1',
};
