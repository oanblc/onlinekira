import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { ZodError } from 'zod';
import type { Env } from './ctx.ts';
import type { DB } from './db/pool.ts';
import { HttpError } from './lib/errors.ts';
import { zodMsg } from './lib/validate.ts';
import { today } from './lib/dates.ts';
import { setting } from './services/settings.ts';
import { authMw } from './middleware.ts';
import { verifyToken } from './lib/token.ts';
import { one } from './db/pool.ts';
import { authPublic, authRoutes } from './routes/auth.ts';
import { tenantRoutes, paymentPublic } from './routes/tenant.ts';
import { landlordRoutes, invitePublic, inviteAuthed } from './routes/landlord.ts';
import { agentRoutes } from './routes/agent.ts';
import { approvalRoutes } from './routes/approvals.ts';
import { adminRoutes } from './routes/admin.ts';
import { fileModelRoutes } from './routes/filemodel.ts';
import { identityRoutes } from './routes/identity.ts';
import { fileFlowRoutes } from './routes/fileflow.ts';
import { financeRoutes } from './routes/finance.ts';

export function createApp(db: DB) {
  const app = new Hono<Env>();
  app.use('*', cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type', 'x-admin-key'], allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] }));

  app.get('/health', async (c) => {
    let ok = true;
    try { await db.query('SELECT 1'); } catch { ok = false; }
    return c.json({ ok, db: ok, today: today() }, ok ? 200 : 503);
  });

  const optUser = async (c: any) => {
    const t = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1];
    if (!t) return null;
    const p = verifyToken(t); if (!p) return null;
    const s = await one(db, 'SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>now()', [p.sid, p.uid]);
    if (!s) return null;
    return one(db, 'SELECT * FROM users WHERE id=$1 AND deleted_at IS NULL', [p.uid]);
  };

  // oturumsuz
  app.get('/app-config', (c) => c.json({ agentMode: setting('identity_gate') >= 1 }));
  app.route('/', authPublic(db));
  app.route('/', invitePublic(db));
  app.route('/', paymentPublic(db, optUser));
  app.route('/', adminRoutes(db));

  // oturumlu
  app.use('*', authMw(db));
  app.route('/', authRoutes(db));
  app.route('/', tenantRoutes(db));
  app.route('/', landlordRoutes(db));
  app.route('/', inviteAuthed(db));
  app.route('/', agentRoutes(db));
  app.route('/', approvalRoutes(db));
  app.route('/', fileModelRoutes(db));
  app.route('/', identityRoutes(db));
  app.route('/', fileFlowRoutes(db));
  app.route('/', financeRoutes(db));

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Böyle bir adres yok.' } }, 404));
  app.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: { code: e.code, message: e.message, ...(e.extra ?? {}) } }, e.status as any);
    if (e instanceof ZodError) return c.json({ error: { code: 'validation_error', message: zodMsg(e) } }, 400);
    if ((e as any)?.code === '23505' && /leases_open_property/.test((e as any)?.constraint ?? '')) return c.json({ error: { code: 'duplicate_file', message: 'Bu mülk için devam eden bir dosya zaten var.' } }, 409);
    const msg = (e as any)?.message ?? '';
    if (/invalid input syntax for type uuid/.test(msg)) return c.json({ error: { code: 'invalid_id', message: 'Geçersiz kimlik.' } }, 400);
    console.error('[hata]', c.req.method, c.req.path, e);
    return c.json({ error: { code: 'server_error', message: 'Beklenmeyen bir sorun oluştu. Lütfen tekrar deneyin.' } }, 500);
  });
  return app;
}
