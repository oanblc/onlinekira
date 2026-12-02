/** TR IBAN: TRkk + 5 hane banka + 1 rezerv + 16 hane hesap = 26 karakter, ISO 7064 mod 97-10. */
export function normalizeIban(s: string): string { return s.replace(/\s+/g, '').toUpperCase(); }
export function validateIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  if (!/^TR\d{24}$/.test(iban)) return false;
  const re = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of re) {
    const v = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}
export function maskIban(raw: string): string {
  const i = normalizeIban(raw);
  return `TR•• •••• •••• •••• •••• ${i.slice(-6, -2)} ${i.slice(-2)}`;
}
/** Test/seed için geçerli TR IBAN üretir. */
export function makeTrIban(body22: string): string {
  const b = body22.replace(/\D/g, '').padStart(22, '0').slice(-22);
  const re = b + '2927' + '00'; // T=29 R=27
  let rem = 0; for (const d of re) rem = (rem * 10 + Number(d)) % 97;
  const chk = String(98 - rem).padStart(2, '0');
  return `TR${chk}${b}`;
}
