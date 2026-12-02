import type { MiddlewareHandler } from 'hono';
import type { Env } from './ctx.ts';
import { unauthorized, forbidden } from './lib/errors.ts';
import { verifyToken } from './lib/token.ts';
import { one } from './db/pool.ts';
import type { DB } from './db/pool.ts';

export const authMw = (db: DB): MiddlewareHandler<Env> => async (c, next) => {
  const h = c.req.header('authorization') ?? '';
  const t = /^Bearer (.+)$/.exec(h)?.[1];
  if (!t) throw unauthorized();
  const p = verifyToken(t);
  if (!p) throw unauthorized();
  const s = await one(db, `SELECT s.id FROM sessions s WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at > now()`, [p.sid, p.uid]);
  if (!s) throw unauthorized();
  const u = await one(db, `SELECT id,phone,name,email,roles,verified,tc_masked,birth_year,app_lock,biometric,created_at FROM users WHERE id=$1 AND deleted_at IS NULL`, [p.uid]);
  if (!u) throw unauthorized();
  c.set('user', u); c.set('sid', p.sid); c.set('db', db);
  await next();
};

export const role = (...roles: string[]): MiddlewareHandler<Env> => async (c, next) => {
  const u = c.get('user');
  if (!roles.some((r) => u.roles.includes(r))) throw forbidden('Bu işlem için yetkiniz yok.');
  await next();
};
