# Yük Testi Şablonu: Hesap, Doğrulama ve Üyelik (OST-027)

**Statü:** şablon · ölçülmedi · maliyet 0 USD · senaryo `docs/yuk/k6-hesap-uyelik.js` (k6) · bu belge ve senaryo koşulmadı; k6 bu işte kurulmadı.

Amaç: hesap, doğrulama ve üyelik uçlarının 1000+ eşzamanlı sanal kullanıcıda hata oranı ve p95 eşiklerini tutup tutmadığını kanıtlamak. Ölçüm bu belgeyle yapılmaz; H1 ya da yerel koşu doldurur.

## Hedef ve eşikler (senaryodaki `thresholds`)
| Ölçü | Eşik |
|---|---|
| Sanal kullanıcı | 1000 (ramp 1 dk, sabit 5 dk, iniş 30 sn) |
| Hata (`http_req_failed`) | < %1 |
| `checks` | > %99 |
| p95 giriş (Auth parola girişi) | < 1500 ms |
| p95 üyelik (`motion-check-membership`) | < 1000 ms |
| p95 doğrulama (`motion-parental-consent`, `action=status`) | < 800 ms |

p95 değerleri başlangıç tahminidir; ilk gerçek koşudan sonra gözden geçirilir. Eşiği gevşetmek ayrı karardır.

## Kapsanan uçlar
`motion-check-membership` (`POST {appId}`, JWT) · `motion-parental-consent` (`POST {action:"status", deviceToken}`, JWT kapısı yok) · Supabase Auth parola girişi. `motion-delete-account` KAPSAM DIŞI: geri alınamaz silme yapar. Uç adları `supabase/functions/` altından alındı. Üyelik ucunda kullanıcı başına 90 çağrı/10 dk sınırı vardır (`_shared/motion_edge_rate_limit.ts`); senaryo her sanal kullanıcıya ayrı hesap verir ve çağrıları 10 sn arayla yapar.

## Nasıl koşulur
1. Hedef yalnız yerel yığın: `docs/80-YEREL-SUPABASE.md` (API `http://127.0.0.1:55321`, koşucuya kilitli port). Canlı adres ve canlı anahtar bu senaryoya verilmez.
2. Yerel yığında `k6-user-1@example.test` … `k6-user-1000@example.test` hesaplarını (e-posta onaylı, ortak test parolası) önceden hazırla.
3. Ortam: `K6_API_KEY` (yerel yayımlanabilir anahtar; `supabase status -o env` çıktısından yalnız süreç ortamına), `K6_PASSWORD`; isteğe bağlı `K6_BASE_URL`, `K6_VUS`, `K6_DURATION`, `K6_RAMP`. Anahtar ve parola dosyaya, komut satırına, rapora yazılmaz.
4. `k6 run docs/yuk/k6-hesap-uyelik.js` (ağır iştir: `agir-is-kilidi` ile).
5. Önce `K6_VUS=10 K6_DURATION=30s` ile kısa deneme; beklenen durum kodları (200) bu denemede doğrulanır, senaryoda henüz doğrulanmadı.

## BLOCKED_BUDGET
Ücretsiz/yerel ortamda 1000 eşzamanlı kullanıcının kanıtı alınamazsa (bellek, CPU, edge işlev sınırı) sonuç `BLOCKED_BUDGET` yazılır; ölçülen en yüksek eşzamanlılık ve darboğaz kaydedilir. Ücretli katman ya da bulut test ortamı kurucu adımıdır (OST-035); yeni para harcama kurucu sözü ister.

## Rapor şablonu
| Alan | Değer |
|---|---|
| Tarih (YYYY-MM-DD) | ölçülmedi |
| Ortam ve makine | ölçülmedi |
| Senaryo commit SHA | ölçülmedi |
| Sanal kullanıcı (en çok) | ölçülmedi |
| Hata oranı | ölçülmedi |
| p95 giriş / üyelik / doğrulama | ölçülmedi |
| Eşikler | ölçülmedi |
| Sonuç (GEÇTİ / KALDI / BLOCKED_BUDGET) | ölçülmedi |
| Notlar (429 oranı, darboğaz) | ölçülmedi |
