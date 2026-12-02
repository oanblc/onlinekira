export const PHONE_RE = /^05\d{9}$/;
export const normalizePhone = (s: string) => s.replace(/[\s()\-]/g, '').replace(/^\+90/, '0').replace(/^90(?=5)/, '0');
export const maskPhone = (p: string) => `0 (${p.slice(1, 2)}••) ••• •• ${p.slice(-2)}`;
export const initials = (name: string) => name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toLocaleUpperCase('tr')).join('');
