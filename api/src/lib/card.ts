import { bad } from './errors.ts';
import { today } from './dates.ts';

/** Luhn (mod 10) sağlaması. */
export function luhn(digits: string): boolean {
  let sum = 0; let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Kart numarası + AA/YY son kullanma doğrulaması; rakamları döndürür. */
export function checkCard(number: string, exp: string): string {
  const digits = number.replace(/[\s-]/g, '');
  if (!/^\d{15,19}$/.test(digits) || !luhn(digits)) throw bad('Kart numarası geçersiz.', 'invalid_card');
  const m = /^(\d{2})\/(\d{2})$/.exec(exp);
  if (!m || +m[1]! < 1 || +m[1]! > 12) throw bad('Son kullanma tarihi AA/YY biçiminde olmalı.', 'invalid_exp');
  const [ty, tm] = today().split('-').map(Number);
  if ((2000 + +m[2]!) * 12 + +m[1]! < ty! * 12 + tm!) throw bad('Kartın son kullanma tarihi geçmiş.', 'card_expired');
  return digits;
}
