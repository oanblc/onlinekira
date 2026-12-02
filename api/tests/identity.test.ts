import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import { resetDb, get, post, call, login, ok, errCode, tokens, db, DEMO_USERS } from './helpers.ts';
import { config } from '../src/config.ts';
import { nameMatches, validTckn } from '../src/services/eid.ts';

// ---- sahte ama kriptografik olarak geçerli bir kimlik kartı üretici ----
const len = (n: number) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
const tlv = (tag: number, ...p: Buffer[]) => { const c = Buffer.concat(p); return Buffer.concat([Buffer.from([tag]), len(c.length), c]); };
const seq = (...p: Buffer[]) => tlv(0x30, ...p), set = (...p: Buffer[]) => tlv(0x31, ...p), oct = (b: Buffer) => tlv(0x04, b);
const intB = (n: number) => tlv(0x02, Buffer.from([n]));
const oidB = (s: string) => { const a = s.split('.').map(Number); const out = [a[0]! * 40 + a[1]!]; for (const x of a.slice(2)) { const st = [x & 0x7f]; let v = x >> 7; while (v) { st.unshift((v & 0x7f) | 0x80); v >>= 7; } out.push(...st); } return tlv(0x06, Buffer.from(out)); };
const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest();

const rsa = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
function mkCert(cn: string, pub: crypto.KeyObject, issuerCn: string, issuerPriv: crypto.KeyObject, ca: boolean, notAfterYear = 2045) {
  const c = forge.pki.createCertificate();
  c.publicKey = forge.pki.publicKeyFromPem(pub.export({ type: 'spki', format: 'pem' }) as string);
  c.serialNumber = crypto.randomBytes(8).toString('hex'); c.validity.notBefore = new Date('2020-01-01'); c.validity.notAfter = new Date(`${notAfterYear}-01-01`);
  c.setSubject([{ name: 'commonName', value: cn }, { name: 'countryName', value: 'TR' }]); c.setIssuer([{ name: 'commonName', value: issuerCn }, { name: 'countryName', value: 'TR' }]);
  c.setExtensions([{ name: 'basicConstraints', cA: ca }]);
  c.sign(forge.pki.privateKeyFromPem(issuerPriv.export({ type: 'pkcs1', format: 'pem' }) as string), forge.md.sha256.create());
  return { der: Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(c)).getBytes(), 'binary'), pem: forge.pki.certificateToPem(c) };
}
const csca = rsa(), cscaCert = mkCert('Test CSCA', csca.publicKey, 'Test CSCA', csca.privateKey, true);
const ds = rsa(), dsCert = mkCert('Test DS', ds.publicKey, 'Test CSCA', csca.privateKey, false);
const rogue = rsa(), rogueCert = mkCert('Rogue CSCA', rogue.publicKey, 'Rogue CSCA', rogue.privateKey, true), rogueDs = rsa(), rogueDsCert = mkCert('Rogue DS', rogueDs.publicKey, 'Rogue CSCA', rogue.privateKey, false);

const W = [7, 3, 1];
const v = (ch: string) => (ch === '<' ? 0 : /\d/.test(ch) ? Number(ch) : ch.charCodeAt(0) - 55);
const chk = (s: string) => [...s].reduce((a, ch, i) => a + v(ch) * W[i % 3]!, 0) % 10;
const pad = (s: string, n: number) => (s + '<'.repeat(n)).slice(0, n);
export function tckn(first9: string) {
  const d = [...first9].map(Number);
  const d10 = (((d[0]! + d[2]! + d[4]! + d[6]! + d[8]!) * 7 - (d[1]! + d[3]! + d[5]! + d[7]!)) % 10 + 10) % 10;
  return first9 + d10 + ([...d, d10].reduce((a, b) => a + b, 0) % 10);
}
const yymmdd = (iso: string) => iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10);
function dg1Of(o: { tc: string; given: string; surname: string; birth?: string; expiry?: string; docNo?: string }) {
  const docNo = pad(o.docNo ?? 'A01B23456', 9), birth = yymmdd(o.birth ?? '1990-05-14'), expiry = yymmdd(o.expiry ?? '2032-01-01');
  const l1 = 'I<TUR' + docNo + chk(docNo) + pad(o.tc, 15);
  const body2 = birth + chk(birth) + 'M' + expiry + chk(expiry) + 'TUR' + '<'.repeat(11);
  const comp = chk(l1.slice(5, 30) + body2.slice(0, 7) + body2.slice(8, 15) + body2.slice(18, 29));
  const l3 = pad(`${o.surname}<<${o.given.replace(/ /g, '<')}`, 30);
  const mrz = Buffer.from(l1 + body2 + comp + l3, 'ascii');
  return tlv(0x61, Buffer.concat([Buffer.from([0x5f, 0x1f]), len(mrz.length), mrz]));
}
function sodOf(signedDg1: Buffer, key: crypto.KeyObject, certDer: Buffer) {
  const lds = seq(intB(0), seq(oidB('2.16.840.1.101.3.4.2.1')), seq(seq(intB(1), oct(sha256(signedDg1))), seq(intB(2), oct(sha256(Buffer.from('dg2-demo'))))));
  const encap = seq(oidB('2.23.136.1.1.1'), tlv(0xa0, oct(lds)));
  const attrs = [seq(oidB('1.2.840.113549.1.9.3'), set(oidB('2.23.136.1.1.1'))), seq(oidB('1.2.840.113549.1.9.4'), set(oct(sha256(lds))))];
  const signature = crypto.sign('sha256', set(...attrs), key);
  const si = seq(intB(1), seq(seq(), intB(1)), seq(oidB('2.16.840.1.101.3.4.2.1')), tlv(0xa0, ...attrs), seq(oidB('1.2.840.113549.1.1.11')), oct(signature));
  const sd = seq(intB(3), set(seq(oidB('2.16.840.1.101.3.4.2.1'))), encap, tlv(0xa0, certDer), set(si));
  return tlv(0x77, seq(oidB('1.2.840.113549.1.7.2'), tlv(0xa0, sd)));
}
function card(o: Parameters<typeof dg1Of>[0], opt: { signedAs?: Parameters<typeof dg1Of>[0]; rogue?: boolean } = {}) {
  const dg1 = dg1Of(o), signed = opt.signedAs ? dg1Of(opt.signedAs) : dg1;
  const sod = opt.rogue ? sodOf(signed, rogueDs.privateKey, rogueDsCert.der) : sodOf(signed, ds.privateKey, dsCert.der);
  return { dg1: dg1.toString('base64'), sod: sod.toString('base64') };
}

let T: Awaited<ReturnType<typeof tokens>>;
const ADMIN = { 'x-admin-key': 'demo-admin' };
const admin = (m: string, p: string, b?: unknown) => call(m, p, b, null, ADMIN);
const CAN = DEMO_USERS && '05320001003', NILUFER = '05320001004', ZEYNEP = '05320001001';
const tcCan = tckn('123456789'), tcAyse = tckn('234567891'), tcOther = tckn('345678912');
let goz: string;
before(async () => {
  await resetDb(); T = await tokens();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csca-')); fs.writeFileSync(path.join(dir, 'test-csca.pem'), cscaCert.pem); (config as any).cscaDir = dir;
  goz = (await db.query(`SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title='Göztepe Mah. 31/2'`)).rows[0].id;
});
const status = async (userId: string, lease: string) => (await db.query(`SELECT identity_status s, identity_method m FROM file_members WHERE lease_id=$1 AND user_id=$2 AND left_at IS NULL`, [lease, userId])).rows[0];
const uid = async (phone: string) => (await db.query('SELECT id FROM users WHERE phone=$1', [phone])).rows[0].id as string;

test('Yardımcılar: TC kimlik sağlaması ve ad eşleştirme', () => {
  assert.ok(validTckn(tcCan)); assert.ok(!validTckn('12345678901')); assert.ok(!validTckn('01234567890')); assert.ok(!validTckn('1234'));
  assert.ok(nameMatches('Can Ertürk', 'CAN', 'ERTURK')); assert.ok(nameMatches('Elif Kaya', 'ELIF NUR', 'KAYA')); assert.ok(nameMatches('ayşe nur kaya', 'AYSE', 'KAYA'));
  assert.ok(!nameMatches('Ali Veli', 'AHMET ALI', 'YILMAZ')); assert.ok(!nameMatches('Ayşe Demir', 'CAN', 'ERTURK')); assert.ok(!nameMatches('', 'CAN', 'ERTURK'));
});

test('Çip doğrulaması: geçerli kart kimliği hesaba bağlar ve bekleyen dosyayı doğrular (K9 tersi, U2)', async () => {
  const can = await login(CAN);
  assert.equal((await status(can.user.id, goz))!.s, 'pending');
  const r = ok(await post('/me/identity/nfc', card({ tc: tcCan, given: 'CAN', surname: 'ERTURK' }), can.token));
  assert.equal(r.verified, true); assert.equal(r.method, 'nfc'); assert.equal(r.tcMasked, '•••••••••' + tcCan.slice(-2));
  assert.equal(r.files.find((f: any) => f.leaseId === goz).status, 'verified');
  const row = (await db.query('SELECT tc_hash, tc_last4, birth_year, chip_name FROM users WHERE id=$1', [can.user.id])).rows[0];
  assert.equal(row.tc_last4, tcCan.slice(-4)); assert.equal(row.birth_year, 1990); assert.equal(row.chip_name, 'CAN ERTURK'); assert.notEqual(row.tc_hash, tcCan);
  const ev = ok(await get(`/leases/${goz}/events`, can.token)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Kiracı kimliği doğrulandı (kart okutularak)'));
});

test('Çip doğrulaması reddi: bozuk veri, sahte imza, güvenilmeyen kök, özet uyuşmazlığı, süresi dolmuş, geçersiz TC, reşit olmayan', async () => {
  const z = await login(ZEYNEP);
  const reason = async (c: { dg1: string; sod: string }) => { const r = await post('/me/identity/nfc', c, z.token); assert.equal(r.status, 422, JSON.stringify(r.json)); assert.equal(r.json.error.code, 'identity_invalid'); return r.json.error.reason as string; };
  const base = { tc: tckn('456789123'), given: 'ZEYNEP', surname: 'AYDIN' };
  assert.equal(await reason(card({ ...base, tc: base.tc }, { rogue: true })), 'issuer_untrusted');
  assert.equal(await reason(card(base, { signedAs: { ...base, tc: tckn('567891234') } })), 'dg_hash');
  const tampered = card(base); const s = Buffer.from(tampered.sod, 'base64'); s[s.length - 1]! ^= 0xff;
  assert.equal(await reason({ dg1: tampered.dg1, sod: s.toString('base64') }), 'sod_signature');
  const mrzBad = Buffer.from(card(base).dg1, 'base64'); mrzBad[36]! ^= 0x01; // doğum tarihi hanesi bozuldu (kontrol hanesi tutmaz)
  const mrzNameOnly = Buffer.from(card(base).dg1, 'base64'); mrzNameOnly[mrzNameOnly.length - 3]! ^= 0x01; // 3. satırın kontrol hanesi yok; özet kontrolü yakalar
  assert.equal(await reason({ dg1: mrzBad.toString('base64'), sod: card(base).sod }), 'mrz_check');
  assert.equal(await reason({ dg1: mrzNameOnly.toString('base64'), sod: card(base).sod }), 'dg_hash');
  assert.equal(await reason(card({ ...base, expiry: '2020-01-01' })), 'expired');
  assert.equal(await reason(card({ ...base, tc: '11111111111' })), 'tc_invalid');
  assert.equal(await reason(card({ ...base, birth: '2015-01-01' })), 'minor');
  errCode(await post('/me/identity/nfc', { dg1: '!!!', sod: 'xx' }, z.token), 400);
  assert.equal((await db.query('SELECT tc_hash FROM users WHERE phone=$1', [ZEYNEP])).rows[0].tc_hash, null);
});

test('Sertifika tanımlı değilse çip doğrulaması çalışmaz (güvenli varsayılan)', async () => {
  const keep = config.cscaDir; (config as any).cscaDir = path.join(os.tmpdir(), 'yok-' + Date.now());
  const z = await login(ZEYNEP);
  const r = await post('/me/identity/nfc', card({ tc: tckn('456789123'), given: 'ZEYNEP', surname: 'AYDIN' }), z.token);
  assert.equal(r.status, 422); assert.equal(r.json.error.reason, 'csca_missing');
  (config as any).cscaDir = keep;
});

test('K10: bir kimlik bir hesaba bağlıdır; başka hesap aynı kartı okutamaz', async () => {
  const z = await login(ZEYNEP);
  errCode(await post('/me/identity/nfc', card({ tc: tcCan, given: 'CAN', surname: 'ERTURK' }), z.token), 409, 'identity_taken');
  const can = await login(CAN);
  errCode(await post('/me/identity/nfc', card({ tc: tcOther, given: 'CAN', surname: 'ERTURK' }), can.token), 409, 'identity_conflict');
});

test('Ad uyuşmazlığı: yanlış kişi kartı okutursa dosya kimlik uyuşmazlığına geçer, danışmana haber gider, taraf dosyayı göremez (K9)', async () => {
  const n = await login(NILUFER);
  const r = ok(await post('/me/identity/nfc', card({ tc: tcAyse, given: 'AYSE', surname: 'DEMIR' }), n.token));
  assert.equal(r.files.find((f: any) => f.leaseId === goz).status, 'mismatch'); assert.equal(r.files.find((f: any) => f.leaseId === goz).reason, 'name_mismatch');
  assert.equal((await db.query('SELECT file_state FROM leases WHERE id=$1', [goz])).rows[0].file_state, 'identity_mismatch');
  errCode(await get(`/leases/${goz}/events`, n.token), 403, 'identity_blocked');
  const nt = ok(await get('/notifications', T.deniz)).filter((x: any) => x.title === 'Kimlik doğrulanamadı');
  assert.ok(nt.length >= 1 && nt[0].body.includes('Göztepe'));
  // danışman görür ve elle doğrulayabilir; işaret geçmişte kalır
  const fid = (await db.query('SELECT id FROM agent_files WHERE lease_id=$1', [goz])).rows[0].id;
  const idl = ok(await get(`/agent/files/${fid}/identity`, T.deniz));
  assert.deepEqual(idl.map((m: any) => [m.role, m.status]), [['tenant', 'verified'], ['landlord', 'mismatch']]);
  errCode(await post(`/agent/files/${fid}/identity-manual`, { party: 'landlord', note: 'kısa' }, T.deniz), 400);
  errCode(await post(`/agent/files/${fid}/identity-manual`, { party: 'landlord', note: 'Kimliği yüz yüze kontrol ettim' }, T.burak), 403);
  ok(await post(`/agent/files/${fid}/identity-manual`, { party: 'landlord', note: 'Kimliği yüz yüze kontrol ettim' }, T.deniz));
  errCode(await post(`/agent/files/${fid}/identity-manual`, { party: 'landlord', note: 'tekrar deneme' }, T.deniz), 409, 'already_verified');
  assert.equal((await db.query('SELECT file_state FROM leases WHERE id=$1', [goz])).rows[0].file_state, 'preparing');
  ok(await get(`/leases/${goz}/events`, n.token));
  const ev = ok(await get(`/leases/${goz}/events`, T.deniz)).events.map((e: any) => e.label);
  assert.ok(ev.some((l: string) => l.startsWith('Ev sahibi kimliği danışman tarafından elle doğrulandı: Kimliği yüz yüze')));
  assert.ok(ev.includes('Durum: Hazırlanıyor → Kimlik uyuşmazlığı (Kimlik adı dosyadaki adla uyuşmuyor)'));
});

const newFile = (address: string, tp: string, lp: string) => ({
  property: { address, district: 'Üsküdar', type: 'Konut' }, terms: { rent: 20000, deposit: 40000, startDate: '2027-01-01', endDate: '2027-12-31', payDay: 7 },
  landlord: { name: 'Ev Sahibi Test', phone: lp }, tenant: { name: 'Kiracı Test', phone: tp },
});
test('"Bu ben değilim": dosya kişiden ayrılır, danışmana döner; doğrulanmış taraf bunu yapamaz (K4, K5)', async () => {
  ok(await post('/agent/files', newFile('Yanlış Sok. 1/1', '05320008801', '05320008802'), T.deniz), 201);
  const lease = (await db.query(`SELECT l.id, f.id AS fid FROM leases l JOIN properties p ON p.id=l.property_id JOIN agent_files f ON f.lease_id=l.id WHERE p.title='Yanlış Sok. 1/1'`)).rows[0];
  const wrong = await login('05320008801');
  ok(await post(`/leases/${lease.id}/disown`, {}, wrong.token));
  assert.equal((await status(wrong.user.id, lease.id))!.s, 'disowned');
  assert.equal((await db.query('SELECT file_state FROM leases WHERE id=$1', [lease.id])).rows[0].file_state, 'identity_mismatch');
  errCode(await get(`/leases/${lease.id}/events`, wrong.token), 403, 'identity_blocked');
  errCode(await post(`/agent/files/${lease.fid}/identity-manual`, { party: 'tenant', note: 'Elle doğruladım diyorum' }, T.deniz), 409, 'identity_disowned');
  const ev = ok(await get(`/leases/${lease.id}/events`, T.deniz)).events.map((e: any) => e.label);
  assert.ok(ev.includes('Kiracı "bu ben değilim" dedi'));
  errCode(await post(`/leases/${goz}/disown`, {}, (await login(CAN)).token), 409, 'already_verified');
  errCode(await post(`/leases/${goz}/disown`, {}, T.burak), 404);
});

test('Kimlik kapısı: dosyası olmayan numara giremez; kimliği doğrulanmayan taraf dosya ve onayları göremez', async () => {
  ok(await admin('PUT', '/admin/settings/identity_gate', { value: 1 }));
  try {
    // yabancı numara
    await post('/auth/otp/request', { phone: '05320008899' });
    errCode(await post('/auth/otp/verify', { phone: '05320008899', code: '123456' }), 403, 'no_file');
    assert.equal((await db.query(`SELECT 1 FROM users WHERE phone='05320008899'`)).rowCount, 0);
    // danışman başvurusu ayrı kapı
    await post('/auth/otp/request', { phone: '05320008899' });
    ok(await post('/auth/otp/verify', { phone: '05320008899', code: '123456', intent: 'agent' }));
    // yeni dosya: taraf kimliğini okutmadan göremez
    ok(await post('/agent/files', newFile('Kapı Sok. 2/2', '05320008811', '05320008812'), T.deniz), 201);
    const lease = (await db.query(`SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.title='Kapı Sok. 2/2'`)).rows[0].id;
    const t = await login('05320008811');
    errCode(await get(`/leases/${lease}/events`, t.token), 403, 'identity_required');
    const ap = (await db.query(`SELECT id FROM approvals WHERE phone='05320008811' LIMIT 1`)).rows[0].id;
    errCode(await get(`/approvals/${ap}`, t.token), 403, 'identity_required');
    errCode(await post('/me/identity', { method: 'manual' }, t.token), 403);
    // doğru kartı okutunca açılır (ad "Kiracı Test" ile uyuşan kart)
    ok(await post('/me/identity/nfc', card({ tc: tckn('678912345'), given: 'KIRACI', surname: 'TEST' }), t.token));
    ok(await get(`/leases/${lease}/events`, t.token));
    ok(await get(`/approvals/${ap}`, t.token));
    // danışman her zaman görür
    ok(await get(`/leases/${lease}/events`, T.deniz));
  } finally { ok(await admin('PUT', '/admin/settings/identity_gate', { value: 0 })); }
});

test('Demo ucu yalnız demo ortamında açıktır ve aynı eşleştirmeyi kullanır', async () => {
  const keep = config.demo; (config as any).demo = false;
  const z = await login(ZEYNEP);
  errCode(await post('/me/identity/demo', { tcNo: tckn('456789123'), givenNames: 'ZEYNEP', surname: 'AYDIN', birthDate: '1995-03-02' }, z.token), 403);
  (config as any).demo = keep;
  const r = ok(await post('/me/identity/demo', { tcNo: tckn('456789123'), givenNames: 'ZEYNEP', surname: 'AYDIN', birthDate: '1995-03-02' }, z.token));
  assert.equal(r.verified, true); assert.equal(r.method, 'demo');
  errCode(await post('/me/identity/demo', { tcNo: '123', givenNames: 'Z', surname: 'A', birthDate: '1995-03-02' }, z.token), 400);
});
