# Gözlem kanalı (sunucu yarısı) — ne saklanır, ne saklanmaz, ne kadar

OST-133; istemci yarısı OST-007 (Ostinato). **Bu belge hukuki görüş ya da hukuki
güvence değildir.** Toplamanın hukuka uygunluğu ve gizlilik etiketi ayrıca
değerlendirilir; rıza ve 13 yaş altı kapısı **istemcidedir** (aşağıda "Sunucunun
doğrulayamadığı"). Kaynak:
`supabase/migrations/20261204100000_motion_observations.sql`,
`supabase/functions/motion-observe/index.ts`,
`supabase/functions/_shared/motion_observation.ts`. Canlıya uygulama: H1 /
OST-CORE-002 sırası (bu depodaki PR canlıya gitmez).

## Ne saklanır

Her olay tek satır (`motion_observations`), kapalı bir sözlükle:

| Alan           | Değer                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `received_at`  | gelişin saati, SAATE yuvarlanır (veritabanı; daha ince zaman tutulmaz)                                  |
| `app_id`       | yalnız `ostinato`                                                                                       |
| `app_version`  | sürüm metni (`2.0.0`, `2.0.0+14`)                                                                       |
| `platform`     | `ios` ya da `android`                                                                                   |
| `kind`         | `counter` ya da `crash`                                                                                 |
| `counter_name` | dört ad: `first_lesson_done`, `day7_return`, `subscription_started`, `restore` (yalnız `counter`)       |
| `error_class`  | hata sınıfı adı, `[A-Za-z0-9_.]{1,80}` (yalnız `crash`)                                                 |
| `frames`       | en çok 20 çerçeve: uygulamanın kendi `package:ostinato/…` dosyası, satır no, işlev adı (yalnız `crash`) |

Doğrulama iki katlıdır: uç fonksiyon (`motion_observation.ts`) ve tablonun CHECK
kısıtları aynı desenleri kullanır; biri atlansa diğeri satırı reddeder.

**Sözlüğün kapsamı (dürüst sınır):** sayaç adları, uygulama kimliği, platform ve
tür **kapalı listedir**. Çökme olayında `error_class` ve `fn` kapalı liste
DEĞİL, **şekil denetimidir** (harf/rakam/nokta, uzunluk sınırı): sahte bir
istemci bu alanlara en çok 80 karakterlik rastgele harf-rakam metni yazabilir.
Satırda yine serbest cümle, boşluklu mesaj (`error_class` için), kimlik ya da
adres taşıyan alan yoktur; istemci tarafında sabit bir hata sınıfı listesi varsa
sunucuda da listeye çevrilebilir (OST-007 ile).

## Ne saklanmaz

Hesap kimliği, cihaz kimliği, reklam kimliği, IP adresi (sunucu hiç okumaz),
hata **mesajı**, serbest metin, kullanıcı girdisi, ses, kişisel veri, uygulama
dışı (Flutter, Dart çekirdeği, yerel yol) yığın çerçeveleri (sunucu düşürür).
Satırda cihazla ilişki kuran bir alan yoktur.

**Platform günlükleri bu belgenin dışındadır:** Supabase'in kapı/edge katmanı
kendi istek günlüğünü (adres, user-agent dahil) projenin denetlemediği bir
süreyle tutabilir. Bu kod adresi hiç okumaz ve saklamaz, ama "IP hiçbir yerde
yoktur" denemez; satır zamanının saate yuvarlanması, günlüğe erişimi olan
birinin bir satırı bir isteğe eşlemesini zorlaştırmak içindir. Gizlilik etiketi
bu ayrımı yansıtmalıdır.

## Hız tavanları (TAHMİN, ölçülmedi)

UTC günü başına cihaz başı **50** olay; genel tavan ikidir ve birbirinden
bağımsız tükenir: ürün sayaçları için **20.000**/gün (`g:all`), çökme olayları
için ayrı ve daha düşük **1.000**/gün (`g:crash`; bir çökme satırı sayaç
satırından çok büyüktür). Çökme, sayaç tavanından çekmez; biri dolsa diğeri
akmaya devam eder. Hepsi satırı yazan işlemle birlikte atomik alınır, tavanda
satır yazılmaz (429, `Retry-After`). Cihaz anahtarı, kurulumda bir kez üretilen rastgele 128 bit
işaretin **günlük tuzlu özetidir** (OST-075'in tuz tablosu: günlük rastgele tuz,
2 gün sonra silinir); işaretin kendisi hiçbir yerde saklanmaz, sayaç yalnız özet
ve sayıdır. Yeni sır ya da ortam değişkeni yoktur. Bu sayılar bir **tahmindir**:
meşru bir cihaz günde birkaç olay gönderir; üretimde 429 oranına bakılıp
ayarlanır.

## Saklama: hedef en çok 30 gün

`motion_purge_old_observations()` argümansızdır; 30 günden **kesin eski** satırı
siler (tam 30 gün olan kalır), eski gün sayaçlarını da siler. İki yol vardır:
(1) günlük zamanlama (`motion_schedule_observation_purge()`, pg_cron, 03:41 UTC)
migration tarafından **çağrılmaz**: canlıda pg_cron'u açmak ve işlevi çağırmak
ayrı, onaylı bir (H1) işlemdir; (2) her UTC gününün ilk olayı yazılırken aynı
silme işlevi de çalışır, böylece olay geldikçe tablo cron'dan bağımsız
temizlenir. Hiç olay gelmeyen bir dönemde eski satırlar bir sonraki olaya ya da
cron'a kadar kalır; kesin 30 gün sözü ancak pg_cron açıldıktan sonra
verilebilir. Canlıya uygulama sırasında pg_cron adımı yapılmadan kanal
açılmamalıdır.

## Sınırlar (dürüst liste)

- **Sunucunun doğrulayamadığı:** rıza (analitik/çökme gönderimi için) ve "13
  altında kapalı" kuralı. İstek yaş ya da kimlik taşımaz, sunucu bunu bilemez;
  yalnız istemci kapısı vardır (OST-007). Hukuk teyidi Denetim Mağaza notundan.
- **Sahte kurulum işareti:** işareti uyduran biri cihaz tavanını aşabilir;
  tabloyu yalnız genel tavanlar sınırlar. Bir genel tavan dolarsa o türden
  gerçek olaylar da ertesi UTC güne dek 429 alır (sahte çökme seli gerçek
  çökmeleri keser, ama sayaçları kesmez) (gözlem kaybı kabul; ödeme ve öğrenme yolu bu
  kanala bağlı değildir). IP bloğu tavanı bilerek eklenmedi (IP hiç okunmaz).
- **Hata davranışı:** sınırlayıcı ya da veritabanı arızasında olay kaybolur
  (503, fail-closed).
- **Tablo boyutu, en kötü durum (tahmin, ölçülmedi):** bir çökme satırı 20
  çerçeve × ≈235 bayt ≈ 4,7 KB'a kadar çıkabilir (sahte istemci rastgele metinle
  doldurabilir, sıkışmaz). Çökme tavanı 1.000/gün olduğundan en kötü çökme
  yükü ≈1.000 × 4,7 KB × 30 gün ≈ 141 MB (dizin ve ek yük hariç). Sayaç
  satırları küçüktür (20.000/gün × 30 gün ≈ 600.000 satır, birkaç yüz bayttan
  az); bu da ayrıca ölçülmedi. Bu veritabanı ortak Motion projesindedir; dolarsa
  hesap ve ödeme yollarını da etkiler. Her iki tavan da tahmindir; canlıda tablo
  boyutuna ve 429 oranına bakılır.
- **Ağ düzeyi hız sınırı yok:** uç, kimliksiz olduğundan tavan dolduktan sonra
  da her istek bir veritabanı çağrısı yapar (tek satırda sıraya girer); sel,
  meşru çağrıları 503'e çevirebilir. Birinci hat koruma platform/WAF
  düzeyindedir.
- **Yerelde kanıtlandı, bulutta denenmedi.**

## Doğrulama

`supabase/tests/motion_observations.sql` (RLS ve izinler, CHECK'ler, atomik
tavanlar, işaretin saklanmaması, 30 gün sınırı) ·
`_shared/motion_observation_test.ts` (CI) ·
`tests/local/observation_local_test.ts` (uç, 429, paralel genel tavan, çökme tavanının sayaçtan bağımsız tükenmesi).
