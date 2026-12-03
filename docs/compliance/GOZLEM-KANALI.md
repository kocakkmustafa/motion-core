# Gözlem kanalı (sunucu yarısı) — ne saklanır, ne saklanmaz, ne kadar

OST-133; istemci yarısı OST-007 (Ostinato). **Bu belge hukuki görüş ya da hukuki
güvence değildir.** Toplamanın hukuka uygunluğu ve gizlilik etiketi ayrıca
değerlendirilir; rıza ve 13 yaş altı kapısı **istemcidedir** (aşağıda "Sunucunun
doğrulayamadığı"). Kaynak: `supabase/migrations/20261204100000_motion_observations.sql`,
`supabase/functions/motion-observe/index.ts`,
`supabase/functions/_shared/motion_observation.ts`. Canlıya uygulama: H1 /
OST-CORE-002 sırası (bu depodaki PR canlıya gitmez).

## Ne saklanır
Her olay tek satır (`motion_observations`), kapalı bir sözlükle:

| Alan | Değer |
|---|---|
| `received_at` | gelişin zamanı (veritabanı) |
| `app_id` | yalnız `ostinato` |
| `app_version` | sürüm metni (`2.0.0`, `2.0.0+14`) |
| `platform` | `ios` ya da `android` |
| `kind` | `counter` ya da `crash` |
| `counter_name` | dört ad: `first_lesson_done`, `day7_return`, `subscription_started`, `restore` (yalnız `counter`) |
| `error_class` | hata sınıfı adı, `[A-Za-z0-9_.]{1,80}` (yalnız `crash`) |
| `frames` | en çok 20 çerçeve: uygulamanın kendi `package:ostinato/…` dosyası, satır no, işlev adı (yalnız `crash`) |

Doğrulama iki katlıdır: uç fonksiyon (`motion_observation.ts`) ve tablonun CHECK
kısıtları aynı desenleri kullanır; biri atlansa diğeri satırı reddeder.

## Ne saklanmaz
Hesap kimliği, cihaz kimliği, reklam kimliği, IP adresi (sunucu hiç okumaz),
hata **mesajı**, serbest metin, kullanıcı girdisi, ses, kişisel veri, uygulama
dışı (Flutter, Dart çekirdeği, yerel yol) yığın çerçeveleri (sunucu düşürür).
Satırda cihazla ilişki kuran bir alan yoktur.

## Hız tavanları (TAHMİN, ölçülmedi)
UTC günü başına cihaz başı **50** olay, genel **20.000** olay; ikisi de satırı
yazan işlemle birlikte atomik alınır, tavanda satır yazılmaz (429, `Retry-After`).
Cihaz anahtarı, kurulumda bir kez üretilen rastgele 128 bit işaretin **günlük
tuzlu özetidir** (OST-075'in tuz tablosu: günlük rastgele tuz, 2 gün sonra
silinir); işaretin kendisi hiçbir yerde saklanmaz, sayaç yalnız özet ve sayıdır.
Yeni sır ya da ortam değişkeni yoktur. Bu sayılar bir **tahmindir**: meşru bir
cihaz günde birkaç olay gönderir; üretimde 429 oranına bakılıp ayarlanır.

## Saklama: en çok 30 gün
`motion_purge_old_observations()` argümansızdır; 30 günden **kesin eski** satırı
siler (tam 30 gün olan kalır), eski gün sayaçlarını da siler. Günlük zamanlama
(`motion_schedule_observation_purge()`, pg_cron, 03:41 UTC) migration tarafından
**çağrılmaz**: canlıda pg_cron'u açmak ve işlevi çağırmak ayrı, onaylı bir
(H1) işlemdir. O zamana dek silme otomatik değildir; canlıya uygulama
sırasında bu adım yapılmadan kanal açılmamalıdır.

## Sınırlar (dürüst liste)
- **Sunucunun doğrulayamadığı:** rıza (analitik/çökme gönderimi için) ve "13
  altında kapalı" kuralı. İstek yaş ya da kimlik taşımaz, sunucu bunu bilemez;
  yalnız istemci kapısı vardır (OST-007). Hukuk teyidi Denetim Mağaza notundan.
- **Sahte kurulum işareti:** işareti uyduran biri cihaz tavanını aşabilir; tabloyu
  yalnız genel tavan sınırlar. Genel tavan dolarsa gerçek olaylar da ertesi UTC
  güne dek 429 alır (gözlem kaybı kabul; ödeme ve öğrenme yolu bu kanala bağlı
  değildir). IP bloğu tavanı bilerek eklenmedi (IP hiç okunmaz).
- **Hata davranışı:** sınırlayıcı ya da veritabanı arızasında olay kaybolur (503,
  fail-closed).
- **Tablo boyutu, en kötü durum:** genel tavan dolu olsa günde 20.000 satır, 30
  günde ≈600.000 satır; çökme satırı ≈1–2 KB olabilir (en kötü ≈1 GB). Gerçek
  boyut ölçülmedi; canlıda tablo boyutuna ve 429 oranına bakılır.
- **Yerelde kanıtlandı, bulutta denenmedi.**

## Doğrulama
`supabase/tests/motion_observations.sql` (RLS ve izinler, CHECK'ler, atomik
tavanlar, işaretin saklanmaması, 30 gün sınırı) · `_shared/motion_observation_test.ts`
(CI) · `tests/local/observation_local_test.ts` (uç, 429, paralel genel tavan).
