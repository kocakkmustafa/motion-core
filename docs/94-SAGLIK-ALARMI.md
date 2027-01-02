# Sağlık ve kota alarmı (O2-099)

**Statü:** kod ve testler hazır, kapalı gelir · maliyet 0 USD · yeni tablo, migration ya da ücretli hizmet yok · canlıda denenmedi.

Kaynak: `supabase/functions/motion-health-alarm/index.ts`, `_shared/motion_health_alarm.ts` (koşullar, metinler, durum), `_shared/motion_health_note.ts` (istek anındaki not), `tools/health_alarm/watch.py` (dışarıdan bekçi). Sayaç tablosu O2-097'nindir (`motion_observation_counters`); ikinci bir kanal açılmadı.

## Nasıl çalışır
1. Bekçi (`.github/workflows/health-alarm.yml`) her 30 dakikada alarm işlevini bir kez çağırır. Bekçi izlediği projenin dışındadır; veritabanı durunca o durmaz.
2. İşlev koşullara bakar, daha önce söylenenle karşılaştırır ve yalnız **değişiklik** varsa tek e-posta yollar.
3. E-posta, veli onayı e-postalarıyla aynı göndericiden tek alıcıya gider (aşağıda "Gönderici ve yedeği").

## Hangi durum alarm verir
| Koşul | Nasıl anlaşılır | Ne zaman biter |
|---|---|---|
| Hız sınırı çalışmıyor (OST-201) | denetim anında sınırlayıcı iki denemede de yanıt vermedi ya da yazamadı; ya da son bir saatte iki ayrı on dakikalık aralıkta istek sırasında hata verdi | bir saat hatasız |
| Giriş hizmeti yanıt vermiyor | Auth sağlık adresi iki denemede de yanıt vermedi | bir saat hatasız |
| Çökme ve kullanım kayıtları yazılamıyor | son 24 saatte iki ayrı aralıkta `motion-observe` yazamadı | 24 saat hatasız |
| Çökme raporları hata hizmetine ulaşmıyor | son 24 saatte iki ayrı aralıkta iletim başarısız; ya da kanal açıkken adres biçimi yanlış | 24 saat hatasız |
| Günlük çökme raporu, kullanım sayacı ya da veli e-postası hakkı | o günün sayısı hakkın yüzde 80'ine ulaştı | UTC gün dönünce (sayı arada düşse de) |
| Veritabanı yanıt vermiyor ya da yazmıyor | okuma ya da yazma iki denemede de başarısız | sonraki sağlam denetim |

Tek bir on dakikalık aksama alarm değildir; günlük e-postada sayılır.

**Kapsam dışı:** veritabanı boyutu ve barındırma planının kendi kotaları (yeni bir veritabanı işlevi ister; dolup yazmayı kesen veritabanı yine de "yazmıyor" diye bildirilir), mağaza hizmetleri, 429 oranı, veli e-postasının tek tek hataları. Bir hak, UTC gün dönmeden önceki son denetimden sonra dolarsa bildirilmez; yeni günde sayaç zaten sıfırdır.

## Olay başına bir alarm
- İstek sırasında hata olunca on dakikada en çok bir satır yazılır (`n:<kaynak>:<aralık>`), istek sayısı ne olursa olsun. İstek bunu beklemez. Satırda kişi, cihaz, adres yoktur.
- Söylenen koşul `h:open:<koşul>` satırıyla tutulur. Satır varken ikinci e-posta gitmez; gidip gelen bir arıza tek olaydır.
- Aynı anda gelen iki denetimden biri çalışır (`h:run` satırı). Beş dakikadan sık çağrı hiçbir şey yapmaz.
- Veritabanı yokken durum tutulamaz. O zaman tekrarı bekçi önler: bu kesintinin e-postası gittiyse `{"previous":"store_down"}` der. Başka bir nedenle kötü biten çalışma (`failed`) kesinti e-postasını engellemez.

## Alarm susarsa
| Ne susar | Kim fark eder |
|---|---|
| İşlev kapalı, silinmiş, ayarı eksik ya da yanıt vermiyor | bekçi kırmızı olur (art arda gelenlerin yalnız ilki); GitHub, zamanlama satırını son değiştiren kullanıcıya, onun bildirim ayarına göre e-posta yollar |
| SMTP hesabı ya da alıcı e-postayı kabul etmiyor | işlev 503 `mail_failed` verir, aynı yoldan bekçi kırmızı olur |
| Bekçinin zamanlaması durur (GitHub, 60 gün hareketsiz genel depoda durdurur) | günlük "Sağlık alarmı çalışıyor" e-postası gelmez (Türkiye saatiyle 08.00'den sonraki ilk denetim) |
| Bekçi 3 saatten uzun durup yeniden başlar | ilk e-posta "ALARM SUSMUŞTU" diye aralığı yazar |
| E-posta kabul edilir ama kutuya düşmez (istenmeyen klasörü, geri dönen ileti) | yalnız günlük e-postanın yokluğu gösterir |

## Alıcıya ulaşılamazsa
Sunucu e-postayı kabul etmeden hiçbir şey "söylendi" sayılmaz. Sonraki denetim (30 dakika) aynı haberi yeniden yollar; başlayan uyarı, biten uyarı, günlük e-posta ve susma haberi için aynıdır. İlk başarısız çalışma kırmızıdır, sonrakiler yeşil görünür: yeşil, düzeldi demek değildir. Uyarı söylenemeden biterse yalnız günlük e-postadaki sayıda görünür. Günlüğe hata sınıfı, aşama ve yanıt kodu yazılır; adres yazılmaz.

Seyrek bir durum: e-posta kabul edilir ama durum yazılamazsa (`state_not_saved`) sonraki denetim aynı haberi ikinci kez yollayabilir.

## Ayarlar (yalnız ad; değer depoya, nota ya da günlüğe girmez)
| Yer | Ad | Ne |
|---|---|---|
| Sunucu sırrı | `MOTION_HEALTH_ALARM_MODE` | yalnız `on` açar; yoksa ya da başka değerse kapalı, istek anında not da yazılmaz |
| Sunucu sırrı | `MOTION_HEALTH_ALARM_TO` | tek alıcı, yalnız adres |
| Sunucu sırrı | `MOTION_HEALTH_ALARM_KEY` | bekçinin anahtarı, en az 32 karakter |
| Sunucu sırrı | `MOTION_SMTP_*`, `MOTION_MAIL_FROM` | vardır; veli e-postalarınınki |
| Sunucu ayarı | `MOTION_MAIL_SENDER`, `MOTION_AMAZON_SMTP_*` | yedek gönderici (aşağıda); yoksa Google |
| GitHub sırrı | `HEALTH_ALARM_URL`, `HEALTH_ALARM_KEY` | işlevin tam adresi ve aynı anahtar |
| GitHub değişkeni | `HEALTH_ALARM_WATCH` | yalnız `on` bekçiyi çalıştırır |

İşlevde `verify_jwt` kapalıdır (`supabase/config.toml`); kapı `x-health-alarm-key` başlığıdır.

## Gönderici ve yedeği
Sunucu işlevlerinin yazdığı her e-posta (veli onayı ve bu alarm) tek yerden çıkar: `_shared/motion_smtp.ts`. Giriş e-postaları (kayıt doğrulama, parola yenileme) buradan geçmez; onları giriş hizmeti kendi panelindeki SMTP ayarıyla yollar.

| `MOTION_MAIL_SENDER` | Gönderici | Ayarları |
|---|---|---|
| yok, boş ya da `google` | Google Workspace | `MOTION_SMTP_HOST`, `_PORT`, `_TLS`, `_USER`, `_PASSWORD` |
| `amazon` | Amazon SES (yedek) | `MOTION_AMAZON_SMTP_HOST` (`email-smtp.<bölge>.amazonaws.com`), `_PORT` (465 ya da 2465; yoksa 465), `_TLS`, `_USER`, `_PASSWORD` (SES'in SMTP kullanıcısı) |
| başka bir değer | hiçbiri: e-posta çıkmaz, günlük ayarın adını yazar | |

- Gönderen adresi ikisinde de `MOTION_MAIL_FROM`'dur; yedek kullanılmadan önce alan adı orada da doğrulanmış olmalıdır.
- Geçiş elle yapılır; kod ayarı her e-postada yeniden okur, yeni işlev sürümü gerekmez. Geçişten sonraki ilk e-postanın başlığından hangi hizmetten geldiğine bakılır. Kendiliğinden geçiş yoktur: yanıtı kaybolan bir e-posta ikinci kez gidebilirdi ve hangi hizmetin adresi gördüğü belirsiz kalırdı.
- Önce yedeğin ayarları girilir, en son `MOTION_MAIL_SENDER`. Geri dönüş: bu tek ayar silinir.
- Google durduğunda alarm e-postası da çıkamaz; bunu bekçi söyler ("Alarm susarsa", ikinci satır).

**Doğrulanmadı:** Amazon'da gerçek hesap, gerçek gönderim. Testler iki göndericiyi bu makinedeki SMTP sunucularıyla dener.

## Kapatma
`HEALTH_ALARM_WATCH` değişkenini sil (bekçi durur), sonra `MOTION_HEALTH_ALARM_MODE` sırrını sil (işlev ve notlar durur). Yalnız ikincisi silinirse bekçi bunu susma sayar ve kırmızı olur. `n:` ve `h:` ile başlayan satırlar kalabilir; kişiye bağlı değildir.

## Doğrulama
`supabase/functions/tests/health_alarm_test.ts` (CI: olay başına bir e-posta, kotalar, günlük e-posta, susma, ulaşılamayan alıcı, bu makinede gerçek SMTP konuşması) · `tests/local/health_alarm_local_test.ts` (gerçek yerel veritabanı) · `tools/health_alarm/test_watch.py` (bekçi).

**Doğrulanmadı:** gerçek alıcı, canlı proje, GitHub'ın kırmızı çalışma için e-posta yollaması ve zamanlamanın gecikmesi. Eşikler tahmindir.
