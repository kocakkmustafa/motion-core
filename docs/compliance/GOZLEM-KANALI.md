# Gözlem kanalı (sunucu yarısı) — ne saklanır, ne saklanmaz, ne kadar

OST-133; istemci yarısı OST-007 (Ostinato). **Bu belge hukuki görüş ya da hukuki
güvence değildir.** Toplamanın hukuka uygunluğu ve gizlilik etiketi ayrıca
değerlendirilir; rıza ve yaş kapısı **istemcidedir** (aşağıda "Sunucunun
doğrulayamadığı"). Alanların, izinlerin, alıcının ve sürelerin tek listesi
`supabase/functions/_shared/motion_observation_fields.v1.json` dosyasıdır;
testler kodu, tabloyu ve giden raporu bu listeye bağlar (O2-097). Kaynak:
`supabase/migrations/20261204100000_motion_observations.sql`,
`supabase/functions/motion-observe/index.ts`,
`supabase/functions/_shared/motion_observation.ts`. Canlıya uygulama: H1 /
OST-CORE-002 sırası (bu depodaki PR canlıya gitmez).

## Kapalı gelir (O2-097)

`MOTION_OBSERVE_MODE` yoksa ya da tanınmayan bir değerse kanal kapalıdır: yanıt
503 `observation_off`, gövde okunmaz, hiçbir şey yazılmaz ve gönderilmez.
`crash` yalnız çökme raporunu açar, `all` sayaçları da. Dağıtım tek başına
kanalı açmaz.

## Kimden

Yalnız uygulamada beyan ettiği yaşa göre **18 yaşında ya da daha büyük** olan ve
raporu **kendisi açan** kişiden. Yaşı bilinmeyen, 18'den küçük, veli onayı
bekleyen ya da reddedilen kişiden ve başka bir hesabın verdiği izinle hiçbir şey
gönderilmez. İstek bunu `permission` alanıyla söyler: çökme için
`adult_crash_v1`, sayaç için `adult_usage_v1`. Birine verilen izin ötekine
geçmez. Alan yoksa ya da başka bir değerse istek 400 alır; alan saklanmaz.

## Kime (alıcı)

1. **Kendi tablomuz** (`motion_observations`): her zaman; yalnız sunucu rolü okur.
2. **Bir hata hizmeti:** varsayılan olarak **yoktur**.
   `MOTION_OBSERVE_RECIPIENT_DSN` girilince, tabloya yazılmış her çökme raporu
   Sentry zarf biçimiyle bir kez iletilir; sayaçlar iletilmez.
   - İletilen alanlar listede tek tek yazılıdır: uygulama sürümü, platform, hata
     sınıfı, uygulamanın kendi çerçeveleri, saate yuvarlanmış zaman ve yalnız o
     rapora ait rastgele kimlik.
   - Kurulum işareti, kullanıcı, IP adresi ya da istek başlığı iletilmez.
     Bağlantıyı telefon değil sunucu kurar. Hizmet, raporun geldiği anı bilir.
   - Hizmet yanıt vermezse rapor yinelenmez; satır tabloda kalır.
   - Adres biçimi yanlışsa çökme raporu 503 alır, saklanmaz ve günlüğe adressiz
     tek satır yazılır.
   - Alıcı varken çökme tavanı günde **150**'ye iner (ücretsiz planın aylık 5.000
     hakkı: 31 gün × 150 = 4.650).

## Ne saklanır

Her olay tek satır (`motion_observations`), kapalı bir sözlükle:

| Alan           | Değer                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `received_at`  | gelişin saati, SAATE yuvarlanır (veritabanı; daha ince zaman tutulmaz)                                  |
| `app_id`       | yalnız `ostinato`                                                                                       |
| `app_version`  | sürüm ve yapı numarası (`2.0.0`, `2.0.0+14`); harf kabul edilmez                                        |
| `platform`     | `ios` ya da `android`                                                                                   |
| `kind`         | `counter` ya da `crash`                                                                                 |
| `counter_name` | dört ad: `first_lesson_done`, `day7_return`, `subscription_started`, `restore` (yalnız `counter`)       |
| `error_class`  | hata sınıfı adı, `[A-Za-z0-9_.]{1,80}` (yalnız `crash`)                                                 |
| `frames`       | en çok 20 çerçeve: uygulamanın kendi `package:ostinato/…` dosyası, satır no, işlev adı (yalnız `crash`) |

Doğrulama iki katlıdır: uç fonksiyon (`motion_observation.ts`) ve tablonun CHECK
kısıtları. O2-097'den beri uç fonksiyon daha sıkıdır: sürümde yalnız sayı, işlev
adında yalnız Dart'ın kendi boşlukları (`new X`, `<anonymous closure>`) geçer.
Sürüm üç parçadır, satır numarası en çok 99.999'dur. Bir adın içinde telefon,
IP adresi, kimlik ya da jeton biçimi varsa (araya nokta, tire ya da alt çizgi
girse de altı rakam, dört parçalı adres, UUID, rakam içeren 16 ve daha uzun
harf-rakam dizisi) istek reddedilir; uygulama böyle adları göndermeden önce
kendisi atmalıdır.

**Sözlüğün kapsamı (dürüst sınır):** sayaç adları, uygulama kimliği, platform ve
tür **kapalı listedir**. Çökme olayında `error_class` ve `fn` kapalı liste
DEĞİL, **şekil denetimidir** (harf/rakam/nokta, uzunluk sınırı): sahte bir
istemci bu alanlara en çok 80 karakterlik, boşluksuz bir sözcük yazabilir.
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

**Aynı sayaç tablosundaki alarm satırları (O2-099):** `n:` ve `h:` ile başlayan
satırlar sağlık alarmınındır: arızanın adı ve zamanı, kişi ya da cihaz bağı yok.
Alarm kapalıyken yazılmaz. `h:` satırları (en çok on kadar) alarmın durumudur ve
günlük temizliğe girmez (`docs/94-SAGLIK-ALARMI.md`).

## Hız tavanları (TAHMİN, ölçülmedi)

UTC günü başına cihaz başı **50** olay; genel tavan ikidir ve birbirinden
bağımsız tükenir: ürün sayaçları için **20.000**/gün (`g:all`), çökme olayları
için ayrı ve daha düşük **1.000**/gün (`g:crash`; bir çökme satırı sayaç
satırından çok büyüktür). Çökme, sayaç tavanından çekmez; biri dolsa diğeri
akmaya devam eder. Hepsi satırı yazan işlemle birlikte atomik alınır, tavanda
satır yazılmaz (429, `Retry-After`). Cihaz anahtarı, kurulumda bir kez üretilen rastgele 128 bit
işaretin **günlük tuzlu özetidir** (OST-075'in tuz tablosu: günlük rastgele tuz,
2 gün sonra silinir); işaretin kendisi hiçbir yerde saklanmaz, sayaç yalnız özet
ve sayıdır; bunun için sır gerekmez. Bu sayılar bir **tahmindir**:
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
açılmamalıdır. Kanal sonradan kapatılırsa olay gelmediği için (2) çalışmaz:
satırları yalnız pg_cron siler; o yoksa temizlik elle çağrılır.

Bu süre tablo içindir. Veritabanı yedeği, silinen satırı yedeğin kendi ömrü kadar
daha tutar. Alıcı hizmette saklama en çok 30 gün olmalıdır; bunu kod sağlayamaz,
hizmet seçilirken planından okunur. Satırda kişi ya da cihaz bağı olmadığı için
tek bir kişinin kayıtları seçilip silinemez.

## Sınırlar (dürüst liste)

- **Sunucunun doğrulayamadığı:** rıza (analitik/çökme gönderimi için) ve yaş.
  İstek kimlik taşımaz; `permission` alanı istemcinin beyanıdır, kapı yalnız
  istemcidedir (OST-007, O2-098). Hukuk teyidi Denetim Mağaza notundan.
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
`tests/observation_channel_test.ts` (CI: örnek kayıtta kişisel veri 0, kapalı
başlangıç, bu makinedeki deneme alıcısı, alan listesi) ·
`tests/local/observation_local_test.ts` (uç, 429, paralel genel tavan, çökme tavanının sayaçtan bağımsız tükenmesi).
