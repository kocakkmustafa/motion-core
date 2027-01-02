# Hız Sınırı Sayacı: `motion_rate_limit_unavailable` (OST-201)

**Statü:** taslak · maliyet 0 USD · canlı okuma bu belgeyle yapılmadı (aşağıdaki "Doğrulanmadı" listesi). Amaç: edge hız sınırlayıcısının kendisi çalışmadığında yazılan tek satırı haftalık turda okumak; sayaç, eşik ve alarm yolu yazılı olsun.

## 1. Olay nedir
Kod: `supabase/functions/_shared/motion_edge_rate_limit.ts`, işlev `rateLimitRefusal` (satır 77).
- Sınırlayıcı çağrısı `admin.rpc("motion_edge_rate_slot", ...)` (satır 84-89). Çağrının süre sınırı 3 saniyedir (`RATE_SLOT_TIMEOUT_MS`, satır 61): o sürede tamamlanmayan yanıt da hata sayılır. Hata dönerse `seconds` boş kalır (satır 90); çağrı istisna fırlatırsa yine boş kalır (satır 91-93).
- Satır yazılır (satır 94-105) şu durumlarda: `seconds` bir sayı değilse, tam sayı değilse ya da 0'dan küçükse. Yani RPC hatası, ağ hatası, süre aşımı ve geçersiz yanıt aynı sayılır. Testler: `supabase/functions/tests/store_rate_limit_test.ts:556` (null, metin, kesirli, negatif, nesne, boolean, ağ hatası) ve aynı dosyada adı `O2-047-F: a quota store that does not answer in time` ile başlayan test (süre aşımı).
- Satır: `console.error(JSON.stringify({event: "motion_rate_limit_unavailable", endpoint: rate.endpoint}))` (satır 99-102). Yalnız iki alan: `event` ve `endpoint`.
- `endpoint` sabit bir sabittir: `RateLimit.endpoint` değerleri satır 27, 32, 45, 50'daki dört `export const` içinde, beşincisi `_shared/motion_ostinato_progress.ts` içinde (`OSTINATO_PROGRESS_RATE`), aile planının üç sayacı `_shared/motion_family_plan.ts` içinde (`FAMILY_RATE`, `FAMILY_JOIN_RATE`, `FAMILY_INVITE_RATE`) yazılıdır. Satıra kullanıcı kimliği, IP, belirteç ya da istek gövdesi girmez (satır 97-98 yorumu aynı şeyi söyler; test: `store_rate_limit_test.ts:348-349` satırın tam metnini sabitler).
- Çağıran ne yapar: işlev `null` döner (satır 105); çağıran `if (refused) return refused;` ile devam eder, istek sürer. Bu, kodda kayıtlı karardır (satır 70-75 yorumu: "fail-open", ödeme yapan müşteri kilitlenmesin).
- Sınır aşıldığında (`seconds > 0`) yazılan satır bu değildir; o durum 429 `rate_limited` yanıtıdır (satır 108-111) ve bu sayaca girmez.

## 2. Sınırlayıcıyı kullanan uçlar
Altı uç vardır. Hepsi önce belirteci doğrular, sonra sınırlayıcıyı çağırır; yani satır yalnız doğrulanmış istekte yazılır. Beklenen karar: sınırlayıcı yokken istek devam eder; hiçbir uçta sınırlayıcı yüzünden reddedilmez (aynı veritabanı arızası sonraki adımda yine 503 verebilir, örnek `motion-check-membership/index.ts:119`).

| Uç (günlükteki `endpoint`) | Fonksiyon | Çağrı yeri | Sınırlayıcı yokken | Sabitleyen test |
|---|---|---|---|---|
| `check-membership` | `motion-check-membership` | `index.ts:92-97` | devam eder | `store_rate_limit_test.ts:511`, `:556` |
| `verify-purchase` | `motion-verify-purchase` | `index.ts:131-136` | devam eder | `store_rate_limit_test.ts:538` |
| `offer-eligibility` | `motion-offer-eligibility` | `_shared/motion_offer_eligibility.ts:72-73` (bağlantı: `motion-offer-eligibility/index.ts:40-44`) | devam eder | `store_rate_limit_test.ts:1029` |
| `delete-account` | `motion-delete-account` | `index.ts:73-78` | devam eder | `store_rate_limit_test.ts:1029` |
| `family-plan`, `family-join`, `family-invite` (2027-01-02, kapalı; sınırlar `_shared/motion_family_plan.ts`) | `motion-family-plan` | `index.ts`, `handle` içinde, gövde okunmadan önce; son ikisi katılma ve davet adımında | devam eder (davet kodu 60 rastgele bit, üç yer sınırı veritabanındadır) | `family_plan_test.ts`, `limits` ile başlayan test |
| `ostinato-progress` | `motion-ostinato-progress` | `index.ts`, `handle` içinde, gövde okunmadan önce | devam eder | `ostinato_progress_test.ts`, test 24 |

Kodda kayıtlı gerekçe tektir (`_shared/motion_edge_rate_limit.ts:70-75` yorumu): uçlar zaten aynı veritabanına bağlıdır ve bozuk bir sınırlayıcı ödeme yapan müşteriyi kilitlememelidir. Altı uç aynı işlevi kullandığı için davranış altısında da aynıdır. `ostinato-progress` için (O2-083, henüz yayında değil; 10 dakikada 60, tahmin) ek dayanak: hesap başına kayıt sınırları sayaca bağlı değildir. Yanıtları `docs/sync/O2-082-D-progress-table-and-service.md` bölüm 3'tedir; aşağıdaki O2-047 tablosu yalnız ilk dört ucu anlatır. Hesap silme yolunun kesilmemesi için ayrı bir gerekçe kodda yazılı değildir.

### Depo arızasında bugünkü yanıtlar (O2-047)
Sınırlayıcı tek başına bozulursa dört uç da normal yanıtını verir. Sonraki adımların bugünkü yanıtları tablodadır. "Hata" üç biçimdir: hata yanıtı, 503, bağlantı kurulamaması; sınırlayıcının hiç yanıt vermemesi de denenir (3 saniye sonra hata sayılır, istek sürer; O2-047-F); deneme defterinin yanıt vermemesi de denenir (yazma ve okuma ayrı ayrı en çok 3 saniye bekler, `TRIAL_LEDGER_TIMEOUT_MS`, sonra hata sayılır; P2-23 f). Öbür adımlarda yanıt vermeyen çağrı denenmedi. Sabitleyen testler: `store_rate_limit_test.ts` içindeki `O2-047` testleri. Gerçek veritabanında yalnız kotanın eşzamanlı isteklerde tutması, kota işlevinin hata vermesi (`tests/local/store_rate_limit_local_test.ts`) ve reddedilen deneme kaydı (`tests/local/membership_rows_local_test.ts`) denenir.

| Uç | Kota (10 dk) | Yalnız sınırlayıcı bozuk | Bütün tablo ve RPC çağrıları hata veriyor, Auth ayakta | Auth hata veriyor | Mağaza hata veriyor |
|---|---|---|---|---|---|
| `check-membership` | 90 | normal yanıt | 503 `membership_unavailable`, mağazaya sorulmaz | 503 `server_unavailable` | sorulan uygulamanın ya da Motion+'ın satırı doğrulanamadıysa ve `active` başka satırdan doğru olmuyorsa, ya da iptal edilmemiş satırların (en az bir tane varsa) hiçbiri doğrulanamadıysa 503 `store_unavailable`; yoksa 200 |
| `verify-purchase` | 30 | normal yanıt | mağaza satın almayı doğruladıysa 503 `verification_write_failed`, yazma yok, yeniden denenebilir; doğrulamadıysa 403 `purchase_not_verified` | 401 `unauthorized` | 503 `store_unavailable` |
| `offer-eligibility` | 30 | normal yanıt | deneme teklifi kapalıyken (O2-051) defter okunmaz: 200 imzalı ret (imza anahtarı yoksa 503 `store_not_configured`); açıkken 503 `server_unavailable`, imza yok | 401 `unauthorized` | mağazaya sormaz |
| `delete-account` | 5 | normal yanıt | silme sürer (silmeyi Auth yapar) | 401 `unauthorized`; silme adımında hata: 500 `deletion_failed`, makbuz yok, deneme kotadan düşer | mağazaya sormaz |

Auth da aynı Postgres'i kullanır: veritabanının kendisi tümden durursa beklenen, Auth sütunundaki yanıtlardır (çıkarım, denenmedi). 503 ya da bağlantı hatasında veritabanı istemcisi okumayı 1, 2 ve 4 saniye sonra yineler; yanıt yaklaşık 7 saniye gecikir. Deneme defterinin okuması yinelemelerle birlikte 3 saniyede biter.

Hata yanıtları yalnız sabit `error` kodunu taşır; kimlik, e-posta, belirteç, satın alma belirteci ve ayar adı ne yanıta ne günlüğe girer. Mağaza inceleme hesabı izni dışında `active` yalnız mağazanın doğruladığı ya da taze satırdan gelir; `anyActive`, mağazaya sorulamayan başka bir satırın son kayıtlı durumunu da sayar (bilinçli). Deneme defteri okunamazsa ya da mağazanın bildirdiği deneme deftere yazılamazsa `check-membership` yanıtı sürer, `motionPlusTrialAvailable` `false` olur. Deneme kaydı üyelik satırından önce yazılır; yazılamazsa satır "eksik doğrulandı" işaretiyle saklanır (`verified_at` = 1970-01-01, `INCOMPLETE_VERIFICATION`). İşaretli satır, mağazanın kesin yanıtı eksiksiz yazılana kadar yeniden sorulur ve o sürede deneme sunulmaz; tekrarlanan ve eşzamanlı istek de aynı alanı aynı değerle döner. Mağaza o anda yanıt vermezse tablodaki 503 geçerlidir (O2-047-F).

Kapsam dışı: iki uç (`motion-observe`, `motion-parental-consent`) bu işlevi çağırmaz ve bu satırı yazmaz; sınırları kendi veritabanı çağrılarındadır ve o çağrı hata verdiğinde istek sürmez.
- `motion-observe` kimliksizdir: `motion-observe/index.ts` (`motion_observation_failed`) ve `_shared/motion_observation.ts` (`observationResponse`) (yanıt 503, gözlem kaydedilmez, ayrı bir `motion_observation_failed` satırı yazılır).
- `motion-parental-consent` içinde belirteç isteyen "request" eylemi (`handleRequest`; önce belirteç denetlenir): günlük e-posta sınırı çağrısı (`motion_consent_mail_slot`) hata verirse yanıt 503'tür. Aynı ucun öbür eylemleri bu belgenin konusu değildir.

Bu belge o iki ucu saymaz.

## 3. Haftalık okuma
Satır, edge function günlüğüne (`console.error`, standart hata) düşer. Panel erişimi olan kişi için tarif:
1. Supabase panelinde ilgili projeyi aç, Logs Explorer'a gir.
2. Aşağıdaki sorguyu çalıştır (kaynak tablo `function_logs`; sütunlar `timestamp`, `event_message`):

```sql
select
  timestamp_trunc(timestamp, day) as gun,
  regexp_extract(event_message, r'"endpoint":"([a-z-]+)"') as endpoint,
  count(*) as satir
from function_logs
where event_message like '%motion_rate_limit_unavailable%'
  and timestamp > timestamp_sub(current_timestamp(), interval 7 day)
group by gun, endpoint
order by gun, endpoint
```
3. Sonucu haftalık kayda yaz: tarih aralığı, `endpoint` başına toplam, satır olan günler. Boş sonuç "0" diye yazılır.

Panelde zaman aralığı seçici ayrıca vardır; sorgudaki 7 günlük süzgeç ve seçicinin aynı aralıkta olduğunu kontrol et. `regexp_extract` ve `timestamp_trunc` Logs Explorer'ın SQL lehçesinde: doğrulanmadı. Sonuç dönmezse en basit hâl `select timestamp, event_message from function_logs where event_message like '%motion_rate_limit_unavailable%'` ile aynı aralıkta denenir.

## 4. Eşik ve alarm yolu (ÖNERİ)
Bu bölüm bir öneridir; koddan çıkmaz, kurucu kararı ister.
- Normal: bir haftada 0 satır. Herhangi bir satır, sınırlayıcı deposuna o hafta en az bir kez ulaşılamadığı ya da deponun geçersiz yanıt verdiği anlamına gelir.
- Basamaklar: haftada 1-9 satır: haftalık kayda not düş. 10 ya da daha çok satır, ya da art arda iki veya daha çok günde satır: olay say ve tüketen uygulamanın olay (incident) kılavuzunu aç.
- Otomatik alarm O2-099 ile yazıldı ve kapalı gelir: `docs/94-SAGLIK-ALARMI.md`. Açılana kadar haftalık okuma bir gelenektir, zamanlanmış iş değildir; unutulursa kimse uyarılmaz. Alarm açıkken aynı arıza ayrıca on dakikada en çok bir satırla sayılır; bu belgedeki günlük satırı değişmez.
- Fonksiyon günlüklerinin saklama süresi plana bağlıdır: doğrulanmadı. Süre 7 günden kısaysa haftalık tur satırları kaçırabilir.
- Satırlar hız sınırlayıcının hatasıdır; 429 oranı ayrı bir göstergedir ve bu belgenin konusu değildir.

## Doğrulanmadı
- Canlı proje üzerinde örnek okuma koşulmadı (OST-201 kabulünün ikinci yarısı; kurucunun makinesinde yapılacak).
- Fonksiyon günlüklerinin saklama süresi.
- 3. bölümdeki sorgunun panelde yazıldığı gibi çalışıp çalışmadığı (`regexp_extract`, `timestamp_trunc`, `like` kullanımı).
