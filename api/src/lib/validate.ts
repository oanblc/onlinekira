import { z, ZodType } from 'zod';
import type { C } from '../ctx.ts';
import { bad } from './errors.ts';

export async function body<T extends ZodType>(c: C, schema: T): Promise<z.infer<T>> {
  let json: unknown;
  try { json = await c.req.json(); } catch { json = {}; }
  const r = schema.safeParse(json ?? {});
  if (!r.success) throw bad(zodMsg(r.error));
  return r.data;
}
export function query<T extends ZodType>(c: C, schema: T): z.infer<T> {
  const r = schema.safeParse(c.req.query());
  if (!r.success) throw bad(zodMsg(r.error));
  return r.data;
}
/** Alan adlarının kullanıcıya gösterilen Türkçe karşılıkları (bilinmeyen alan olduğu gibi kalır). */
const FIELD_TR: Record<string, string> = {
  office: 'Ofis adı', license: 'Yetki belgesi numarası', city: 'Şehir', district: 'İlçe', address: 'Adres', name: 'Ad soyad',
  holder: 'Kart üzerindeki ad', description: 'Açıklama', body: 'Mesaj', message: 'Mesaj', note: 'Not', notes: 'Not', reason: 'Gerekçe',
  detail: 'Ayrıntı', floor: 'Kat', rooms: 'Oda sayısı', email: 'E-posta', iban: 'IBAN', category: 'Konu', barcode: 'Barkod numarası',
  fileName: 'Dosya adı', method: 'Yöntem', kind: 'Tür', title: 'Başlık', phone: 'Telefon', startDate: 'Başlangıç tarihi', endDate: 'Bitiş tarihi', effective: 'Geçerlilik tarihi',
};
export function zodMsg(e: z.ZodError): string {
  const i = e.issues[0];
  const path = i?.path.join('.') ?? '';
  if (!path) return 'Geçersiz istek.';
  const key = String(i.path[i.path.length - 1]);
  const label = FIELD_TR[key] ?? path;
  const any = i as { code: string; origin?: string; maximum?: number | bigint; minimum?: number | bigint };
  if (any.code === 'too_big' && any.origin === 'string') return `${label} en çok ${any.maximum} karakter olabilir.`;
  if (any.code === 'too_small' && any.origin === 'string' && Number(any.minimum) > 1) return `${label} en az ${any.minimum} karakter olmalı.`;
  return `Geçersiz veya eksik alan: ${label}.`;
}
export const uuid = z.string().uuid('Geçersiz kimlik.');
export const money = z.number().positive().max(100_000_000).refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'En çok 2 ondalık');
/** Gerçek takvim günü (2027-02-31 reddedilir; veritabanına gitmeden 400 döner) ve makul yıl aralığı. */
export function isRealDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (y < 1990 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDate, 'Geçerli bir tarih girin.');
export const idParam = (c: C, name = 'id'): string => {
  const v = c.req.param(name) as string;
  if (!/^[0-9a-f-]{36}$/i.test(v)) throw bad('Geçersiz kimlik.', 'invalid_id');
  return v;
};
