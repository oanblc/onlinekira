# Anahtar API

Kredi kartıyla kira ödeme, dijital kira dosyası ve anlaşmalı danışman akışı için API. Hono + TypeScript, **gerçek PostgreSQL** (`embedded-postgres`, gerçek Postgres ikilileri), düz SQL (`pg`), `zod` doğrulama. Mobil uygulama (`anahtar-app`) bu sözleşmeyi tüketir: bkz. [`API-SPEC.md`](./API-SPEC.md) (v1 + "v1.1 · Uygulama notları").

## Kurulum ve komutlar
Node 20+ (22 uyarısı önemsiz). `npm install` yeterli; Postgres ayrıca kurulmaz.

| Komut | Ne yapar |
|---|---|
| `npm run dev` | Gömülü PostgreSQL'i başlatır (port **54330**, veri `./data/pg`), migrasyonları uygular, DB boşsa demo veriyi yükler, API'yi `0.0.0.0:4000`'de açar. Hazır olunca log'a `HAZIR` yazar. `SIGINT`/`SIGTERM`'de sunucu ve DB düzgün kapanır. |
| `npm run db:reset` | Şemayı siler, migrasyon + seed. Sunucu çalışırken de çalışır (çalışan Postgres'e bağlanır). |
| `npm run seed` | Demo veriyi sıfırlayıp yeniden yükler (idempotent). |
| `npm test` | Ayrı bir gömülü Postgres'te (port 54331, geçici dizin) 42 testi çalıştırır; geliştirme veritabanına dokunmaz. `npm test -- agent` ile dosya süzülür. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run smoke` | Çalışan sunucuya karşı ana akışları gezer (31 kontrol). Ödemeyi gerçekten yapar; sonra `npm run db:reset`. |

Sağlık: `GET http://localhost:4000/health` → `{ ok, db, today }`.

Ortam değişkenleri (hepsi isteğe bağlı): `PORT` (4000), `PG_PORT` (54330), `DEMO_TODAY` (2026-12-02), `DEMO` (1; `devCode` yanıtı ve demo uçları), `TOKEN_SECRET`, `ADMIN_KEY` (demo-admin), `LEGAL_CAP_PERCENT` (28), `APPROVAL_CODE_REQUIRED` (0), `DATABASE_URL` (verilirse gömülü DB başlatılmaz), `UPLOADS_DIR`.

## Demo hesaplar (OTP her zaman `123456`)
| Rol | Ad | Telefon |
|---|---|---|
| Kiracı (+ev sahibi rolü) | Elif Kaya | 05320000021 |
| Ev sahibi | Mehmet Yılmaz | 05320000047 |
| Danışman | Deniz Aksoy | 05320000142 |
| Kiracı 2 (Caferağa) | Burak Arslan | 05320000088 |
| Boş durum: kiracı / ev sahibi / danışman | — | 05320009991 / 05320009992 / 05320009993 |
| Yeni kayıt akışı | serbest numara | örn. 05320009999 |

Yönetim uçları: `x-admin-key: demo-admin`.

## Mimari
```
src/
  app.ts            Hono uygulaması: oturumsuz uçlar → authMw → oturumlu uçlar, hata biçimi
  server.ts         dev girişi (DB başlat, migrate, gerekirse seed, serve, graceful shutdown)
  boot.ts           DB'ye bağlan (çalışan varsa onu, yoksa gömülü Postgres)
  seed.ts           tasarım verisiyle birebir demo veri
  db/               embedded.ts (Postgres süreci), pool.ts (pg, tx yardımcısı), migrate.ts
  routes/           auth (kimlik, kartlar, bildirim, destek) · tenant (kira, ödeme, depozito, demirbaş,
                    tutanak, arıza, mesaj, artış) · landlord (ana sayfa, mülk, davet, IBAN, tahsilat) ·
                    agent (başvuru, dosya, teslim, taslak, e-Devlet, tamamla) · approvals (+/files) · admin
  services/         model.ts (yükleyiciler, serileştiriciler, sahiplik denetimi) · payments.ts (3DS ödeme akışı) ·
                    files.ts (danışman dosyası durum makinesi, onaylar) · notify.ts · images.ts
  adapters/         sms, payments (3D Secure), nfc, egov, push, storage: arayüz + sahte uygulama
  lib/              dates (iş günü, demo saati), money (kuruş), iban (mod-97), token (HMAC), validate, errors
migrations/         001_init.sql (migrations tablosuyla izlenen düz SQL)
tests/              node:test, gerçek Postgres'e karşı
scripts/            run-tests, smoke, seed, db-reset
```
- **Tutarlar** DB'de kuruş (`bigint`), API'de TL. Hizmet bedeli = kira × %3, vergi = hizmet bedeli × %20; kiracı öder, ev sahibi kira bedelinin tamamını alır.
- **Aktarım**: ödeme tamamlanınca `payouts` kaydı planlanır, `dueBy` = bugün + 3 iş günü (hafta sonu atlanır; resmi tatiller dahil değil).
- **Transaction**: ödeme başlatma/onay, taraf onayı/reddi, dosya oluşturma ve tamamlama, davet kabulü `tx()` içindedir; ödeme satırı `FOR UPDATE` ile kilitlenir. Yinelenen `pay`: 409.
- **Yetki**: rol (`role()`) + sahiplik (her yükleyici `403` verir); onaylar telefon/kullanıcıya bağlıdır; `/files/:id` yalnız ilgili kira dosyasının tarafına açılır.
- **Demo saati**: `DEMO_TODAY` günü + gerçek saat. SQL tarafında `demo_now()` (oturum ayarı `app.demo_today`) `created_at` varsayılanlarını ve bildirim/mesaj/talep sıralarını tutarlı tutar.
- **Sahte dış servisler** `src/adapters/` altında; gerçek sağlayıcı bu arayüzlere bağlanır.

## Varsayımlar (kullanıcıya soru sorulmadan verilen kararlar)
- Yasal kira artış tavanı **%28** (M40 örneği 18.000 × 1,28); `LEGAL_CAP_PERCENT` ile değişir.
- Danışman dosyası `DSY-2026-0142` Moda için **teslim aşamasında** (A08 ekranı 4/8); spec'in "done" notu yerine ekrana uyuldu. Tamamlanmış örnek `DSY-2026-0146` (Fenerbahçe). A03'teki "6 aktif dosya" yerine gerçek sayı (4) hesaplanır.
- A04'te Caferağa dosyasının ev sahibi "Ayşe Tunç" yazıyor; veri tutarlılığı için Caferağa mülkünün sahibi Mehmet Yılmaz kullanıldı.
- Onay kodu (`123456`) isteğe bağlıdır; verilirse doğrulanır (`APPROVAL_CODE_REQUIRED=1` ile zorunlu).
- Resmi tatil takvimi yok; yalnız hafta sonu atlanır.
- IBAN: ilk kayıt anında doğrulanır; değişiklik 2 iş günü "doğrulanıyor" (eski IBAN geçerli); hesap sahibi adı kullanıcı adıyla eşleşmeli.
- Danışman başvurusu demoda `POST /agent/application/demo-approve` ile onaylanır; seed danışmanları onaylıdır.
- Fotoğraf: `imageBase64` ./data/uploads'a yazılır (`GET /files/:id`), `demoImage` olduğu gibi döner.
- Kart numarasında Luhn denetimi yok; `...0000` ile biten kart ödemede reddedilir.

## Bilinen eksikler
- E-posta/SMS/push gerçek sağlayıcıya bağlı değil (adaptörler bellekte kayıt tutar).
- Ödeme sonrası aktarım "gönderildi"ye otomatik geçmez; `POST /admin/payouts/run` (ya da zamanlayıcı) gerekir.
- Hesap/telefon değiştirme (E26), kimlik reddi akışı (E21), ikinci kiracı daveti (E41), danışman iptali/devri (E81/E88) gibi uç durum ekranlarının sunucu tarafı yok.
- Sözleşme PDF'i yüklemesi yalnız meta veri (`fileName`, `pages`) kabul eder.
- Oran sınırlama (rate limit) yalnız OTP ve 3DS denemelerinde var.
