# Yedek Politikası ve Geri Yükleme Provası (OST-043)

**Statü:** taslak · maliyet 0 USD · yeni ücretli kaynak yok. Yerel geri yükleme provası **koşulmadı** (ortak makine yükü, aşağıya bak); ölçüler boş.

## Hedefler
- Günlük yedek (24 saatte en az 1 tam yedek).
- RPO ≤ 24 saat (en çok bir günlük veri kaybı), RTO ≤ 4 saat (geri dönüş süresi).

## Supabase ücretsiz katmanında ne var
- Günlük otomatik yedek ve nokta-zamanlı kurtarma (PITR) ücretli planlara bağlıdır; ücretsiz katmanda panelden indirilebilir günlük yedek bulunduğu **doğrulanmadı**. Ücretsiz katmanda yedek saklama süresi ve geri yükleme yetkisi **doğrulanmadı**.
- Ücretli PITR ya da plan yükseltmesi önerilmez (yeni para harcama kurucu sözüdür).
- Bu yüzden güvenceyi elle alınan mantıksal yedek sağlar: `pg_dump` ile `public` şeması verisi + `auth.users`. Şema git'teki migration'lardan gelir; yedek yalnız veridir.

## Kurallar
1. Canlı geri yükleme H1 işidir; Ostinato Yerel Yığın ya da başka kol canlıya yazmaz.
2. Canlıda geri yüklemeden önce yedek kaydı alınır: mevcut durumun taze `pg_dump`'ı, tarihi (YYYY-MM-DD), boyutu ve SHA-256 özeti yazılır.
3. Yedek dosyası depoya ve sohbete konmaz; yalnız özet ve sayılar kaydedilir.
4. Düzenli prova: yerel yığında (aşağıdaki adımlar) en az her büyük şema değişikliğinden sonra.

## Prova adımları (yalnız yerel yığın, 127.0.0.1:55322)
1. `tools/local_supabase/run_local_suite.sh up` → `reset`; sentetik veri yükle.
2. Önce: tablo başına satır sayısı (`public.*` ve `auth.users`).
3. `pg_dump --format=custom --data-only -n public -t auth.users`.
4. `run_local_suite.sh reset` (boşalt, şema migration'lardan).
5. `pg_restore --data-only --disable-triggers`.
6. Sonra: aynı sayım; tablo başına önce = sonra olmalı.
7. `run_local_suite.sh down`.

## Prova ölçüleri
| Ölçü | Değer |
|---|---|
| dump süresi | ölçülmedi |
| restore süresi | ölçülmedi |
| doğrulama süresi | ölçülmedi |
| toplam | ölçülmedi |
| tablo / satır eşleşmesi | ölçülmedi |

Neden: 2026-12-13 15:27'de 1 dk yük 160 üzerindeydi; yığın başlatma kuralı (yük > 30) 30 dk boyunca engelledi. Prova betiği hazırdır, yük düşünce koşulur.
