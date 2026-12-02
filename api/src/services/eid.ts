import crypto, { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { children, content, int, oid, raw, readTlv, type Tlv } from '../lib/der.ts';

/** Kimlik çipi verisinin çözümü ve pasif doğrulaması (ICAO 9303): MRZ kontrol haneleri, SOD imzası, belge imzalayıcı sertifikasının devlet kök sertifikasına bağlanması. */
export class EidError extends Error { constructor(public reason: string, message: string) { super(message); } }

export interface ChipIdentity {
  tcNo: string; givenNames: string; surname: string; birthDate: string; expiry: string; docNo: string; nationality: string;
}

const W = [7, 3, 1];
const val = (ch: string) => (ch === '<' ? 0 : /\d/.test(ch) ? Number(ch) : ch.charCodeAt(0) - 55);
const check = (s: string) => [...s].reduce((a, ch, i) => a + val(ch) * W[i % 3]!, 0) % 10;

/** Türkiye kimlik numarası sağlaması (11 hane, 10. ve 11. hane kontrol). */
export function validTckn(s: string): boolean {
  if (!/^[1-9]\d{10}$/.test(s)) return false;
  const d = [...s].map(Number);
  const d10 = (((d[0]! + d[2]! + d[4]! + d[6]! + d[8]!) * 7 - (d[1]! + d[3]! + d[5]! + d[7]!)) % 10 + 10) % 10;
  return d10 === d[9] && d.slice(0, 10).reduce((a, b) => a + b, 0) % 10 === d[10];
}

/** DG1 (TD1 biçimli kimlik kartı, 3 satır x 30): TC kimlik numarası ilk satırın isteğe bağlı alanında bulunur. */
export function parseDg1(dg1: Buffer, today = new Date()): ChipIdentity {
  let mrz: string;
  try {
    const outer = readTlv(dg1);
    if (outer.tag !== 0x61) throw new Error('tag');
    const inner = children(outer).find((t) => t.tag === 0x5f1f);
    if (!inner) throw new Error('mrz');
    mrz = content(inner).toString('ascii');
  } catch { throw new EidError('dg1_invalid', 'Kimlik verisi okunamadı.'); }
  if (mrz.length !== 90) throw new EidError('dg1_invalid', 'Kimlik verisi beklenen biçimde değil.');
  const l1 = mrz.slice(0, 30), l2 = mrz.slice(30, 60), l3 = mrz.slice(60, 90);
  const docNo = l1.slice(5, 14), opt1 = l1.slice(15, 30).replace(/</g, ''), birth = l2.slice(0, 6), expiry = l2.slice(8, 14), nat = l2.slice(15, 18);
  const ok = check(docNo) === Number(l1[14]) && check(birth) === Number(l2[6]) && check(expiry) === Number(l2[14])
    && check(l1.slice(5, 30) + l2.slice(0, 7) + l2.slice(8, 15) + l2.slice(18, 29)) === Number(l2[29]);
  if (!ok) throw new EidError('mrz_check', 'Kimlik verisinin kontrol haneleri tutmuyor.');
  if (!l1.startsWith('I') || l1.slice(2, 5) !== 'TUR') throw new EidError('not_turkish_id', 'Bu belge bir T.C. kimlik kartı değil.');
  if (!validTckn(opt1)) throw new EidError('tc_invalid', 'Kimlik numarası geçerli görünmüyor.');
  const [sur, given = ''] = l3.split('<<'); 
  const yy = Number(birth.slice(0, 2)), cur = today.getUTCFullYear() % 100;
  const by = yy <= cur ? 2000 + yy : 1900 + yy;
  const birthDate = `${by}-${birth.slice(2, 4)}-${birth.slice(4, 6)}`;
  const expiryDate = `20${expiry.slice(0, 2)}-${expiry.slice(2, 4)}-${expiry.slice(4, 6)}`;
  return { tcNo: opt1, givenNames: given.replace(/</g, ' ').trim(), surname: sur!.replace(/</g, ' ').trim(), birthDate, expiry: expiryDate, docNo: docNo.replace(/</g, ''), nationality: nat };
}

const HASH: Record<string, string> = { '1.3.14.3.2.26': 'sha1', '2.16.840.1.101.3.4.2.4': 'sha224', '2.16.840.1.101.3.4.2.1': 'sha256', '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512' };
const SIGHASH: Record<string, string> = {
  '1.2.840.113549.1.1.5': 'sha1', '1.2.840.113549.1.1.14': 'sha224', '1.2.840.113549.1.1.11': 'sha256', '1.2.840.113549.1.1.12': 'sha384', '1.2.840.113549.1.1.13': 'sha512',
  '1.2.840.10045.4.3.1': 'sha224', '1.2.840.10045.4.3.2': 'sha256', '1.2.840.10045.4.3.3': 'sha384', '1.2.840.10045.4.3.4': 'sha512',
};
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4', OID_PSS = '1.2.840.113549.1.1.10';

export function loadTrustAnchors(dir: string): X509Certificate[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const out: X509Certificate[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!/\.(pem|cer|crt|der)$/i.test(f)) continue;
    const data = fs.readFileSync(path.join(dir, f));
    const text = data.toString('latin1');
    const pems = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    try { if (pems) for (const p of pems) out.push(new X509Certificate(p)); else out.push(new X509Certificate(data)); } catch { /* bozuk dosyayı atla */ }
  }
  return out;
}

/** SOD (EF.SOD) imzasını ve DG1 özetini doğrular. Başarılıysa belge imzalayıcı ve kök sertifika adlarını döner. */
export function verifySod(sodFile: Buffer, dg1: Buffer, anchors: X509Certificate[], now = new Date()) {
  if (!anchors.length) throw new EidError('csca_missing', 'Kimlik doğrulama sertifikaları sunucuda tanımlı değil.');
  try {
    let top = readTlv(sodFile);
    if (top.tag === 0x77) top = children(top)[0]!;
    const ci = children(top); // ContentInfo
    const sd = children(children(ci[1]!)[0]!); // SignedData
    const encap = children(sd[2]!);
    const eContent = content(children(encap[1]!)[0]!);
    const certsT = sd.find((t) => t.tag === 0xa0), signerInfosT = sd[sd.length - 1]!;
    if (!certsT) throw new EidError('sod_invalid', 'İmza sertifikası eksik.');
    const si = children(children(signerInfosT)[0]!);
    const digestOid = oid(children(si[2]!)[0]!); const hashName = HASH[digestOid];
    if (!hashName) throw new EidError('sod_invalid', 'Desteklenmeyen özet algoritması.');
    const attrsT = si.find((t) => t.tag === 0xa0);
    const sigAlgT = si[si.length - 2]!, sigT = si[si.length - 1]!;
    if (!attrsT) throw new EidError('sod_invalid', 'İmzalı öznitelikler eksik.');
    // 1) imzalı özniteliklerdeki özet = eContent özeti
    const md = children(attrsT).map(children).find((a) => oid(a[0]!) === OID_MESSAGE_DIGEST);
    if (!md) throw new EidError('sod_invalid', 'İmzalı öznitelikte özet yok.');
    const want = content(children(md[1]!)[0]!);
    if (!crypto.createHash(hashName).update(eContent).digest().equals(want)) throw new EidError('sod_signature', 'Kimlik verisinin imzası geçersiz.');
    // 2) imza: belge imzalayıcı sertifikasının açık anahtarıyla
    const dsCerts = children(certsT).map((t) => new X509Certificate(raw(t)));
    const ds = dsCerts[0];
    if (!ds) throw new EidError('sod_invalid', 'İmza sertifikası okunamadı.');
    const signed = Buffer.from(raw(attrsT)); signed[0] = 0x31;
    const sigAlg = oid(children(sigAlgT)[0]!); const sig = content(sigT);
    let verified: boolean;
    if (sigAlg === OID_PSS) verified = crypto.verify(hashName, signed, { key: ds.publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO }, sig);
    else verified = crypto.verify(SIGHASH[sigAlg] ?? hashName, signed, ds.publicKey, sig);
    if (!verified) throw new EidError('sod_signature', 'Kimlik verisinin imzası geçersiz.');
    // 3) belge imzalayıcı sertifikası devlet kök sertifikasından geliyor mu
    const root = anchors.find((a) => ds.checkIssued(a) && ds.verify(a.publicKey) && new Date(a.validFrom) <= now && new Date(a.validTo) >= now);
    if (!root) throw new EidError('issuer_untrusted', 'Kimlik, güvenilen bir devlet sertifikasından imzalanmamış.');
    // 4) DG1 özeti SOD içindeki özetle aynı mı
    const lds = children(readTlv(eContent)); // LDSSecurityObject
    const ldsHash = HASH[oid(children(lds[1]!)[0]!)];
    if (!ldsHash) throw new EidError('sod_invalid', 'Desteklenmeyen özet algoritması.');
    const entry = children(lds[2]!).map(children).find((e) => int(e[0]!) === 1);
    if (!entry || !crypto.createHash(ldsHash).update(dg1).digest().equals(content(entry[1]!))) throw new EidError('dg_hash', 'Kimlik verisi imzalı özetle uyuşmuyor.');
    return { signer: ds.subject.replace(/\n/g, ', '), issuer: root.subject.replace(/\n/g, ', ') };
  } catch (e) {
    if (e instanceof EidError) throw e;
    throw new EidError('sod_invalid', 'Kimlik imza verisi okunamadı.');
  }
}

export function identityFromChip(dg1: Buffer, sod: Buffer, anchors: X509Certificate[], now = new Date()) {
  const id = parseDg1(dg1, now);
  const proof = verifySod(sod, dg1, anchors, now);
  assertUsable(id, now);
  return { id, proof };
}
/** Süresi dolmuş veya 18 yaşından küçük belgeler kabul edilmez. */
export function assertUsable(id: ChipIdentity, now = new Date()) {
  const iso = now.toISOString().slice(0, 10);
  if (id.expiry < iso) throw new EidError('expired', 'Kimlik kartının süresi dolmuş.');
  const adult = new Date(Date.UTC(Number(id.birthDate.slice(0, 4)) + 18, Number(id.birthDate.slice(5, 7)) - 1, Number(id.birthDate.slice(8, 10))));
  if (adult.toISOString().slice(0, 10) > iso) throw new EidError('minor', 'Bu hesap yalnızca 18 yaşını doldurmuş kişiler için açılabilir.');
}

const fold = (s: string) => s.replace(/[İIıŞşĞğÜüÖöÇç]/g, (c) => ({ İ: 'I', I: 'I', ı: 'I', Ş: 'S', ş: 'S', Ğ: 'G', ğ: 'G', Ü: 'U', ü: 'U', Ö: 'O', ö: 'O', Ç: 'C', ç: 'C' } as Record<string, string>)[c]!).toUpperCase().replace(/[^A-Z ]/g, ' ').split(/\s+/).filter(Boolean);
/** Emlakçının yazdığı ad ile çiplerdeki ad uyuşuyor mu: bir taraf diğerinin alt kümesi ve en az iki ortak sözcük (tek sözcüklü adda tamamı). */
export function nameMatches(entered: string, given: string, surname: string): boolean {
  const a = new Set(fold(entered)), b = new Set([...fold(given), ...fold(surname)]);
  if (!a.size || !b.size) return false;
  const common = [...a].filter((x) => b.has(x)).length;
  const sub = common === a.size || common === b.size;
  return sub && common >= Math.min(2, a.size, b.size);
}
