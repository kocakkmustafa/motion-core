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
`motion-check-membership` (`POST {appId}`, JWT) · `motion-parental-consent` (`POST {action:"status", deviceToken}`, JWT kapısı yok) · Supabase Auth parola girişi. `motion-delete-account` KAPSAM DIŞI: geri alınamaz silme yapar. Uç adları `supabase/functions/` altından alındı. Üyelik ucunda kullanıcı başına 90 çağrı/10 dk sınırı vardır (`_shared/motion_edge_rate_limit.ts`); senaryo çağrıları 10 sn arayla yapar; hesap paylaşımı için aşağıdaki "Yerel giriş sınırı" bölümüne bak.

## Yerel giriş sınırı (429) nasıl ele alınır
Yerel `supabase/config.toml` içinde `sign_in_sign_ups = 30` (5 dk'da IP başına). Tek makineden her döngüde parola girişi bu sınıra takılır. Bu yüzden senaryo girişi döngüde yapmaz: `setup()` her hesap için bir kez giriş yapar ve belirteçleri `default` fonksiyonuna paylaşır (`K6_TOKEN_MAX`, varsayılan 30, sınırı aşmaz). Sonuçlar:
- `K6_VUS` belirteç sayısından çoksa sanal kullanıcılar belirteçleri dönüşümlü paylaşır. Üyelik ucunun kullanıcı başına 90 çağrı/10 dk sınırı bu durumda aşılır ve 429 görülür; bu beklenen ve ölçülen bir sonuçtur, hata gizlenmez.
- 1000 ayrı hesapla giriş için yerel sınırın yükseltilmesi gerekir. `supabase/config.toml` bu işte değiştirilmez; yerel sınırı yükseltmek ayrı bir karardır, canlı ayara dokunulmaz.
- 429 oranı senaryodaki `yanit_429` (Rate) ve `yanit_429_say` (Counter) metriklerinden okunur ve rapor şablonundaki "429 oranı" alanına yazılır. k6 varsayılanı 429'u `http_req_failed` içinde sayar; rapor hata oranını yorumlarken bu ayrım notlanır.
- `K6_VUS` hazırlanmış hesap sayısını aşarsa `setup()` yalnız var olan hesaplarla giriş yapar; eksik hesap 429 değil 400 verir ve rapora yazılır.

## Nasıl koşulur
1. Hedef yalnız yerel yığın: `docs/80-YEREL-SUPABASE.md` (API `http://127.0.0.1:55321`, koşucuya kilitli port). Canlı adres ve canlı anahtar bu senaryoya verilmez.
2. Yerel yığında `k6-user-1@example.test` … `k6-user-1000@example.test` hesaplarını (e-posta onaylı, ortak test parolası) önceden hazırla.
3. Ortam: `K6_API_KEY` (yerel yayımlanabilir anahtar; `supabase status -o env` çıktısından yalnız süreç ortamına), `K6_PASSWORD`; isteğe bağlı `K6_BASE_URL`, `K6_VUS`, `K6_DURATION`, `K6_RAMP`. Anahtar ve parola dosyaya, komut satırına, rapora yazılmaz.
4. `k6 run docs/yuk/k6-hesap-uyelik.js` (ağır iştir: `agir-is-kilidi` ile).
5. Önce `K6_VUS=10 K6_DURATION=30s` ile kısa deneme; beklenen durum kodları (200) bu denemede doğrulanır, senaryoda henüz doğrulanmadı (koşulmadı). Cihaz belirteci uç noktanın kuralına (`^[A-Za-z0-9_-]{43,128}$`) göre 48 karakter üretilir; bu da koşulmadı.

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
| 429 oranı (`yanit_429`) ve sayısı (`yanit_429_say`) | ölçülmedi |
| Setup'ta giriş yapılan hesap sayısı (`K6_TOKEN_MAX`) | ölçülmedi |
| Notlar (darboğaz) | ölçülmedi |

# Yerel p95 Ölçümü: Üyelik Okuması (O2-101, OST-217)

**Statü:** yalnız tek kullanımlık yerel yığında ölçüldü. Deneme ortamında (O2-022 açık) ve canlıda ölçüm yok. Sınır 500 ms'dir ve değişmedi.

| Dosya (`supabase/functions/tests/local/`) | Görevi |
|---|---|
| `membership_p95_sessions_local_test.ts` | Ölçüm, kötü örnekler, paylaşılan hesap sınırı (yığın ister) |
| `p95_control.ts` | Aynı koşudaki kontrol ölçümü (ayrı iş parçacığı) |
| `p95_verdict.ts` | Karar kuralı; yığınsız testleri bir üst klasörde: `supabase/functions/tests/p95_verdict_test.ts` |

## Ne ölçülür
- 20 kişi; her birinin kendi hesabı ve kendi oturumu vardır (erişim belirtecindeki `sub` ve `session_id` ile denetlenir). Satır sayısı 1, 5 ve 10; her biri için 100 çağrı, aynı anda en çok 3.
- Her çağrıdan önce rastgele kısa bir ara (0–150 ms) verilir. Ara olmadan üç kişi aynı adıma girer: bilgisayarın tek bir duraklaması üç çağrıyı birden yavaşlatır.
- p95, 100 değerin 96'ncısıdır; hiçbir çağrı hesaptan çıkarılmaz.
- Mağaza 100 ms'lik sayaçlı saplamadır; gerçek mağaza süresi ve Google OAuth süresi ölçülmez.

## Karar: yalnız `FAST` yeşildir
| Karar | Anlamı | Test |
|---|---|---|
| `NOT_A_MEASUREMENT` | En az bir çağrı işi tam yapmadı (429, saklanan satırdan yanıt, hata, eksik ya da doğrulanamayan satır, mağaza yanıtını beklemeyen yanıt), kişiler hesap ya da oturum paylaştı, ya da kontrol yok. Süreye bakılmadan **önce** denetlenir | kırmızı |
| `FAST` | p95 ≤ 500 ms. Yük bir çağrıyı yalnız yavaşlatabilir; bu yüzden yoğun bilgisayarda da geçerlidir | yeşil |
| `SLOW_CODE` | Sınır aşıldı, kontrol bunu açıklamıyor | kırmızı |
| `BUSY_COMPUTER` | Sınır aşıldı, bilgisayar da yavaştı: kod hakkında lehte ya da aleyhte kanıt yok | kırmızı |

## Yoğun bilgisayar yavaş koddan nasıl ayrılır
Ölçüm sürerken ayrı bir iş parçacığı aynı yığına sabit bir tur atar: Auth'a kimlik sorusu, iki küçük tablo okuması, 100 ms bekleme, iki küçük okuma. Bu turda işlevin hiçbir satırı yoktur. Turun sakin bilgisayardaki süresi sabit 150 ms alınır (`controlCalmMs`); aynı koşunun ortancası alınmaz, çünkü baştan sona süren yük orada görünmez. Yavaş bir çağrı, ancak aynı anda süren bir kontrol turu 150 ms'nin üstünde en az çağrının sınırı aştığı süre kadar (ve en az 50 ms) kaybetmişse "açıklanmış" sayılır. Açıklanmayan yavaş çağrılar tek başına p95'i sınırın üstüne taşıyorsa karar `SLOW_CODE`, taşımıyorsa ya da kontrolün kendi p95'i 500 ms'yi aşıyorsa `BUSY_COMPUTER` olur.

**Sınırları:**
- Veritabanını kendisi boğan bir işlev kontrolü de yavaşlatır ve `BUSY_COMPUTER` adını alabilir. Bu da kırmızıdır: adı yanlış olabilir, geçemez.
- 150 ms bu Mac'e göredir: ölçülen en düşük kontrol ortancaları 154–167 ms'dir (yük ortalaması yaklaşık 35–70). Tamamen sakin bir makinede ölçülmedi. Daha yavaş bir makinede kırmızı koşular daha çok `BUSY_COMPUTER` adını alır; yeşil koşu değişmez. Bu Mac'in olağan yükünde de (kontrol ortancası 200 ms dolayı) sınırı az aşan, gerçekten yavaş bir kod (ör. 540 ms) `BUSY_COMPUTER` adını alabilir.
- Yığın hata vermeye başlayacak kadar yük altındaysa (504, Auth 500) koşu `NOT_A_MEASUREMENT` olur ya da kişi oluşturulurken düşer; ikisi de kırmızıdır ve kod hakkında bir şey söylemez.
- Kırmızı bir koşu yeşil olana kadar tekrarlanmaz: her koşu, yükü ile birlikte yazılır.

## Paylaşılan hesabın sınırı ayrı testtir
Bir hesabın üç oturumu tek sayacı paylaşır: 90 çağrı geçer, sonra her oturum 429 alır; başka bir kişi etkilenmez. Bu testte süre ölçülmez; süre ölçümünde de tek bir 429 koşuyu geçersiz kılar.

## Eski test neden yoğun Mac'te kırmızı oluyor
`membership_p95_local_test.ts` 3 kişi × 20 çağrı ile 60 örnek alır; p95 en yavaş 3'üncü çağrıdır. Üç kişi arasız çağırdığı için aynı adımda ilerler ve en yavaş çağrılar çoğunlukla üçlü gelir (748 ms'lik koşuda en yavaş üç çağrı üç kişinin de 7 numaralı çağrısıdır; 642 ms'likte 4, 835 ms'likte 0 numaralı). Yani bilgisayarın **tek** duraklaması p95'i belirleyebilir. Aynı kodla, aynı yığında iki dakika arayla iki koşu 10 satırda 325 ms (yeşil) ve 675 ms (kırmızı) verdi. Yeni testin 10:17 koşusunda sınırı aşan 18 çağrının tümünde kontrol de aynı anda gecikmişti. Eski koşularda kontrol yoktu; onların nedeni bu yüzden güçlü biçimde desteklenir ama tek tek kanıtlanmış değildir.

## Ölçümler (2026-12-22, aynı Mac, colima 4 CPU / 6 GiB; p95 ms, sınır 500)
O gün bu Mac'te kaydı bulunan bütün koşular. Yük: koşunun başındaki ve sonundaki 1 dakikalık ortalama (10 çekirdek); ≈ ile yazılanlar koşu çevresinde okunmuş yaklaşık değerdir. Kontrol: p95 ms.

| Saat | Test | Yük | 1 satır | 5 satır | 10 satır | Kontrol (1 / 5 / 10) | Sonuç |
|---|---|---|---|---|---|---|---|
| 05:27 | eski (O2-041) | ≈35 | 241 | 310 | **748** | yok | kırmızı |
| 06:00 | eski (O2-041) | ≈73 | 371 | **902** | 373 | yok | kırmızı |
| 06:33 | eski (O2-081) | kayıt yok | 227 | 199 | 222 | yok | yeşil |
| 07:02 | eski (O2-047) | 39 (başta) | 269 | 173 | 212 | yok | yeşil |
| 07:52 | eski (O2-041) | 98 → 57 | 302 | 348 | 389 | yok | yeşil |
| 09:03 | eski (O2-053) | ≈40–60 | **642** | 389 | **568** | yok | kırmızı |
| 10:16 | yeni, yığın 3 sn'de bir 0,9 sn **bilerek** durduruldu | 27 → 39 | **1317** | **1675** | **1485** | 1300 / 1390 / 1419 | kırmızı, `BUSY_COMPUTER` ×3 |
| 10:17 | yeni | 39 → 48 | **732** | 282 | **524** | 627 / 255 / 372 | kırmızı, `BUSY_COMPUTER` / `FAST` / `BUSY_COMPUTER` |
| 10:19 | eski | 48 → 45 | 337 | 301 | 325 | yok | yeşil |
| 10:19 | yeni | 45 → 35 | 272 | 310 | 309 | 246 / 264 / 258 | yeşil, `FAST` ×3 |
| 10:21 | eski | 35 → 38 | 245 | 236 | **675** | yok | kırmızı |
| 10:25 | eski (O2-053) | ≈40–60 | **835** | 412 | 264 | yok | kırmızı |
| 11:18–11:41 | eski (O2-053) | ≈90–215 | **4662** | **2008** | **9426** | yok | kırmızı; aynı koşuda yığının kendisi 504 verdi, 13 test düştü |
| 12:34–12:47 | eski | 164 → 166 | **4771** | **5194** | **2414** | yok | kırmızı; aynı koşuda 504, 7 test düştü |
| 12:34–12:47 | yeni | 164 → 166 | **1964** | **1779** | **1469** | 1714 / 1245 / 1189 | kırmızı, `BUSY_COMPUTER` ×3 |
| 12:47–13:00 | yeni | 166 → 99 | **3259** | **7734** | **4756** | 2855 / 7190 / 4038 | kırmızı, `BUSY_COMPUTER` ×3; "yavaş kod" örneği de düştü (kontrolün ayrı koştuğu denetimi yükü hesaba katmıyordu, sonra düzeltildi) |
| 13:58–14:01 | yeni | 72 → 50 | 431 | 345 | 262 | 303 / 403 / 260 | yeşil, `FAST` ×3 |
| 13:58–14:01 | eski | 72 → 50 | **631** | 260 | 352 | yok | kırmızı; en yavaş altı çağrı üç kişinin 13 ve 2 numaralı çağrıları |

Kötü örnekler, gerçek yığında (10:17 ve 10:19 koşuları; 30'ar çağrı, p95 ms): mağaza kapalı 142 / 114, saklanan satır 248 / 112, sınırı dolmuş hesap 118 / 51: hepsi 500'ün altında ve hepsi `NOT_A_MEASUREMENT`. Çağrı başına 600 ms ek iş: bekleyen 1128 / 800, hesap yapan 2173 / 2013: hepsi `SLOW_CODE`. Yük 100–166 iken aynı örnekler yine hiç geçmedi: ret, saklanan satır ve hata `NOT_A_MEASUREMENT`, ek iş `BUSY_COMPUTER` (kontrolün kendi p95'i 723 ms ve üstü).
