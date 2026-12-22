# Hız Sınırı Sayacı: `motion_rate_limit_unavailable` (OST-201)

**Statü:** taslak · maliyet 0 USD · canlı okuma bu belgeyle yapılmadı (aşağıdaki "Doğrulanmadı" listesi). Amaç: edge hız sınırlayıcısının kendisi çalışmadığında yazılan tek satırı haftalık turda okumak; sayaç, eşik ve alarm yolu yazılı olsun.

## 1. Olay nedir
Kod: `supabase/functions/_shared/motion_edge_rate_limit.ts`, işlev `rateLimitRefusal` (satır 69).
- Sınırlayıcı çağrısı `admin.rpc("motion_edge_rate_slot", ...)` (satır 76-81). Hata dönerse `seconds` boş kalır (satır 82); çağrı istisna fırlatırsa yine boş kalır (satır 83-85).
- Satır yazılır (satır 86-95) şu durumlarda: `seconds` bir sayı değilse, tam sayı değilse ya da 0'dan küçükse. Yani RPC hatası, ağ hatası ve geçersiz yanıt aynı sayılır. Testler: `supabase/functions/tests/store_rate_limit_test.ts:540` (null, metin, kesirli, negatif, nesne, boolean, ağ hatası).
- Satır: `console.error(JSON.stringify({event: "motion_rate_limit_unavailable", endpoint: rate.endpoint}))` (satır 91-94). Yalnız iki alan: `event` ve `endpoint`.
- `endpoint` sabit bir sabittir: `RateLimit.endpoint` değerleri satır 26, 31, 44, 49'daki dört `export const` içinde yazılıdır. Satıra kullanıcı kimliği, IP, belirteç ya da istek gövdesi girmez (satır 89-90 yorumu aynı şeyi söyler; test: `store_rate_limit_test.ts:331-333` satırın tam metnini sabitler).
- Çağıran ne yapar: işlev `null` döner (satır 95); çağıran `if (refused) return refused;` ile devam eder, istek sürer. Bu, kodda kayıtlı karardır (satır 62-67 yorumu: "fail-open", ödeme yapan müşteri kilitlenmesin).
- Sınır aşıldığında (`seconds > 0`) yazılan satır bu değildir; o durum 429 `rate_limited` yanıtıdır (satır 98-101) ve bu sayaca girmez.

## 2. Sınırlayıcıyı kullanan uçlar
Dört uç vardır. Hepsi önce belirteci doğrular, sonra sınırlayıcıyı çağırır; yani satır yalnız doğrulanmış istekte yazılır. Beklenen karar: sınırlayıcı yokken istek devam eder; hiçbir uçta sınırlayıcı yüzünden reddedilmez (aynı veritabanı arızası sonraki adımda yine 503 verebilir, örnek `motion-check-membership/index.ts:105`).

| Uç (günlükteki `endpoint`) | Fonksiyon | Çağrı yeri | Sınırlayıcı yokken | Sabitleyen test |
|---|---|---|---|---|
| `check-membership` | `motion-check-membership` | `index.ts:87-92` | devam eder | `store_rate_limit_test.ts:495`, `:540` |
| `verify-purchase` | `motion-verify-purchase` | `index.ts:85-90` | devam eder | `store_rate_limit_test.ts:522` |
| `offer-eligibility` | `motion-offer-eligibility` | `_shared/motion_offer_eligibility.ts:71-72` (bağlantı: `motion-offer-eligibility/index.ts:35-40`) | devam eder | `store_rate_limit_test.ts:1013` |
| `delete-account` | `motion-delete-account` | `index.ts:72-77` | devam eder | `store_rate_limit_test.ts:1013` |

Kodda kayıtlı gerekçe tektir (`_shared/motion_edge_rate_limit.ts:62-67` yorumu): uçlar zaten aynı veritabanına bağlıdır ve bozuk bir sınırlayıcı ödeme yapan müşteriyi kilitlememelidir. Dört uç aynı işlevi kullandığı için davranış dördünde de aynıdır. Hesap silme yolunun kesilmemesi için ayrı bir gerekçe kodda yazılı değildir.

### Depo arızasında bugünkü yanıtlar (O2-047)
Sınırlayıcı tek başına bozulursa dört uç da normal yanıtını verir. Sonraki adımlar kapalı tarafa düşer: başarısız bir adımdan üyelik, satın alma, deneme teklifi ya da silme makbuzu çıkmaz. Sabitleyen testler: `store_rate_limit_test.ts` içindeki `O2-047` testleri (hata yanıtı, 503 ve bağlantı yok; her biri ayrı), gerçek veritabanında `tests/local/store_rate_limit_local_test.ts`.

| Uç | Kota (10 dk) | Yalnız sınırlayıcı bozuk | Bütün veritabanı bozuk | Auth yanıt vermiyor | Mağaza yanıt vermiyor |
|---|---|---|---|---|---|
| `check-membership` | 90 | normal yanıt | 503 `membership_unavailable`, mağazaya sorulmaz | 503 `server_unavailable` | 503 `store_unavailable` (taze ya da başka geçerli satır yoksa) |
| `verify-purchase` | 30 | normal yanıt | 503 `verification_write_failed`, yazma yok; yeniden denenebilir | 401 `unauthorized` | 503 `store_unavailable` |
| `offer-eligibility` | 30 | normal yanıt | 503 `server_unavailable`, teklif ve imza yok | 401 `unauthorized` | mağazaya sormaz |
| `delete-account` | 5 | normal yanıt | silme sürer (yalnız Auth'a bağlıdır) | 401 `unauthorized`; silme adımında hata: 500 `deletion_failed`, makbuz yok, deneme kotadan düşer | mağazaya sormaz |

Hata yanıtları yalnız sabit `error` kodunu taşır; kimlik, e-posta, belirteç, satın alma belirteci ve ayar adı ne yanıta ne günlüğe girer. Deneme defteri okunamazsa `check-membership` yanıtı sürer, `motionPlusTrialAvailable` `false` olur.

Kapsam dışı: iki uç (`motion-observe`, `motion-parental-consent`) bu işlevi çağırmaz ve bu satırı yazmaz; sınırları kendi veritabanı çağrılarındadır ve o çağrı hata verdiğinde istek sürmez.
- `motion-observe` kimliksizdir: `motion-observe/index.ts:65-72` ve `_shared/motion_observation.ts:244-247` (yanıt 503, gözlem kaydedilmez, ayrı bir `motion_observation_failed` satırı yazılır).
- `motion-parental-consent` içinde belirteç isteyen "request" eylemi (`handleRequest`, satır 270; belirteç denetimi 276-296): günlük e-posta sınırı çağrısı hata verirse yanıt 503'tür (`motion-parental-consent/index.ts:376-379`). Aynı ucun öbür eylemleri bu belgenin konusu değildir.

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
- Bugün otomatik alarm yoktur. Haftalık okuma bir gelenektir, zamanlanmış iş değildir; unutulursa kimse uyarılmaz.
- Fonksiyon günlüklerinin saklama süresi plana bağlıdır: doğrulanmadı. Süre 7 günden kısaysa haftalık tur satırları kaçırabilir.
- Satırlar hız sınırlayıcının hatasıdır; 429 oranı ayrı bir göstergedir ve bu belgenin konusu değildir.

## Doğrulanmadı
- Canlı proje üzerinde örnek okuma koşulmadı (OST-201 kabulünün ikinci yarısı; kurucunun makinesinde yapılacak).
- Fonksiyon günlüklerinin saklama süresi.
- 3. bölümdeki sorgunun panelde yazıldığı gibi çalışıp çalışmadığı (`regexp_extract`, `timestamp_trunc`, `like` kullanımı).
