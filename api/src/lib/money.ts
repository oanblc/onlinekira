import { setting } from '../services/settings.ts';
export const tl = (k: number | null | undefined): number => Math.round(Number(k ?? 0)) / 100;
export const kurus = (t: number): number => Math.round(t * 100);
export function breakdown(rentKurus: number, rate = setting('fee_rate')) {
  const fee = Math.round(rentKurus * rate);
  const tax = Math.round(fee * setting('tax_rate'));
  return { rent: rentKurus, fee, tax, total: rentKurus + fee + tax };
}
export const tlStr = (k: number) => (k / 100).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₺';
