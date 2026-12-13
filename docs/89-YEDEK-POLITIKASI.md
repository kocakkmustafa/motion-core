# Yedek Politikası ve Geri Yükleme Provası (OST-043)

**Statü:** taslak · maliyet 0 USD · yeni ücretli kaynak yok. Yerel geri yükleme provası 2026-12-13'te koşuldu ve eşleşti (ölçüler aşağıda). Canlı ortamda prova yapılmadı.

## Hedefler
- Günlük yedek (24 saatte en az 1 tam yedek).
- RPO ≤ 24 saat (en çok bir günlük veri kaybı), RTO ≤ 4 saat (geri dönüş süresi).

## Supabase ücretsiz katmanında ne var
- Günlük otomatik yedek ve nokta-zamanlı kurtarma (PITR) ücretli planlara bağlıdır; ücretsiz katmanda panelden indirilebilir günlük yedek bulunduğu **doğrulanmadı**. Ücretsiz katmanda yedek saklama süresi ve geri yükleme yetkisi **doğrulanmadı**.
- Ücretli PITR ya da plan yükseltmesi önerilmez (yeni para harcama kurucu sözüdür).
- Bu yüzden güvenceyi elle alınan mantıksal yedek sağlar: `pg_dump` ile `public` şemasındaki bütün tabloların verisi + `auth.users`. Şema git'teki migration'lardan gelir; yedek yalnız veridir.

## Kurallar
1. Canlı geri yükleme H1 işidir; Ostinato Yerel Yığın ya da başka kol canlıya yazmaz.
2. Canlıda geri yüklemeden önce yedek kaydı alınır: mevcut durumun taze `pg_dump`'ı, tarihi (YYYY-MM-DD), boyutu ve SHA-256 özeti yazılır.
3. Yedek dosyası depoya ve sohbete konmaz; yalnız özet ve sayılar kaydedilir.
4. Düzenli prova: yerel yığında (aşağıdaki adımlar) en az her büyük şema değişikliğinden sonra.

## Prova adımları (yalnız yerel yığın, 127.0.0.1:55322)
Ağır iştir; ortak makinede `holding/bin/agir-is-kilidi calistir -- <komut>` ile ve 1 dk yük 30'un altındayken koşulur (`docs/80-YEREL-SUPABASE.md`).
1. `tools/local_supabase/run_local_suite.sh up` → `reset`; sentetik veri yükle (`run_local_suite.sh sql <dosya>`).
2. Önce: tablo başına satır sayısı (`public` şemasındaki her tablo ve `auth.users`).
3. Döküm: `pg_dump "$URL" --format=custom --data-only -t 'public.*' -t 'auth.users' -f <dosya>`.
   Dikkat: `-n public -t auth.users` birlikte verilirse `pg_dump` `-n`'i yok sayar ve yalnız `auth.users`'ı döker (`-t` varken `-n` etkisizdir). Bu hata 2026-12-13'teki ilk provayı geçersiz kıldı.
4. `run_local_suite.sh reset` (boşalt, şema migration'lardan). Sonra aynı sayım: bütün tablolar 0 olmalı.
5. Geri yükleme: tetikleyiciler ve yabancı anahtar denetimleri kapalı, tek işlemde:
   `{ echo "set session_replication_role = replica;"; pg_restore --data-only -f - <dosya>; } | psql "$URL" -X -q -v ON_ERROR_STOP=1 --single-transaction`
   (`pg_restore --disable-triggers` doğrudan veritabanına yazarken süper kullanıcı ister; yerel `postgres` rolüyle bu yol kullanılmaz.)
6. Sonra: aynı sayım; tablo başına önce = sonra olmalı.
7. `run_local_suite.sh down` (colima prova için açıldıysa `colima stop`).

## Prova ölçüleri (2026-12-13, yerel yığın, colima 4 CPU / 6 GiB, başlangıçta 1 dk yük 24)
| Ölçü | Değer |
|---|---|
| veri | 15 tablo (14 `public` + `auth.users`), 700 050 satır |
| dump süresi | 1,6 sn (custom biçim, 7 358 234 bayt) |
| reset süresi | 18,4 sn |
| restore süresi | 3,6 sn |
| doğrulama süresi | 0,1 sn |
| toplam (dump → doğrulama) | 23,8 sn |
| tablo / satır eşleşmesi | 15/15 tablo önce = sonra; reset sonrası 0; restore uyarısı yok |

Bu ölçü yerel ve sentetiktir; canlı verinin boyutu ve ağ süresi RTO'ya ayrıca eklenir. RTO ≤ 4 saat hedefi için canlıya yakın boyutta prova H1 işidir.
