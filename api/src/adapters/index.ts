import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.ts';
import { today } from '../lib/dates.ts';

/** ---- SMS ---- */
export interface SmsAdapter { send(phone: string, text: string): Promise<void>; }
export const sentSms: { phone: string; text: string }[] = [];
export const sms: SmsAdapter = { async send(phone, text) { sentSms.push({ phone, text }); if (sentSms.length > 200) sentSms.shift(); } };

/** ---- Ödeme / 3D Secure (sahte) ---- */
export interface PaymentsAdapter {
  authorize(card: { last4: string }, amountKurus: number): Promise<{ ok: true; bank: string } | { ok: false; reason: string }>;
  verify3ds(code: string): boolean;
  bankFor(last4: string): string;
}
const BANKS = ['Garanti BBVA', 'İş Bankası', 'Akbank', 'Yapı Kredi', 'Ziraat Bankası'];
export const payments: PaymentsAdapter = {
  bankFor(last4) { return BANKS[[...last4].reduce((a, c) => a + Number(c), 0) % BANKS.length]!; },
  async authorize(card, _amount) {
    if (card.last4 === '0000') return { ok: false, reason: 'Kartınız banka tarafından reddedildi.' };
    return { ok: true, bank: this.bankFor(card.last4) };
  },
  verify3ds(code) { return code === config.otpCode; },
};

/** ---- NFC kimlik (sahte) ---- */
export interface NfcAdapter { read(input: { tcMasked?: string; birthYear?: number }): Promise<{ ok: boolean; tcMasked: string; birthYear?: number }>; }
export const nfc: NfcAdapter = {
  async read(i) { return { ok: true, tcMasked: i.tcMasked ?? '•••••••••41', birthYear: i.birthYear }; },
};

/** ---- e-Devlet barkod doğrulama (sahte) ---- */
export interface EgovAdapter { validate(barcode: string): Promise<{ valid: boolean }>; }
export const egov: EgovAdapter = { async validate(b) { return { valid: /^\d{16,}$/.test(b.replace(/\s+/g, '')) }; } };

/** ---- Push (sahte; bellekte kayıt tutar) ---- */
export interface PushAdapter { send(userId: string, title: string, body: string): Promise<void>; }
export const pushLog: { userId: string; title: string; body: string }[] = [];
export const push: PushAdapter = { async send(userId, title, body) { pushLog.push({ userId, title, body }); if (pushLog.length > 200) pushLog.shift(); } };

/** ---- Depolama (yerel disk) ---- */
export interface SavedFile { id: string; path: string; mime: string; size: number; }
export const storage = {
  async save(base64: string): Promise<{ id: string; path: string; mime: string; size: number; ext: string }> {
    const m = /^data:([\w/+.-]+);base64,/.exec(base64);
    const mime = m?.[1] ?? 'image/jpeg';
    const raw = base64.replace(/^data:[^,]*,/, '');
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 0) throw new Error('empty');
    if (buf.length > 8 * 1024 * 1024) throw new Error('too_big');
    const ext = mime.includes('png') ? 'png' : mime.includes('pdf') ? 'pdf' : 'jpg';
    const id = crypto.randomUUID();
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    const p = path.join(config.uploadsDir, `${id}.${ext}`);
    fs.writeFileSync(p, buf);
    return { id, path: p, mime, size: buf.length, ext };
  },
  read(p: string): Buffer { return fs.readFileSync(p); },
  today,
};
