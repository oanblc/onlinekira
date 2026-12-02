# Anahtar API sözleşmesi (v1)

Bu belge, `anahtar-api` (Hono + gerçek PostgreSQL) ile `anahtar-app` (Expo) arasındaki sözleşmedir.
Sunucu bunu uygular, mobil uygulama bunu tüketir. Eksik bir uç gerekiyorsa EKLENİR ve bu belge güncellenir; mevcut uçların biçimi değişmez.

## Genel
- Taban: `http://<mac-ip>:4000`. Hepsi JSON. Türkçe hata mesajları: `{ "error": { "code": "...", "message": "Türkçe, kullanıcıya gösterilebilir" } }`.
- Kimlik: `Authorization: Bearer <token>`. Token imzalı (HMAC), 30 gün; `sessions` tablosunda da kayıtlı (logout iptal eder).
- Tutarlar: DB'de kuruş (integer), API'de **TL (number, en çok 2 ondalık)**. Tarihler ISO 8601 (`2026-12-07`, zamanlar `2026-12-02T10:30:00+03:00`).
- Demo saati: `DEMO_TODAY` ortam değişkeni (varsayılan `2026-12-02`). "Bugün" gereken tüm hesaplar bunu kullanır; tasarımdaki veriyle (Aralık 2026) uyum için.
- Roller: `tenant | landlord | agent`. Bir kullanıcının birden çok rolü olabilir (`user.roles`). Yetki: kiracı yalnız kendi dosyalarını, ev sahibi kendi mülklerini, danışman kendi dosyalarını görür; ihlal → 403.
- Sayfalama gerekmez (küçük veri). Listeler dizi döner.
- Sağlık: `GET /health` → `{ ok: true, db: true, today }`.
- Dış servisler (SMS, ödeme/3D Secure, NFC, e-Devlet, push) **adaptör** arkasında; sunum modunda sahte. OTP kodu her zaman `123456`; kod yanıtta `devCode` olarak da döner (yalnız `DEMO=1`).

## Veri modeli (özet; kolon adları snake_case, API camelCase)
users, otp_codes, sessions, cards, properties, leases, payments, payouts, landlord_accounts (IBAN), inventory_items, handovers, handover_photos, tickets, ticket_events, messages, notifications, notification_prefs, rent_increases, agents, agent_files (danışman dosyası: lease'e bağlı, `stage`), file_steps (adım adım ilerleme), approvals (taraf onayları), documents (e-Devlet barkodu vb.), payment_links, support_requests, audit_log.

Durum alanları (sabit kümeler):
- lease.status: `draft | in_review | active | ended`; lease.contractStatus: `none | uploaded | in_review | verified | needs_docs`
- payment.status: `upcoming | due | processing | paid | failed | refunded`
- payout.status: `scheduled | sent | paid`
- ticket.status: `open | in_progress | resolved | closed`
- agentFile.stage: `invited | terms | handover | draft | egov | done`
- approval.status: `pending | approved | rejected`

## Uçlar

### Kimlik
- `POST /auth/otp/request` `{ phone }` → `{ ok, devCode? }`  (telefon `05xx...` 11 hane; geçersiz → 400)
- `POST /auth/otp/verify` `{ phone, code, name?, role? }` → `{ token, user, isNew }` (yanlış kod → 401 `otp_invalid`; 5 yanlış denemede 429 `otp_locked`). Yeni telefon ise kullanıcı oluşturulur (role verilmezse `tenant`).
- `POST /auth/logout` → `{ ok }`
- `GET /me` → `User` · `PATCH /me` `{ name?, email?, appLock?, biometric? }`
- `POST /me/roles` `{ role }` rol ekle (ev sahibi/kiracı olarak devam et) → `User`
- `POST /me/identity` `{ method: 'nfc'|'manual', tcMasked?, birthYear? }` → `{ verified: true }` (NFC sahte adaptör)
- `DELETE /me` hesabı siler (anonimleştirir) → `{ ok }`
- `GET /me/export` kişisel veri dökümü (JSON) · `GET/PUT /me/notification-prefs` `{ rentReminders, payments, tickets, messages, marketing }` (bool)
- `User` = `{ id, name, initials, phone, phoneMasked, email?, roles[], verified, tcMasked?, appLock, biometric, createdAt }`

### Kartlar (kiracı)
- `GET /cards` → `[{ id, last4, exp, brand, isDefault }]` · `POST /cards` `{ number, exp, holder }` (yalnız son 4 saklanır; `…0000` ile biten numara sonra ödemede reddedilir) · `PATCH /cards/:id` `{ isDefault }` · `DELETE /cards/:id`

### Kiracı
- `GET /tenant/home` → `{ lease: LeaseSummary|null, nextPayment: Payment|null, daysLeft, recentPayments: Payment[], deposit: {...}, landlordName, agent: AgentCard|null, unreadNotifications }`
- `GET /leases` (rolüne göre kendi kiralamaları) → `LeaseSummary[]`
- `GET /leases/:id` → `Lease` (`{ id, property: Property, tenant: PersonBrief, landlord: PersonBrief, agent: AgentCard|null, rent, feeRate, fee, tax, total, payDay, startDate, endDate, status, contractStatus, deposit: { amount, status, receivedAt? }, term }`)
- `GET /leases/:id/payments` → `Payment[]` (geçmiş+gelecek, en yeni üstte) · `GET /payments/:id` → `Payment` (+`receipt` alanı ödendiyse)
- `Payment` = `{ id, leaseId, period('2026-12'), periodLabel('Aralık 2026'), rent, fee, tax, total, dueDate, status, paidAt?, cardLast4?, receiptNo?, refundedAt?, refundNote? }`
- `POST /payments/:id/pay` `{ cardId }` → `{ status: 'requires_3ds', sessionId, bank: 'Banka adı', amount }` (reddedilen kart → 402 `card_declined`; zaten ödenmişse 409)
- `POST /payments/:id/3ds` `{ sessionId, code }` (`123456`) → `Payment` (`paid`, dekont no üretilir, ev sahibi için `payout` planlanır, bildirimler oluşur). Yanlış kod → 401 `three_ds_failed` (ödeme `failed` olmaz, tekrar denenebilir).
- `GET /payments/:id/receipt` → `{ receiptNo, paidAt, amount, rent, fee, tax, cardLast4, landlordName, address, payoutDueBy }`
- `POST /payment-links/:token/…` — M70 uygulamasız ödeme: `GET /payment-links/:token` → `{ payment, landlordFirstName, address, expired }`; `POST /payment-links/:token/pay` `{ card }` aynı 3DS akışı (`/3ds` ucu ortak).
- `GET /leases/:id/contract` → `{ status, version, pages[], verifiedAt?, summary: [{label,value}] }`
- `GET /leases/:id/deposit` → `{ amount, status, receivedAt, receiptPhotoUrl?, history[] }`
- `GET /leases/:id/inventory` → `Item[]` `{ id, name, detail, status, image, notes?, photos[] }` · `GET /inventory/:id`
- `GET /leases/:id/handover` → `{ id, status, rooms: [{ name, photos[], note, condition }], meters: [{ kind, value }], signedByTenant, signedByLandlord, date }` · `POST /handover/:id/approve` (kendi tarafı onaylar)
- `GET /leases/:id/handover/compare` → hasar karşılaştırma (giriş/çıkış fotoları) `[{ room, before, after, note }]`
- `GET/POST /leases/:id/tickets` · `GET /tickets/:id` (+`events[]`) · `POST /tickets/:id/events` `{ body }` · `PATCH /tickets/:id` `{ status }` (ev sahibi/danışman). Ticket = `{ id, title, description, category, status, createdAt, createdBy, photos[] }`.
- `GET /leases/:id/messages` · `POST /leases/:id/messages` `{ body }` → Message `{ id, senderId, senderName, mine, body, createdAt }`
- `GET /leases/:id/rent-increase` → `{ current, proposed?, effective?, legalCap, status }` · `POST /leases/:id/rent-increase` (ev sahibi önerir) `{ proposed, effective }` · `POST /rent-increases/:id/respond` `{ accept }`
- `GET /leases/:id/timeline` → dosya ilerleme çizelgesi `[{ key, title, done, at?, current? }]` (M80)

### Ev sahibi
- `GET /landlord/home` → `{ month:'Aralık 2026', expected, paid, pending, properties: [{ id, title, tenantName, amount, status:'paid'|'on_the_way'|'waiting', dueLabel }], lastThreeMonthsPayout, attention: [{ kind, propertyId, text }] }`
- `GET /properties` · `POST /properties` `{ address, district, type, rent, deposit, payDay, floor?, rooms? }` · `GET /properties/:id` (+ aktif lease, ödeme durumu, kiracı) · `PATCH /properties/:id`
- `POST /properties/:id/invite` `{ name, phone }` → `{ inviteCode, link }` (kiracı daveti, M46) · `GET /invites/:code` (M15/M68 karşılama: `{ landlordFirstName, address, rent, valid }`) · `POST /invites/:code/accept` (kiracı kendini lease'e bağlar)
- `POST /properties/:id/contract` `{ fileName, pages }` sözleşme yükle (sahte depolama; `files` kaydı) → `{ contractStatus:'uploaded' }` · `GET /properties/:id/contract-status` (M48: adım adım) 
- `GET/PUT /landlord/account` `{ holder, iban }` IBAN doğrulama (TR + mod 97 kontrolü, `ibanMasked`, `verified`) 
- `GET /landlord/collections?month=2026-12` (M50 tahsilat) · `GET /landlord/payouts` (M51; Payout = `{ id, amount, status, period, property, sentAt?, dueBy, ibanMasked }`)
- `GET /landlord/deposits` · `GET /landlord/inventory/:propertyId` · `POST /landlord/inventory/:propertyId` ekle · `PATCH /inventory/:id`
- `GET /landlord/tickets` (M56 kiracı talepleri) · aynı `PATCH /tickets/:id`

### Bildirim / destek (tüm roller)
- `GET /notifications` · `POST /notifications/:id/read` · `POST /notifications/read-all`  (Notification = `{ id, title, body, kind, read, createdAt, link? }`; `link` ekran kodu, örn. `M26`)
- `POST /support` `{ subject, message, category? }` → `{ id, ticketNo }` · `GET /support/faq` → `[{ q, a, category }]`
- `POST /devices` `{ platform, pushToken? }` push kaydı (sahte)

### Danışman
- `POST /agent/apply` `{ office, license, city }` (A01) · `GET /agent/application` (A02: `{ status:'in_review'|'approved'|'rejected', steps[] }`); demo: başvuru ~hemen onaylanır (`POST /agent/application/demo-approve` yalnız DEMO).
- `GET /agent/home` → `{ agent: AgentCard, stats: { open, awaiting, completedThisMonth }, today: [...], files: FileSummary[] }`
- `GET /agent/files?stage=` · `POST /agent/files` `{ property: {address,district,type,floor,rooms}, terms: { rent, deposit, startDate, endDate, payDay }, landlord: {name, phone}, tenant: {name, phone} }` (A05-A07; davet kodları üretir, her iki tarafa bildirim) → `AgentFile`
- `GET /agent/files/:id` → `{ id, fileNo('DSY-2026-0142'), stage, lease: Lease, steps: [{key,title,status,at?}], approvals: [{ party, step, status, at? }] }`
- A09–A11 teslim: `GET /agent/files/:id/handover` · `PUT /agent/files/:id/handover/rooms/:roomKey` `{ condition, note }` · `POST /agent/files/:id/handover/rooms/:roomKey/photos` `{ imageBase64? | demoImage }` (konum/zaman damgası sunucuda eklenir) · `PUT /agent/files/:id/handover/meters` `[{kind,value}]` · `POST /agent/files/:id/handover/inventory` `[{name,detail,status}]`
- A12: `POST /agent/files/:id/deposit-receipt` `{ amount, method, reference }` → depozito `received`
- A13: `GET /agent/files/:id/handover/summary` · `POST /agent/files/:id/handover/finish` (tutanak iki tarafa onaya gider; bildirim)
- A14: `GET /agent/files/:id/contract-draft` · `POST /agent/files/:id/contract-draft` `{ clauses?, notes? }` (taslak iki tarafa gider)
- A15: `POST /agent/files/:id/egov` `{ barcode }` (e-Devlet barkodu; sahte doğrulama: 16+ hane) → belge kaydı
- A16: `POST /agent/files/:id/complete` (tüm onaylar tamam şartı; değilse 409 `not_ready`+eksik liste)
- `GET /agent/notifications` (= `/notifications`) · `GET /agent/card` (M79 anlaşmalı danışman kartı: `{ name, office, licenseMasked, rating?, fileCount }`)

### Taraf onayları (M71–M78)
- `GET /approvals/mine` → bekleyen onaylar `[{ id, fileId, step:'terms'|'handover'|'draft', party, status, title, summary, createdAt }]`
- `GET /approvals/:id` → ayrıntı (şartlar / tutanak özeti / taslak metin)
- `POST /approvals/:id/approve` `{ code? }` (kısa kod M72/M73: kullanıcının telefonuna giden 6 haneli kod, sahte `123456`) → `{ status }`; `POST /approvals/:id/reject` `{ reason }` (danışmana bildirim + dosya `needs_changes`)
- `POST /files/:fileId/egov-barcode` `{ barcode }` (M78 kiracı/ev sahibi barkod yükler)

### Yönetim (iç, sunum için asgari)
- `GET /admin/overview` `x-admin-key` başlığıyla: sayılar (kullanıcı, dosya, ödeme, bekleyen inceleme). `POST /admin/leases/:id/verify-contract` sözleşmeyi doğrulandı yapar (M48 ilerlemesi için demo).

## Test/Seed
`npm run seed` demo veriyi yükler (idempotent sıfırlar). Demo kullanıcılar (OTP `123456`):

| Rol | Ad | Telefon |
|---|---|---|
| Kiracı (+ev sahibi rolü) | Elif Kaya | 05320000021 |
| Ev sahibi | Mehmet Yılmaz | 05320000047 |
| Danışman | Deniz Aksoy (Aksoy Gayrimenkul Danışmanlık, lisans 34-0142) | 05320000142 |
| Kiracı 2 (Caferağa) | Burak Arslan | 05320000088 |
| Yeni kullanıcı | (kayıt akışı için serbest numara) | 05320009999 |

Seed içeriği (tasarım verisiyle birebir): Moda Cad. 24/6 Kadıköy kirası 18.000 ₺ (hizmet bedeli %3 = 540, vergi %20 = 108, toplam 18.648), ödeme günü 7, depozito 36.000, dönem 1 Mart 2026 – 28 Şubat 2027; Mart–Kasım ödenmiş (Ekim'de mükerrer çekim + iade), Aralık ödenecek; ev sahibi Mehmet'in 2. mülkü Caferağa Mah. 12/3 (Burak Arslan, 22.500 ₺, Aralık "yolda"); Caferağa sözleşmesi `needs_docs`... (Moda için `needs_docs` ev sahibi anasayfa uyarısı: "Moda Cad. 24/6 için ek belge istendi" — seed buna uysun: Moda sözleşmesi `needs_docs`, ama kiracı tarafı doğrulanmış görünsün: lease.contractStatus=`verified`, mülk için ek belge isteği `attention` listesinde). Demirbaş: kombi, klima, buzdolabı, çamaşır makinesi, mutfak dolabı (hafif iz), anahtar takımı. 2 arıza talebi, birkaç mesaj, ~8 bildirim. Danışman Deniz'in dosyası `DSY-2026-0142` (Moda, `done`) + devam eden 2 dosya (`handover`, `terms`) + onay bekleyen `approvals`. Her rol için dolu, her rol için ayrıca "boş durum" test kullanıcısı (yeni kayıt).

---

# v1.1 · Uygulama notları ve eklemeler (sunucu bu haliyle çalışıyor)

Yukarıdaki hiçbir uç/şekil değişmedi; aşağıdakiler EKLEMELER ve belirsiz yerlerin kesinleştirilmesidir.

## Genel kurallar
- Hata gövdesi: `{ error: { code, message, ...ekstra } }`. Ekstra alanlar: `not_ready` → `missing: string[]`; `invite_mismatch` → `question`; `above_legal_cap` → `legalCap`.
- Sık kodlar: `unauthorized` 401, `forbidden` 403 (rol ya da sahiplik), `not_found` 404, `invalid_id` 400 (uuid değil), `validation_error` 400, `otp_invalid` 401, `otp_locked` 429 (5 yanlış deneme, 15 dk), `card_declined` 402, `already_paid` 409, `payment_in_progress` 409 (aynı ödeme için bekleyen 3DS oturumu varken tekrar `pay`; oturum 10 dk sonra düşer), `three_ds_failed` 401, `three_ds_locked` 429 (5 yanlış 3DS), `session_expired` 409, `link_expired` 410, `invite_invalid` 410, `invalid_iban` 422, `iban_holder_mismatch` 422, `above_legal_cap` 422, `deposit_mismatch` 422, `invalid_barcode` 422, `wrong_stage` 409, `not_ready` 409.
- Başkasının kaynağı: kira dosyasına taraf değilse **403**, kayıt yoksa 404.
- Oturumsuz uçlar: `/health`, `/auth/otp/*`, `/support/faq`, `GET /invites/:code`, `POST /invites/:code/reject`, `GET /payment-links/:token`, `POST /payment-links/:token/pay`, `POST /payments/:id/3ds` (oturumu başlatan kullanıcı ya da bağlantı token'ı ile), `/admin/*` (`x-admin-key: demo-admin`).
- **Görsel referansı** (`image`, `photos[]`, `receiptPhotoUrl`, `before/after`): iki biçimden biri. (1) Tasarım görseli dosya adı (`A1_kombi.jpg`, `B_salon.jpg`, uzantılı, `/` içermez) → mobil `assets.ts` içinden çözer. (2) `/files/<uuid>` → `Authorization` başlığıyla `GET` edilir (yalnız dosyanın kira dosyasındaki taraflar). Yüklerken `imageBase64` (düz base64 ya da `data:image/jpeg;base64,...`, en çok 8 MB) **ya da** `demoImage` (dosya adı) gönderilir.
- Teslim fotoğrafı nesnesi: `{ id, image, takenAt, location?: {lat,lng}, note? }` (zaman damgası sunucuda eklenir, konum istekte `lat`,`lng` ile gelir). Arıza/demirbaş `photos` ise düz `string[]` (görsel referansı).
- `Payment` ek alanları: `kind` (`rent|duplicate`; Ekim mükerrer çekim `duplicate`+`refunded`), `daysLeft`, `overdue` (açık ödemelerde). `upcoming` olan ve vadesine ≤10 gün kalan ödeme `due` olarak döner.
- Para: TL number. `landlord/payouts` kira bedelinin **tamamı**dır (hizmet bedeli kiracıdan alınır).
- `DEMO_TODAY` (varsayılan 2026-12-02): tüm "bugün" hesapları ve sunucu tarafı zaman damgaları bu günü + gerçek saati kullanır (`paidAt: 2026-12-02T14:07:31+03:00`).

## Kesinleştirmeler
- `POST /auth/otp/verify` `role`: `tenant|landlord`. `/me/roles` yalnızca `tenant|landlord`; `agent` rolü `POST /agent/apply` ile gelir.
- `DELETE /me`: aktif/incelemedeki kira varsa 409 `active_lease`.
- `POST /payments/:id/pay`: yalnız kiracı; kart kiracının olmalı. Reddedilen kartta ödeme `failed` olur ve yeniden denenebilir.
- `POST /payments/:id/3ds`: başarıda `Payment` (+ `receiptNo` `ANH-<son4>-<sıra>`). Payout `scheduled`, `dueBy = bugün + 3 iş günü` (cumartesi/pazar atlanır; resmi tatiller dahil değil). Kiracıya (link `M26`) ve ev sahibine (link `M50`) bildirim.
- `GET /payments/:id`: ödenmişse `receipt` gömülü gelir. `receipt` = `{ receiptNo, paidAt, period, periodLabel, amount, rent, fee, tax, cardLast4, landlordName, address, district, payoutDueBy, payout:{status,dueBy,sentAt}, steps:[{title,desc,state}] }`.
- `GET /payment-links/:token` → `{ payment, landlordFirstName, address, expired, paid, expiresAt }`. Süresi dolmuşsa `POST …/pay` 410. Bağlantı ödemesinde 3DS `sessionId` ile `POST /payments/:id/3ds` oturumsuz çağrılır.
- `GET /leases/:id/handover` giriş tutanağı yoksa `null`. `rooms[].key`: `salon|mutfak|yatak-odasi|banyo|sayaclar`. `condition`: `ok|note`.
- `GET /leases/:id/handover/compare` → `[{ room, roomKey, before, after, beforeDate, afterDate, note }]`.
- `Ticket` ek alanları: `leaseId, statusLabel ('Açık'|'Yanıt bekliyor'|'İşlemde'|'Çözüldü'|'Kapandı'), createdByName, address, tenantName`. `GET /tickets/:id` ek: `events[] {id,kind,title,body,at,byName,mine}`, `timeline[] {key,title,desc,at,state:'done'|'current'}`, `replies[]` (yalnız yorumlar). `POST /leases/:id/tickets` gövdesi `{ title, description?, category?, demoImage|imageBase64? }`. `PATCH /tickets/:id` `{ status?, scheduledAt?, scheduledNote? }` (servis planı olay üretir). Ev sahibi/danışman talebi ilk açtığında `Ev sahibi gördü` olayı otomatik eklenir.
- `Message` + `thread`. `GET/POST /leases/:id/messages?thread=party|support` (varsayılan `party`; `support` = Anahtar Destek, `senderId: null`). Karşı tarafın mesajları okunurken okundu işaretlenir.
- `GET /leases/:id/rent-increase` → `{ id, current, proposed, effective, legalCap (TL üst sınır), legalCapPercent, status: 'none'|'proposed'|'accepted'|'rejected', percent }`. Yasal tavan `LEGAL_CAP_PERCENT` (varsayılan **%28**, varsayım) ile hesaplanır; aşan öneri 422. Kabul edilirse vadesi gelecek ödemeler yeni tutarla yeniden hesaplanır. `respond` gövdesi `{ accept, note? }`.
- `PUT /landlord/account` yanıtı `{ holder, ibanMasked, verified, pending: {ibanMasked, holder, requestedAt, verifyBy}|null }`. İlk IBAN hemen doğrulanır; **değişiklik** `pending` olur (doğrulama 2 iş günü; bu sürede eski IBAN geçerli). Hesap sahibi adı kullanıcının kayıtlı adıyla eşleşmezse 422. Demo: `POST /landlord/account/demo-verify` bekleyeni geçerli yapar.
- `GET /landlord/home` ek alanlar: `period, progress, payoutRangeLabel`, `properties[].district`, `attention[] {kind:'needs_docs'|'ticket'|'increase', propertyId, text, link}`.
- `GET /landlord/collections?month=YYYY-MM` → `{ month, monthLabel, expected, paid, pending, progress, prev, next, items:[{ paymentId, propertyId, title, tenantName, amount, status:'paid'|'on_the_way'|'waiting', overdue, dueLabel, desc, paidAt, payoutDueBy, sentAt }] }`. `desc` hazır Türkçe satır metnidir (M50).
- `GET /landlord/payouts` → `Payout[]` (`+ label 'Yolda'|'Aktarıldı', periodLabel, propertyId, desc`); özet kartı için `GET /landlord/payouts/summary` → `{ amount, rangeLabel, propertyCount, ibanMasked }`.
- `GET /properties` öğesi = `Property + { tenant, tenantName, leaseId, leaseStatus, contractStatus, badge:{label,tone}, rentLabel }`. `Property` = `{ id, address (Moda Cad. 24/6), district, fullAddress, type, rent, deposit, payDay, floor, rooms, image }`.
- `GET /properties/:id` ek: `paymentHistory[] {paymentId,period,periodLabel,amount,desc}`, `currentPayment`, `docsRequested`. `GET /properties/:id/contract-status` → `{ status, label, fileName, pages, version, steps[], docsRequested, reason?, requested?, requestedHint? }`.
- Mülk ekle: `rent`/`deposit` TL, `payDay` 1-31.
- `GET /agent/home` ek: `awaiting[] {fileId,fileNo,address,party,step,text}` (A03 bekleyen onaylar), `today[]`, `agent`. `FileSummary` = `{ id, fileNo, stage, stageLabel, n (1-8), total:8, needsChanges, address, district, tenantName, landlordName, parties, awaitingApproval, pendingParties, createdAt }`.
- `GET /agent/files/:id` ek: `invites[] {role,code,status,link}`, `n`, `stageLabel`. Adımlar: `draft, invited, terms, handover, contract, egov, review, done` (A08'in 8 adımı).
- Aşamalar: `invited` (iki taraf daveti/şart onayı) → `terms` → `handover` → `draft` → `egov` → `done`. İki taraf şartları onaylayınca `handover`; tutanak iki onayla `draft`; taslak iki onayla `egov`; barkod yüklenince `review` adımı güncel olur; `complete` ile `done`.
- `POST /agent/files/:id/handover/finish`: odaların her birinde ≥1 fotoğraf, sayaç girilmiş, depozito dekontu girilmiş olmalı; değilse 409 `not_ready` + `missing[]`. Reddedilen tutanak `needs_changes` olur; danışman düzeltip tekrar `finish` eder.
- Eklenen danışman uçları: `GET /agent/profile`, `POST /agent/files/:id/terms/resend` (reddedilen şartları yeniden onaya gönder).
- `POST /agent/files/:id/deposit-receipt` `{ amount, method, reference, demoImage|imageBase64? }`: tutar dosyadaki depozitoyla eşit olmalı, yoksa 422.
- `GET /agent/files/:id/handover` → `{ id,status,date,fileNo,address,rooms[],meters[],keysCount,signedByTenant,signedByLandlord,checklist:[{key,title,desc,photoCount,status:'done'|'now'|'todo'}],progress:{done,total},inventory[],deposit }` (A09). `…/handover/summary` → `{ rooms[],roomCount,photoCount,meters,inventory,deposit,ready,missing[] }` (A13).
- `POST /agent/files/:id/complete`: eksikler `409 not_ready` + `missing[]` (ör. "Kiracı şartları onaylamadı"). Başarıda kira `active`, `contractStatus: verified`, **ödeme takvimi üretilir**, taraflara bildirim.
- `Approval` listesi: `GET /approvals/mine` → `[{ id, fileId, fileNo, step, party, status, title, summary, address, createdAt }]`. `GET /approvals/:id` ek: `detail` (şartlar için `rows:[{label,value}]`; tutanak için `rooms,meters,deposit`; taslak için `clauses,notes`), `otherParty`, `phoneMasked`, `codeHint`. `approve` gövdesindeki `code` verilirse `123456` olmalı (`APPROVAL_CODE_REQUIRED=1` ile zorunlu olur). Reddetme dosyayı `needsChanges: true` yapar ve danışmana bildirim gider.
- `POST /handover/:id/approve` (kiracı/ev sahibi): danışman dosyasında bekleyen tutanak onayını verir; iki taraf onaylayınca dosya `draft` aşamasına geçer.
- `POST /files/:fileId/egov-barcode` (M78): yalnız dosyanın kiracı/ev sahibi; `egov` aşamasında.

## Davetler
- `GET /invites/:code` → `{ code, valid, reason?: 'expired'|'cancelled'|'accepted', role, landlordFirstName, inviterName, address, district, rent, invitedPhoneMasked, sentAt, validDays, expiresAt, agent?: {name,office,fileNo}, terms? }`.
- `POST /invites/:code/accept` (oturumlu) `{ district? }`: davet başka numaraya gitmişse `403 invite_mismatch` + `question`; doğru `district` cevabıyla (E30) kabul edilir. Geçersiz/süresi dolmuş: `410 invite_invalid`. Kiracı kabulünde kira kaydı yoksa taslak kira oluşur.
- `POST /invites/:code/reject` (E43 "bu davet bana ait değil"): daveti iptal eder, daveti gönderene bildirim.
- `POST /properties/:id/invite` yanıtı `{ inviteCode, link }`; mülkte kiracı varsa 409 `property_occupied`.

## Diğer eklenen uçlar
`GET /leases/:id/file-summary` (M28 liste: sözleşme/dekont/depozito/demirbaş) · `GET /conversations` (M38 sohbet listesi: `{id,leaseId,thread,kind:'person'|'support',name,initials,property,last,lastAt,unread}`) · `POST /inventory/:id/notes` (M32 not/itiraz) · `GET /inventory/:id` (+`tenantNotes`) · `DELETE /inventory/:id` · `POST /payments/:id/link` (ödeme bağlantısı üret, token + `expiresAt`) · `GET /landlord/payouts/:id/receipt` · `POST /admin/payouts/run`, `POST /admin/agents/:userId/approve`, `POST /admin/leases/:id/request-docs`.

## Dosya modeli (F0)
Rol kişiye değil dosyaya (kira kaydı) bağlıdır. Ayrıntılı vaka listesi ve plan ayrı belgede tutulur.
- **Üyelik:** `file_members(lease_id, user_id, role, phone, name, identity_status, claimed_*, joined_at, left_at)`. `leases.landlord_id/tenant_id/agent_id` değişince bir veritabanı tetikleyicisi üyeliği eşler (eski üye `left_at` alır). Bir dosyada bir rol bir kişidir ve bir kişi aynı dosyada iki rolde olamaz (K3). Dosya erişimi `leaseFor` üzerinden üyelikten okunur (G3, G4).
- **Kimlik alanları (users):** `tc_hash`, `tc_last4`, `nationality`, `doc_no_last4`. `tc_hash` tekildir: bir kimlik bir hesaba bağlıdır (K10). Doğrulama akışı F1'de.
- **Mülk anahtarı:** `properties.property_key` = normalleştirilmiş adres + ilçe (Türkçe harfler sadeleşir, harf ve rakam dışı atılır). `leases_open_property` kısmi tekil indeks: kapalı olmayan dosya başına tek mülk (D1, D2). `POST /agent/files` çakışmada 409 `duplicate_file` döner ve diğer dosyanın sahibini söylemez.
- **Dosya durumu (`leases.file_state`):** `preparing`, `awaiting`, `active`, `ending`, `closed`, `suspended`, `identity_mismatch`. `leases.status` değişince eşlenir; askı, kimlik uyuşmazlığı ve bitiş süreci korunur. İzin verilen geçişler `services/filemodel.ts` içinde; kapalı dosya yeniden açılmaz (409 `invalid_transition`).
- **Şart sürümleri:** `terms_versions(lease_id, version, terms, reason, created_by)`. Dosya açılışında, kira artışı kabulünde ve kiracı kabulünde `snapshotTerms` çağrılır; değişmemişse yeni sürüm açılmaz.
- **İşlem günlüğü:** `file_events(lease_id, actor_id, kind, data)`: `file_created`, `terms_version`, `member_joined`, `member_left`, `state_changed`.
- `GET /leases/:id/events` `{ state, stateLabel, events:[{id, kind, label, actor, at}] }` · `GET /leases/:id/terms-versions` `[{version, reason, by, at, terms}]` (dosyanın her üyesi okur, üye olmayan 403).
- **Sistem ayarları (yönetim):** `GET /admin/settings` · `PUT /admin/settings/:key {value}` (değişiklikler `settings_log`ta). Anahtarlar: `fee_rate` 0.03, `tax_rate` 0.2, `agent_share_rate` 0.5 (yer tutucu, belirlenecek), `commercial_vat_rate` 0.2, `commercial_withholding_rate` 0.2. Yeni oran yeni dosyaları etkiler; dosya açılırken `leases.fee_rate` ve `leases.agent_share_rate` dosyaya kilitlenir.
- `POST /admin/leases/:id/state {to, reason}`: yönetimin durum geçişi (askıya alma gibi); günlüğe gerekçesiyle yazılır.
- Migrasyon 003 mevcut veride aynı mülke ait iki açık dosya varsa çalışmaz. `npm run db:reset` artık eski veriye migrasyon uygulamadan önce siler.

## Kimlik doğrulama: çip (NFC) (F1a)
Taraflar kimliklerini kartı okutarak doğrular; emlakçı kimlik numarası girmez, yalnız ad ve telefon yazar. Kimlik çipten gelir ve ad, emlakçının yazdığıyla karşılaştırılır.
- `POST /me/identity/nfc` `{ dg1, sod }` (base64): telefon çipten ham DG1 (MRZ) ve EF.SOD'u gönderir, doğrulama sunucuda yapılır. Kontroller sırayla: MRZ kontrol haneleri, TC kimlik sağlaması, SOD içindeki özet = DG1 özeti, SOD imzası (belge imzalayıcı sertifikası), imzalayıcı sertifikasının `CSCA_DIR` (varsayılan `data/csca`) altındaki devlet kök sertifikalarından birine bağlanması, kartın geçerliliği ve yaş (18+). Hata: `422 identity_invalid` + `reason`: `dg1_invalid`, `mrz_check`, `not_turkish_id`, `tc_invalid`, `sod_invalid`, `sod_signature`, `dg_hash`, `issuer_untrusted`, `csca_missing`, `expired`, `minor`. Kök sertifika tanımlı değilse hiçbir kart kabul edilmez.
- `POST /me/identity/demo` `{ tcNo, givenNames, surname, birthDate }`: yalnız `DEMO=1` iken; simülatörde NFC olmadığı için çipi taklit eder, imza kontrolü yoktur.
- `GET /me/identity` `{ verified, method, tcMasked, birthYear, name, files:[{leaseId, address, role, status, method, reason}] }`: bekleyen dosya üyeliklerini değerlendirir. Durum: `pending`, `verified`, `mismatch`, `disowned`.
- Eşleştirme: çipteki ad (MRZ, harf sadeleştirilmiş) ile dosyadaki ad karşılaştırılır; bir taraf diğerinin alt kümesi ve en az iki ortak sözcük gerekir. Uyuşmazlıkta üye `mismatch`, dosya `identity_mismatch` olur, danışmana bildirim gider. Uyuşmazlık giderilince dosya önceki durumuna döner.
- Bir kimlik bir hesaba bağlıdır: `tc_hash` HMAC ile saklanır, tekildir. Başka hesapta kayıtlı kimlik: `409 identity_taken`; hesapta başka kimlik varsa `409 identity_conflict`.
- `POST /leases/:id/disown` ("bu ben değilim"): üye `disowned`, dosya `identity_mismatch`, danışmana bildirim. Doğrulanmış taraf için `409 already_verified`.
- Danışman: `GET /agent/files/:id/identity` (taraf kimlik durumları) · `POST /agent/files/:id/identity-manual {party, note}` çipsiz belgeler için (eski kimlik, yabancı uyruk): elle doğrulandı işareti dosya geçmişinde görünür. `disowned` taraf için `409 identity_disowned`.
- `leaseFor`: `mismatch`/`disowned` üye her zaman `403 identity_blocked`; kimlik kapısı açıkken `pending` üye `403 identity_required`.
- **Kimlik kapısı (`identity_gate`, ayar, varsayılan 0):** 1 iken dosyası veya daveti olmayan numara hesap açamaz (`403 no_file`; danışman başvurusu için `intent: 'agent'` ile ayrı kapı), kimliği doğrulanmayan taraf dosya ve onayları göremez, eski `POST /me/identity` kapanır. Mobil ekranlar hazır olana kadar 0 kalır.
- Sınırlar: yalnız pasif doğrulama yapılır (Active Authentication yok), yani çipten kopyalanmış veri tekrar oynatılabilir. Gerçek kartla MRZ biçimi (TC numarası isteğe bağlı alan 1'de) ve devlet kök sertifikaları doğrulanmalıdır. Diğer rotalar (`tenant.ts` gibi) hâlâ `leaseFor` yerine doğrudan sütun karşılaştırır; kapı bunlara F4'te yayılacak.

## Danışman işlemleri (F2)
- `GET /agent/files` ve `GET /agent/home` dosya özetleri `fileState` ve **`waitingOn`** döner: kimlik doğrulama (kimliğini okutmadı, uyuşmuyor, "bu ben değilim") ve bekleyen onaylar tek listede: `[{party, what: 'identity'|'terms'|'handover'|'draft', text}]`.
- `POST /agent/files/:id/party {party, name, phone}`: tarafın numarasını veya adını düzeltir (K6, K7). Numara değişirse: yeni kişi bulunur veya açılır, eski kişi dosyadan çıkar (erişimi anında kesilir, "Dosyadan çıkarıldınız" bildirimi), bekleyen onaylar ve davet yeni numaraya geçer (eski davet iptal), yeni kişi kimlik doğrulaması bekler; kişi kimliğini daha önce doğrulamışsa ad eşleşince kendiliğinden doğrulanır. Dosya kimlik uyuşmazlığındaysa engel kalmadığında önceki durumuna döner. Ev sahibi değişimi bekleyen aktarım varken `409 payouts_pending`; kapalı dosyada `409 file_closed`. Mülk sahibi (`properties.owner_id`) güncellenir.
- `POST /agent/files/:id/transfer {toPhone}` ve `POST /admin/files/:id/transfer {toPhone}` (D3): dosyayı başka onaylı danışmana devreder; eski danışmanın erişimi kesilir, taraflara ve iki danışmana bildirim gider. `400 not_agent`, `400 same_agent`.
- Ev sahibi için SMS onayı (öneri) henüz uygulanmadı.

## Onay akışı ve günlük işler (F3)
- `PUT /agent/files/:id/terms {rent?, deposit?, startDate?, endDate?, payDay?, increase?}`: şartları düzeltir. Değişen şart yeni sürüm olur, **tüm adımların onayı sıfırlanır** (tutanak ve taslak dahil), dosya "şartlar" adımına döner, iki taraf yeniden onaya çağrılır. Hiçbir şey değişmediyse `{changed:false}`. Aktif kirada `409 active_lease`, kapalı dosyada `409 file_closed`, kaydedilmiş depozito tutarı değiştirilemez (`deposit_received`). Hizmet bedeli dosyaya kilitli orandan hesaplanır.
- `POST /agent/files/:id/approvals/resend`: bekleyen onaylar yeniden gönderilir, 7 günlük süre yeniden başlar.
- `POST /admin/jobs/daily {date?}`: günlük işleri çalıştırır (demo dışında sunucu 6 saatte bir kendisi çalıştırır; yinelenen çağrı çift bildirim üretmez): onay hatırlatması (2., 4., 6. gün taraflara; 7. günde "süre doldu" danışmana), ödeme hatırlatması, bitiş bildirimi, silme talebi anonimleştirmesi.

## Para yolu (F5)
- **Ödeme hatırlatması:** vadeden 3 gün önce, vade günü, +1 ve +3. gün kiracıya; +1'de ev sahibine ve danışmana gecikme bilgisi. `GET /agent/overdue` gecikmiş ödemeleri listeler.
- **Resmi tatiller:** `holidays` tablosu; `addBusinessDays` hafta sonu ve tatilleri atlar. Sabit tatiller 2026-2028, dini bayramlar 2026-2027 yüklü (Diyanet takvimine göre doğrulanmalı). `GET/POST/DELETE /admin/holidays`.
- **Danışman kazancı:** ödeme alınınca hizmet bedeli × `agent_share_rate` (dosyaya kilitli) `agent_earnings`e yazılır; iade (`POST /admin/payments/:id/refund`, aktarım gönderilmemişse) payı geri düşer; devirde pay ödemenin yapıldığı danışmanda kalır. `GET /agent/earnings`, `GET/PUT /agent/iban` (hesap sahibi ad veya şirket unvanıyla eşleşmeli; vergi no/dairesi), `POST /admin/earnings/run` IBAN'ı olan danışmanlara öder.
- **Ev sahibi IBAN'ı:** danışman `POST /agent/files/:id/landlord-iban {holder, iban}` girebilir (hesap sahibi ev sahibiyle eşleşmeli); ev sahibi `POST /landlord/account/confirm {code}` ile onaylayana kadar aktarım bekler (`admin/payouts/run` doğrulanmamış hesabı atlar, ev sahibi listesinde "IBAN onayı bekleniyor").
- **Aktarım hatası:** `POST /admin/payouts/:id/fail {reason}`; ev sahibine IBAN düzeltme çağrısı gider, IBAN doğrulanınca aktarım yeniden planlanır.
- **Depozito sistemden:** `POST /leases/:id/deposit/payment` (kiracı) `kind:'deposit'` ödeme açar; hizmet bedeli uygulanır, tutar ev sahibine iletilir (`payouts.kind='deposit'`), sistem tutmaz; `deposit_status='received'` olur.
- **Yaşam döngüsü:** bitişe 60 gün kala `ending`; `POST /agent/files/:id/extend {endDate}` yeni dönemler açar; `POST /agent/files/:id/terminate {endDate, reason}` fesih önerir, taraflar `POST /leases/:id/termination/approve|reject` ile yanıtlar (iki onayda kalan ödemeler kapanır; ceza/bedeli sistem hesaplamaz); `POST /agent/files/:id/deposit-refund {note}`; `POST /agent/files/:id/close` (bitiş geçmiş, ödenmemiş dönem ve bekleyen aktarım yok, depozito iadesi kayıtlı).
- Ev sahibi değişimi (`/party`) bekleyen aktarım varken engellenir.

## Gizlilik ve yönetim (F6)
- Kimlik numarası AES-256-GCM ile şifreli saklanır (`users.tc_enc`); `GET /leases/:id/parties` dosyanın üyelerine tam numarayı döner, dosya kapanıp 90 gün geçince maskeler (`tcHidden`). Danışman için kapanıştan 90 gün sonra dosya arşivdir: `403 archived`, yalnız işlem günlüğü ve şart sürümleri okunur.
- `DELETE /me`: açık dosya varsa `202 {scheduled:true}` ile talep kaydedilir; dosyalar kapanıp 90 gün geçince günlük iş hesabı anonimleştirir.
- `POST /admin/agents/:id/suspend {reason}` · `reinstate` · `transfer-all {toPhone}`: askıdaki danışman yeni işlem yapamaz (`403 agent_suspended`); taraflar ve yürüyen ödemeler etkilenmez.

## Çok dosyalı kullanıcı ve emlakçı modu (F4)
- `GET /me/files` (oturumlu): kişinin kiracı ve ev sahibi dosyaları `[{leaseId, address, district, role, state, stateLabel, rent, startDate, endDate, identityStatus, ready, closed}]` (aktif olanlar önce). Dosya seçici ve "hazırlanıyor" ekranı için.
- `GET /tenant/home?leaseId=`: seçili dosyanın ana sayfası (kiracı olmadığı veya erişemediği dosya 403); `leaseId` yoksa aktif ve erişilebilir ilk dosya. Kimlik doğrulanmamışsa (kapı açıkken) `403 identity_required`, kimliği uyuşmuyorsa `403 identity_blocked`.
- `GET /app-config` (oturumsuz): `{agentMode}`. `identity_gate` ayarı açıkken emlakçı modu geçerlidir: ev sahibi `POST /properties` ve `POST /properties/:id/invite` ile kendi başına dosya açamaz (`403 agent_mode`); mobil uygulama bu girişleri gizler ve `identity_required` yanıtında kimlik ekranına (M11a) yönlendirir.

## Seed sabitleri (test ve demo için)
- Telefonlar (OTP `123456`): Elif `05320000021` (kiracı+ev sahibi rolü), Mehmet `05320000047`, Deniz `05320000142`, Burak `05320000088`; boş durum hesapları `05320009991` (kiracı), `05320009992` (ev sahibi), `05320009993` (onaylı danışman, dosyasız). Diğer her numara yeni kayıt akışıdır (örn. `05320009999`).
- Ödeme bağlantıları: `demo-link-gecerli`, `demo-link-suresi-doldu` (Moda Aralık ödemesi). Davetler: `DAVET-SURESI-DOLDU` (E42), `DAVET-BANA-AIT-DEGIL` (E43), `DAVET-BOSTANCI` (Mehmet→kiracı), `DAVET-GOZTEPE-K`/`-E` (Göztepe dosyası kiracı/ev sahibi).
- Danışman dosyaları (A04): `DSY-2026-0142` Moda (teslim, 4/8) · `0143` Caferağa (şartlar onayda, 3/8; Burak'ın onayı bekliyor) · `0144` Bostancı Mah. 9/4 (taslak, 5/8; ev sahibi Kemal Sarı onayı bekliyor) · `0145` Göztepe (davet, 2/8) · `0146` Fenerbahçe (tamamlandı, 8/8). Yeni dosya `0148`'den başlar.
- Kart reddi: numarası `0000` ile biten kart. Kırmızı bayrak: seed tasarıma göre Moda dosyası `DSY-2026-0142` teslim aşamasındadır (spec'in ilk metnindeki "done" yerine A08 ekranına uyum için).
