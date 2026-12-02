import type { Context } from 'hono';
import type { DB } from './db/pool.ts';

export interface AuthUser {
  id: string; phone: string; name: string; email: string | null; roles: string[]; verified: boolean;
  tc_masked: string | null; birth_year: number | null; app_lock: boolean; biometric: boolean; created_at: Date | string;
}
export type Env = { Variables: { user: AuthUser; sid: string; db: DB } };
export type C = Context<Env>;
