import { config } from '../config.ts';

export const today = () => config.demoToday;

const pad = (n: number) => String(n).padStart(2, '0');

export function parseD(s: string): Date {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
export function fmtD(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
export function addDays(s: string, n: number): string {
  const d = parseD(s); d.setUTCDate(d.getUTCDate() + n); return fmtD(d);
}
export function diffDays(a: string, b: string): number {
  return Math.round((parseD(a).getTime() - parseD(b).getTime()) / 86400000);
}
let HOLIDAYS = new Set<string>();
export const setHolidays = (days: Iterable<string>) => { HOLIDAYS = new Set(days); };
export const isHoliday = (s: string) => HOLIDAYS.has(s);
export const isWeekend = (s: string) => { const w = parseD(s).getUTCDay(); return w === 0 || w === 6; };
/** Hafta sonlarını ve resmi tatilleri (holidays tablosu, yönetimden güncellenir) atlayarak iş günü ekler. */
export function addBusinessDays(s: string, n: number): string {
  let cur = s, left = n;
  while (left > 0) { cur = addDays(cur, 1); if (!isWeekend(cur) && !isHoliday(cur)) left--; }
  return cur;
}
export function nextBusinessDay(s: string): string { let c = s; while (isWeekend(c)) c = addDays(c, 1); return c; }
export const period = (s: string) => s.slice(0, 7);
export function addMonths(p: string, n: number): string {
  const [y, m] = p.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`;
}

const AYLAR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
export const periodLabel = (p: string) => { const [y, m] = p.split('-').map(Number); return `${AYLAR[m - 1]} ${y}`; };
export const monthName = (p: string) => AYLAR[Number(p.slice(5, 7)) - 1];
export const dayLabel = (s: string) => `${Number(s.slice(8, 10))} ${AYLAR[Number(s.slice(5, 7)) - 1]}`;
export const dateLabel = (s: string) => `${dayLabel(s)} ${s.slice(0, 4)}`;

/** Zaman damgasını +03:00 ISO biçimine çevirir. */
export function iso(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const d = typeof v === 'string' ? new Date(v) : v;
  if (isNaN(+d)) return null;
  const t = new Date(d.getTime() + 3 * 3600_000);
  return t.toISOString().slice(0, 19) + '+03:00';
}
/** Demo gününe, gerçek saat dilimiyle (İstanbul) şu anki saati uygular. */
export function demoNow(): string {
  const real = new Date(Date.now() + 3 * 3600_000).toISOString();
  return `${today()}T${real.slice(11, 19)}+03:00`;
}
/** Sözleşme dönemi dönemleri: start..end aylar listesi ('2026-03'...'2027-02'). */
export function periodsBetween(start: string, end: string): string[] {
  const out: string[] = []; let p = period(start); const last = period(end);
  while (p <= last) { out.push(p); p = addMonths(p, 1); }
  return out;
}
export function dueDateFor(p: string, payDay: number): string {
  const [y, m] = p.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${p}-${pad(Math.min(payDay, last))}`;
}

/** "5 Kasım'da" biçimi (Türkçe ünlü uyumu: ayın son ünlüsüne göre). */
const LOC: Record<number, string> = { 1: 'ta', 2: 'ta', 3: 'ta', 4: 'da', 5: 'ta', 6: 'da', 7: 'ta', 8: 'ta', 9: 'de', 10: 'de', 11: 'da', 12: 'ta' };
export const onDay = (s: string) => `${dayLabel(s)}'${LOC[Number(s.slice(5, 7))]}`;
