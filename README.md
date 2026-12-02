# Online Kira

Online kira ödeme ve kira dosyası ürünü. Bu depo web arayüzü, iOS/Android mobil uygulaması ve API kaynak kodunu tek yerde toplar.

## Bileşenler

- `web/`: Web arayüzü ve kiracı, ev sahibi, danışman ve yönetim ekranlarının HTML tasarımları.
- `mobile/`: Expo, React Native ve TypeScript ile iOS/Android uygulaması.
- `api/`: Node.js/TypeScript API, veritabanı migration'ları ve testler.

## Geliştirme

Her bileşenin klasöründeki README'yi izleyin. Mobil uygulama ve API bağımsız paketler olarak çalışır; web klasörü statik HTML/CSS/JS arayüzlerini içerir.

Mobil uygulama şu an örnek/mock verilerle çalışır. Ödeme, NFC kimlik doğrulama ve bildirimlerin canlı servis entegrasyonu ayrıca yapılandırılmalıdır.

## Gizlilik

Yerel `.env` dosyaları, kişisel IDE ayarları, bağımlılık klasörleri, derleme çıktıları ve çalışma verileri bu depoya dahil edilmez.
