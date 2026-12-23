# Yük Testi: 1.000 kişi ve 2.000'e sıçrama (O2-102, OST-027)

**Statü:** betikler, sınırlar ve yeşil bir tam yerel koşu var. Barındırılan deneme projesinde (O2-022) koşulmadı. Canlı proje hiçbir zaman hedef değildir.

**Yerel sayılar barındırılan projenin sayıları DEĞİLDİR.** Tek bir bilgisayarda, yük üreticisiyle aynı işlemcileri paylaşan geliştirme yığınını anlatırlar; müşteriye verilen bir sözle karşılaştırılmazlar. Bu yüzden her sayının yanında o bilgisayarın yükü durur.

| Dosya (`tools/load_run/`) | Görevi |
|---|---|
| `load_run.py` | Yer (yerel yığın ya da deneme projesi), hesaplar, temizlik, rapor |
| `crowd.py` | Kişiler: her birinin kendi hesabı, oturumu ve iş parçacığı vardır |
| `verdict.py` | Plan, sınırlar ve nedenleri, karar, ücretsiz planın payı |
| `test_load_run.py` | Yığınsız testler (CI: `offline-tool-tests`) |

## Yük
- 5 dk'da 1.000 kişiye çıkış, 30 dk sabit, 2 dk için 2.000 kişi, 10 dk toparlanma (yol haritası, bölüm 6).
- Kişi başına dakikada iki ilerleme okuması ve bir yazma, 10 dakikada bir üyelik okuması, en çok dört kullanım olayı. Her kişinin 20 çalışılmış dersi vardır; okuma hepsini getirir, uygulama da öyle yapar.
- Çağrıların zamanı önceden bellidir, önceki yanıta göre kaymaz. Bir kişi aynı anda tek çağrı yapar: önceki yanıtı beklerken zamanı gelen çağrı yanıttan hemen sonra gider. Her çağrı yeni bir bağlantı açar.
- Sıçramada gelen 1.000 kişi 20 saniye içinde gelir, tek anda değil.
- Yanıtı gelmeyen yazma aynı işlem numarasıyla yeniden gönderilir; her 20'nci yazma bilerek iki kez gider (kötü ağ).
- Giriş ayrı ve önce ölçülür; yük sırasında kimse giriş yapmaz.
- **Üyelik okumasında mağazaya sorulmaz.** Gerçek mağaza süresi bu koşuda yoktur; mağaza saplamasıyla ölçüm aşağıdaki O2-101 bölümündedir.

## Sınırlar ve nedenleri
| Ölçü | Sınır | Neden |
|---|---|---|
| p95 ilerleme okuması | 500 ms | yol haritası, bölüm 6 |
| p95 ilerleme yazması | 1.000 ms | yol haritası, bölüm 6 |
| p95 üyelik okuması | 500 ms | O2-101 ile aynı sınır |
| p95 kullanım olayı | 1.000 ms | yazmadır, kimse beklemez |
| Hatalı çağrı (429 dahil) | %1'in altı; her evrede, toplamda ve her çağrı türünde ayrı | yol haritası |
| Hatalı çağrı, 2 dakikalık sıçramada | %5'in altı | uygulama yeniden dener; fazlası kesintidir |
| Kaybolan yazma, başka kişinin kaydı | 0 | yol haritası |
| Sıçramadan sonra | 5 dakika içinde yine bu sınırlar | yol haritası |
| Günün ilk olay yazması, ortanca | 50 ms | yol haritası; O2-103 bu yükte 4,1 ms, bütün tavanlar doluyken 35,9 ms ölçtü |
| p95 giriş | 1.500 ms | ilk tahmin (OST-027) |
| Kalan test verisi | 0 satır | her koşunun sonunda sayılır |

Süre sınırları `steady` ve `recovered` evrelerinde geçerlidir. Sıçramadaki süre ve sonraki 5 dakikanın (`settling`) süre ve hataları yazılır ama yargılanmaz; kayıp ve karışma her evrede yargılanır. Az çağrılı bir türde (kısa koşu, yineleme) tek hata %1'i aşabilir ve kırmızı olur; bu bilerek katıdır. Kayıp sayısı görülme sayısıdır: aynı kayıp yazma birden çok kez sayılabilir.

## Karar
| Karar | Anlamı | Çıkış |
|---|---|---|
| `GREEN` | Yük gerçekten oluştu ve bütün sınırlar tuttu | 0 |
| `RED` | Yükün tam oluştuğu bir evrede sınır aşıldı. Kayıp, karışma, kalan veri ve aşırı yükte durma her durumda kırmızıdır | 1 |
| `NOT_A_MEASUREMENT` | Yük oluşmadı: bir evrede planlanan çağrıların %99'undan azı yapıldı, bu bilgisayar çağrıları geç gönderdi (p95 250 ms üstü), bir çağrı türü hiç sorulmadı ya da herkes okuyup yazmadı. Yeşil değildir | 3 |
| `REFUSED` | Koşu başlamadan reddedildi (hedef, kota, eski kalıntı) | 2 |
| `TEST DATA LEFT` | Test verisi kaldı ya da kalıp kalmadığı okunamadı: `clean-trial` gerekir | 4 |

Üç tam dakika art arda çağrıların beşte biri düşerse koşu kendisi durur. Kırmızı bir koşu yeşil olana kadar tekrarlanmaz; her koşu yazılır.

## Yerel koşu
1. Mac sakin olmalı (`docs/80-YEREL-SUPABASE.md`: yük 30'un, boş bellek %15'in doğru tarafında) ve aynı anda başka ağır iş olmamalı. Betik bunu denetlemez.
2. `python3 tools/load_run/load_run.py local --short --out-dir YENİ_KLASÖR` (40 kişi, 80'e sıçrama, yaklaşık 4 dakika yük).
3. Aynı komut `--short` olmadan: tam koşu, 47 dakika yük. `--people N` daha az kişiyle koşar (sıçrama iki katıdır); rapor bunun tam plan olmadığını yazar.
4. `--slow-ms 1500`: kopyadaki ilerleme işlevi bilerek yavaşlatılır; sonuç kırmızı **olmalıdır**.

Betik `supabase/` klasörünün geçici bir kopyasını kullanır, yığını kendisi açar ve kapatır; depodaki ayarlar değişmez. Kopyada şunlar farklıdır ve rapora yazılır:
- giriş ve belirteç yenileme sınırı yükselir, çünkü burada 2.000 kişi tek adresten girer;
- veritabanı 400, geçit (Kong) 8.192 bağlantı kabul eder. 512 bağlantılı geçitte bekleyen çağrılar bütün bağlantıları tutuyor, işlevler aynı geçitten geçen kendi isteklerini yapamıyor ve yığın kalıcı olarak duruyordu;
- giriş hizmeti veritabanına 20 bağlantılık bir havuzla bağlanır. Havuzsuz geliştirme ayarı her sorgu için yeni bağlantı açıyordu (dakikada yaklaşık 10.000);
- ilerleme ve gözlem anahtarları açıktır, alarm postasını betiğin kendi posta kutusu alır.

Bu üç bağlantı ayarı geliştirme yığınına aittir; barındırılan projenin ayarları hakkında bir şey söylemez.

## Deneme projesi
Kurulum ve değişkenler: `docs/93-DENEME-PROJESI-KURULUMU.md`. Ek olarak `MOTION_TRIAL_FORBIDDEN_NAME` (canlı projenin adı) ve `MOTION_TRIAL_PUBLISHABLE_KEY` gerekir.
- Hedefin kimliği **her istekten önce** yeniden okunur; canlı proje hem kimliğiyle hem adıyla reddedilir. Veritabanına her yazmadan önce sağlayıcıya hangi proje olduğu yeniden sorulur.
- Gizli anahtar kabul edilmez, yalnız yayımlanabilir anahtar.
- `--period-began YYYY-AA-GG`: faturalama döneminin ilk günü. Betik kendi koşularının kullanımını bu bilgisayarda ayrıca yazar; sayfa geç güncellenebildiği için son iki günün koşuları elle verilen sayıya eklenir.
- `--used-calls` ve `--used-mb`: sağlayıcının kullanım sayfasında **bütün kuruluşun** bu dönemki toplamı (kota projeye değil kuruluşa aittir). `--own-mb`: bu koşunun en çok taşıyabileceği veri. Temkinli sayılır: gönderilen, alınan, yanıtın açılmış boyutu (işlevin kendi veritabanı isteği de çıkış sayılabilir) ve çağrı başına 2 KB. Tam koşu yaklaşık 2.820 MB ister; daha azı verilirse koşu başlamaz. Sağlayıcının nasıl saydığı bilinmez: kısa koşudan sonra sayfadaki artış betiğin sayısıyla karşılaştırılır. Koşu kuruluşu ücretsiz planın %80'inin üstüne çıkaracaksa başlamaz; kendi payı dolunca durur.
- Oturum koşudan önce bitecekse koşu başlamaz. Dakikada 28 girişle 2.000 kişi 71 dakika sürer; tam koşudan önce deneme projesinde giriş sınırı yükseltilmeli ve `--sign-ins-per-minute` buna göre verilmelidir.
- Yarıda öldürülen koşunun kalıntısı: `load_run.py clean-trial`; gözlem sayaçları da koşudan kaldıysa `--with-counters`.
- Barındırılan projenin işlemci ve bellek kullanımı okunmaz; sağlayıcının panelinden elle alınır.

## Yerel koşuların sonuçları (2026-12-23)
**Barındırılan projenin sayıları DEĞİLDİR.** Koşular bu Mac'te değil, GitHub'ın 4 işlemcili makinesinde, aynı tek kullanımlık yerel yığınla yapıldı: Mac'in yükü bütün sabah 35 ile 300 arasındaydı (sınır 30). "Yük" o makinenin 1 dakikalık ortalamasıdır; yükü üreten betik de aynı işlemcileri kullanır. Süreler p95, ms, `steady` evresi.

| Koşu | Kişi (sıçrama) | Yük | Okuma | Yazma | Üyelik | Sonuç |
|---|---|---|---|---|---|---|
| 2 | 1.000 (2.000) | 1–25 | 3.153 | 3.328 | yanıt yok | `RED`, 9. dakikada durdu: geçidin 512 bağlantısı doldu (1. turda da aynı durma) |
| 2 | 400 (800) | 4–17 | 3.152 | 149 | 4.372 | `NOT_A_MEASUREMENT`, hatalar %13,8'e kadar |
| 3 | 400 (800) | 2–15 | 431 | 93 | 536 | `RED`, yalnız üyelik süresi (geçit genişletilmiş) |
| 3 | 1.000 (2.000) | 2–20 | 9.884 | 9.773 | yanıt yok | `RED`, 7. dakikada durdu: giriş hizmeti dakikada yaklaşık 10.000 veritabanı bağlantısı açtı |
| 4 | 40 (80) | 0–1 | 34 | 40 | 29 | `GREEN` |
| 4 | 40 (80), ilerleme işlevi 1.500 ms yavaş | 0–1 | **1.535** | **1.538** | 21 | `RED`, istendiği gibi: yalnız okuma ve yazma süresi |
| 4 | 400 (800) | 1 | 27 | 28 | 25 | `GREEN` (giriş hizmeti havuzlu) |
| 4 | **1.000 (2.000), tam plan** | 2–6 | **58** | **73** | **52** | **`GREEN`** |
| 5 | 40 (80) | 0–1 | 29 | 29 | 21 | `GREEN` |
| 5 | 40 (80), ilerleme işlevi 1.500 ms yavaş | 0–1 | **1.527** | **1.532** | 19 | `RED`, istendiği gibi |
| 5 | 400 (800) | 1–2 | 20 | 22 | 17 | `GREEN` |
| 5 | **1.000 (2.000), tam plan, betiklerin son hali** | 1–3 | **117** | **149** | **106** | **`GREEN`** |

Tam koşu (4): planlanan 152.266 çağrının hepsi yapıldı, 174'ü (%0,1) hatalı; kaybolan ve karışan kayıt 0, kalan veri 0. Sıçramada (yük 10–11) hatalar %0,7; p95 okuma 1.737, yazma 1.222, üyelik 4.503 ms. Son beş dakikada (yük 2–4) yine 54 / 69 / 43 ms. Giriş (2.000 kişi) p95 78 ms. Günün ilk olay yazması ortanca 7,0 ms (sınır 50). Tablodaki bütün koşularda, kırmızı olanlarda da, kaybolan ve karışan kayıt 0 ve kalan veri 0'dır; 2. turun tam koşusunda durma anında 1.000 yazmanın yanıtı yoktu.

Tam koşu (5): 152.271 çağrının hepsi yapıldı, 83'i (%0,1) hatalı; kaybolan, karışan ve kalan 0. Sıçramada p95 okuma 299, yazma 373, üyelik 236 ms. Sayılan veri 2.621 MB (istenen pay 2.820 MB). İki yeşil tam koşu arasındaki fark (58 ve 117 ms) aynı yığında iki ayrı makinede ölçüldü; nedeni araştırılmadı.

- **Kırmızı koşuların nedeni işlevlerimiz değil, geliştirme yığınının bağlantı ayarlarıydı.** Barındırılan projenin aynı yükü taşıyıp taşımadığını yalnız deneme projesindeki koşu gösterir.
- Sağlık alarmı (O2-099) yük altında 40–154 ms içinde yanıt verdi. Yeşil tam koşuda her on dakikada `ok` dedi ve yalnız ilk çağrıda "alarm çalışıyor" postası gitti. Yavaş işlevli koşuda da ilk dakikada `ok`, sonra `too_soon` dedi: yavaşlığı bildirmedi. Kırmızı tam koşularda yalnız ilk dakikada, yani bozulmadan önce soruldu; bir kesintiyi bildirip bildirmediği burada **sınanmadı**.
- En çok süre alan sorgu, her çağrıda yapılan erişim denetimidir (ortalama 1,0 ms).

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
