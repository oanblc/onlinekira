/**
 * Çalışan sunucuya karşı duman testi (varsayılan http://localhost:4000).
 * Demo veriyle ana akışları gezer; ödeme akışı için veriyi değiştirir (npm run db:reset ile sıfırlanır).
 */
const BASE = process.env.API_URL ?? 'http://localhost:4000';
let fails = 0, passes = 0;
async function call(method: string, path: string, body?: unknown, token?: string) {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j: any = null; try { j = t ? JSON.parse(t) : null; } catch { j = t; }
  return { status: r.status, json: j };
}
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) { passes++; console.log(`  ok   ${name}`); } else { fails++; console.log(`  FAIL ${name}`, extra !== undefined ? JSON.stringify(extra) : ''); }
}
async function login(phone: string) {
  await call('POST', '/auth/otp/request', { phone });
  const v = await call('POST', '/auth/otp/verify', { phone, code: '123456' });
  return v.json.token as string;
}
const h = await call('GET', '/health');
check('health ok', h.status === 200 && h.json.ok === true && h.json.db === true, h);
console.log('Kiracı (Elif)');
const elif = await login('05320000021');
const home = await call('GET', '/tenant/home', undefined, elif);
check('tenant/home 18.648 ₺', home.json?.nextPayment?.total === 18648, home.json?.nextPayment);
const lease = home.json.lease.id;
const pays = await call('GET', `/leases/${lease}/payments`, undefined, elif);
check('ödeme geçmişi Mart-Kasım + Ekim iade', pays.json.filter((p: any) => p.status === 'paid').length >= 9 && pays.json.some((p: any) => p.status === 'refunded'));
for (const p of ['contract', 'deposit', 'inventory', 'handover', 'handover/compare', 'tickets', 'rent-increase', 'timeline']) {
  const r = await call('GET', `/leases/${lease}/${p}`, undefined, elif); check(`GET /leases/:id/${p}`, r.status === 200, r.json);
}
check('bildirimler >= 8', (await call('GET', '/notifications', undefined, elif)).json.length >= 8);
const cards = (await call('GET', '/cards', undefined, elif)).json;
const due = pays.json.find((p: any) => p.period === '2026-12');
if (due.status === 'paid') console.log('  (Aralık ödemesi zaten ödenmiş; ödeme akışı atlandı. npm run db:reset ile sıfırlayın)');
else {
  const pay = await call('POST', `/payments/${due.id}/pay`, { cardId: cards[0].id }, elif);
  check('pay -> requires_3ds', pay.status === 200 && pay.json.status === 'requires_3ds', pay.json);
  check('çift dokunma 409', (await call('POST', `/payments/${due.id}/pay`, { cardId: cards[0].id }, elif)).status === 409);
  check('yanlış 3DS 401', (await call('POST', `/payments/${due.id}/3ds`, { sessionId: pay.json.sessionId, code: '000000' }, elif)).status === 401);
  const ok3 = await call('POST', `/payments/${due.id}/3ds`, { sessionId: pay.json.sessionId, code: '123456' }, elif);
  check('3DS -> paid + dekont no', ok3.json?.status === 'paid' && /^ANH-/.test(ok3.json.receiptNo), ok3.json);
  check('tekrar ödeme 409', (await call('POST', `/payments/${due.id}/pay`, { cardId: cards[0].id }, elif)).status === 409);
}
console.log('Yetki');
const burak = await login('05320000088');
check('başkasının dosyası 403/404', [403, 404].includes((await call('GET', `/leases/${lease}`, undefined, burak)).status));
check('tokensız 401', (await call('GET', '/me')).status === 401);
console.log('Ev sahibi (Mehmet)');
const mehmet = await login('05320000047');
const lh = await call('GET', '/landlord/home', undefined, mehmet);
check('landlord/home 40.500 beklenen', lh.json.expected === 40500, lh.json);
for (const p of ['/properties', '/landlord/collections?month=2026-12', '/landlord/payouts', '/landlord/account', '/landlord/deposits', '/landlord/tickets']) check(`GET ${p}`, (await call('GET', p, undefined, mehmet)).status === 200);
console.log('Danışman (Deniz)');
const deniz = await login('05320000142');
const files = await call('GET', '/agent/files', undefined, deniz);
check('5 dosya, ilki DSY-2026-0142', files.json.length === 5 && files.json[0].fileNo === 'DSY-2026-0142', files.json?.map?.((f: any) => f.fileNo));
const detail = await call('GET', `/agent/files/${files.json[0].id}`, undefined, deniz);
check('dosya detayı 8 adım', detail.json.steps?.length === 8);
const nc = await call('POST', `/agent/files/${files.json[0].id}/complete`, {}, deniz);
check('tüm onaylar yok -> 409 not_ready', nc.status === 409 && nc.json.error.code === 'not_ready' && nc.json.error.missing.length > 0, nc.json);
console.log('Ödeme bağlantısı');
const lk = await call('GET', '/payment-links/demo-link-gecerli');
check('bağlantı geçerli', lk.json.expired === false);
check('süresi dolmuş bağlantı', (await call('GET', '/payment-links/demo-link-suresi-doldu')).json.expired === true);
console.log(`\n${passes} geçti, ${fails} başarısız`);
process.exit(fails ? 1 : 0);
export {};
