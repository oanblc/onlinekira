import type { DB, Q } from '../db/pool.ts';
import { many, one } from '../db/pool.ts';
import { bad, notFound } from '../lib/errors.ts';
import { setHolidays } from '../lib/dates.ts';

/** Yönetimden değişen sistem ayarları. Yeni oranlar yalnız yeni dosyaları etkiler; mevcut dosyalar kendi oranını korur. */
export const SETTING_DEFS = {
  fee_rate: { label: 'Hizmet bedeli oranı (kiracı öder)', def: 0.03, min: 0, max: 0.2 },
  tax_rate: { label: 'Hizmet bedeli vergisi (hizmet bedelinin oranı)', def: 0.2, min: 0, max: 0.5 },
  agent_share_rate: { label: 'Emlakçı payı (hizmet bedelinin oranı)', def: 0.5, min: 0, max: 1 },
  commercial_vat_rate: { label: 'İşyeri kirası KDV oranı', def: 0.2, min: 0, max: 0.5 },
  commercial_withholding_rate: { label: 'İşyeri kirası stopaj oranı', def: 0.2, min: 0, max: 0.5 },
  identity_gate: { label: 'Kimlik kapısı (1: dosyası olmayan numara giremez, kimliği doğrulanmayan taraf dosyayı göremez)', def: 0, min: 0, max: 1 },
} as const;
export type SettingKey = keyof typeof SETTING_DEFS;

const cache: Record<string, number> = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.def]));
export const setting = (k: SettingKey): number => cache[k] ?? SETTING_DEFS[k].def;

/** Resmi tatiller: sabit günler 2026-2028, dini bayramlar 2026-2027 (Diyanet takvimine göre doğrulanmalı; yönetimden eklenir/silinir). */
const FIXED = [['01-01', 'Yılbaşı'], ['04-23', 'Ulusal Egemenlik ve Çocuk Bayramı'], ['05-01', 'Emek ve Dayanışma Günü'], ['05-19', 'Atatürk’ü Anma, Gençlik ve Spor Bayramı'], ['07-15', 'Demokrasi ve Millî Birlik Günü'], ['08-30', 'Zafer Bayramı'], ['10-29', 'Cumhuriyet Bayramı']] as const;
const RELIGIOUS: [string, string][] = [
  ...['2026-03-20', '2026-03-21', '2026-03-22'].map((d): [string, string] => [d, 'Ramazan Bayramı']), ...['2026-05-27', '2026-05-28', '2026-05-29', '2026-05-30'].map((d): [string, string] => [d, 'Kurban Bayramı']),
  ...['2027-03-09', '2027-03-10', '2027-03-11'].map((d): [string, string] => [d, 'Ramazan Bayramı']), ...['2027-05-16', '2027-05-17', '2027-05-18', '2027-05-19'].map((d): [string, string] => [d, 'Kurban Bayramı']),
];
export const DEFAULT_HOLIDAYS: [string, string][] = [...[2026, 2027, 2028].flatMap((y) => FIXED.map(([md, n]): [string, string] => [`${y}-${md}`, n])), ...RELIGIOUS];
export async function loadHolidays(q: Q) {
  setHolidays((await many<{ d: string }>(q, `SELECT to_char(day,'YYYY-MM-DD') AS d FROM holidays`)).map((r) => r.d));
}
export async function loadSettings(q: Q) {
  await loadHolidays(q);
  for (const r of await many<{ key: string; value: number }>(q, 'SELECT key, value FROM settings')) if (r.key in SETTING_DEFS) cache[r.key] = Number(r.value);
}
/** Varsayılan ayarları ve eksik şart sürümlerini tamamlar; migrasyon ve tohum verisi sonunda çağrılır. */
export async function ensureDefaults(db: DB) {
  for (const [k, d] of Object.entries(SETTING_DEFS)) await db.query('INSERT INTO settings(key,value) VALUES ($1,$2) ON CONFLICT DO NOTHING', [k, d.def]);
  for (const [d, n] of DEFAULT_HOLIDAYS) await db.query('INSERT INTO holidays(day,name) VALUES ($1,$2) ON CONFLICT DO NOTHING', [d, n]);
  await db.query('SELECT backfill_terms_versions()');
  for (const k of Object.keys(cache)) cache[k] = SETTING_DEFS[k as SettingKey].def;
  await loadSettings(db);
}
export async function listSettings(db: DB) {
  return Object.entries(SETTING_DEFS).map(([key, d]) => ({ key, label: d.label, value: setting(key as SettingKey), default: d.def, min: d.min, max: d.max }));
}
export async function updateSetting(db: DB, key: string, value: number) {
  const d = SETTING_DEFS[key as SettingKey];
  if (!d) throw notFound('Böyle bir ayar yok.');
  if (!Number.isFinite(value) || value < d.min || value > d.max) throw bad(`${d.label} ${d.min} ile ${d.max} arasında olmalı.`, 'invalid_setting');
  const old = await one<{ value: number }>(db, 'SELECT value FROM settings WHERE key=$1', [key]);
  await db.query('INSERT INTO settings(key,value,updated_at) VALUES ($1,$2,demo_now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at', [key, value]);
  await db.query('INSERT INTO settings_log(key,old_value,new_value) VALUES ($1,$2,$3)', [key, old?.value ?? null, value]);
  cache[key] = value;
}
