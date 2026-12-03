# Motion hesabı — 13+ yaş, veli onayı ve kısa saklama profili

21 Ekim 2026 kurucu kararlarının Core uygulaması: beş Motion app'i global pazarda
13+ gençler dahil; saklama kısa profil. **Bu belge hukuki görüş değildir.** Ülke
yaş tablosu mühendislik varsayılanıdır; mağaza başvurusundan önce hukuk
incelemesi gerekir. Kaynak: `packages/motion_account/lib/src/motion_age_policy.dart`
ve `supabase/migrations/20261021190000_motion_age_consent_retention.sql`
(tablo eşliği paket testinde denetlenir).

## Yaş kapısı

| Kural | Uygulama |
|---|---|
| 13 altı | Hiçbir ülkede hesap yok (ABD COPPA dışı). İstemci kapısı kayıt isteği göndermez; sunucu tetikleyicisi 13 altı beyanla kaydı reddeder (`P0013`). Host `onAgeBlocked` ile sonucu saklar, `ageBlocked: true` ile geri verir. |
| 13 ≤ yaş < ülke rıza yaşı | Hesap açılır ama **kısıtlı**: ortak profil yazımı RLS ile kapalı, veli/vasi onayı istenir. Cihazdaki pratik çalışır. |
| rıza yaşı ≤ yaş < 18 | Genç: pazarlama yok, kişiselleştirilmiş reklam yok, analitik yalnız açık katılımla (`MotionAgePolicy.marketingAllowed`, `analyticsNeedsOptIn`). |
| 18+ | Yetişkin. |

Nötr yaş ekranı: ön seçili değer yok, eşik ipucu yok, gün sorulmaz (yalnız `YYYY-MM`).
Doğum ayı içinde doğum günü "geçmemiş" sayılır (yaş asla büyütülmez). Ülke:
host'un verdiği bölge (ör. mağaza storefront) yoksa cihaz bölgesi; bilinmiyorsa
16 (GDPR Art. 8 en sıkı değeri). Beyan bir kez yapılır; düzeltme destek
üzerinden (reddedilen gencin yaşı yeniden yazması engellenir). Rıza yaşına
ulaşan genç, sunucu bandı tarihle yeniden hesapladığı için kendiliğinden açılır.

Ülke tablosu (rıza yaşı): AB/AEA üye ülke GDPR Art. 8 değerleri; GB 13; US 13;
CA 14 (Quebec); BR 16 (ECA Digital); MX 18; AR 16; KR 14; CN 14; JP 16;
IN 18 (DPDP); ID 18; SA 18; AE 18; TR 18; AU 16; CH 16; diğer → 16.

## Veli/vasi onayı

1. Genç oturum açıkken veli e-postasını girer → `motion-parental-consent`
   (`request`). Sunucu: hesap gerçekten kısıtlı mı, kendi adresi mi, 10 dk
   yeniden gönderim / günde 5 sınırı. Bağlantı 7 gün geçerli.
2. Veli adresi **açık metin saklanmaz** (yalnız SHA-256 özet); bağlantı jetonu
   yalnız özet olarak saklanır ve URL fragment'inde taşınır (sunucu loguna düşmez).
3. Veli sayfası (`https://yulalab.com/motion/consent#token=…`, YULALAB sitesi)
   `view` ile maskeli genç e-postasını gösterir, `decide` ile onay/ret gönderir.
4. Onay → kısıt kalkar. **Ret → hesap silinir** (silme makbuzu yazılır; beş
   app'teki hesap dosyaları çevrimiçi açılışta temizlenir).
5. Onaylanmayan hesap 30 gün sonra `motion_purge_unconsented_accounts()` ile
   silinir (zamanlama ayrı onaylı operasyon).

**Satın alma (0.8.0, app başına `MotionTeenPurchasePolicy`):** varsayılan
`parentalConsentRequired` — onay bekleyen gence satın alma teklifi gösterilmez
(geri yükleme açık). `storeFamilyControls` seçen app'te teklifler açık kalır ve
ödeme kararı mağazanın aile/ebeveyn denetimine (Ask to Buy, Google Play ebeveyn
onayı) bırakılır; sayfa 18 yaş altı notunu gösterir. Hesap özellikleri iki
politikada da onaya kadar kapalıdır; 13 yaş altı bandı hiç satın alamaz; sunucu
doğrulaması değişmez. **Kurucu K-2 (2026-10-27):** beş app de
`storeFamilyControls` seçer; Core varsayılanı (`parentalConsentRequired`) API
için aynen kalır, hiçbir app'te kullanılmaz. **Dikkat:** onaylanmayan hesap 30 gün sonra silinir
(madde 5); mağaza aboneliği bununla iptal olmaz; Ostinato'da yeni hesapta geri
yüklenir (aşağıda "Silinen hesabın aboneliği"), diğer app'lerde şimdilik
geri yüklenmez —
K-2 ile bu durum beş app'te de oluşabilir (veli onayı almadan mağaza
denetimiyle satın alan genç); etkileşim hukuk/ürün kararına açıktır.

E-posta 14 dilde (`_shared/motion_consent_copy.ts`). Gönderim sağlayıcısı
yapılandırılmadıysa istek `503 mail_unavailable` döner ve kayıt oluşturulmaz.

## Hesapsız cihaz yolu: posta tavanları (OST-075)

`motion-parental-consent` `request_device` hesapsızdır; posta kötüye kullanımına
karşı UTC günü başına dört sayaç, tek işlemde (claim + slot) uygulanır. Varsayılan
değerler kodda durur (`motion-parental-consent/index.ts`); ortam değişkeni yalnız
geçersiz kılar (canlı değer operatör işidir).

| Anahtar | Tavan (posta/gün) | Geçersiz kılma |
|---|---|---|
| Ebeveyn adresi özeti | 5 | yok |
| Cihaz jetonu özeti | 5 | yok |
| IP bloğu (IPv4 /24, IPv6 /48) | 20 | `MOTION_CONSENT_IP_LIMIT` |
| Genel (herkes) | 500 | `MOTION_CONSENT_GLOBAL_LIMIT` |

- Tavan dolunca yanıt hep aynıdır: `429 daily_limit` (anahtar ya da kimlik adı yok);
  claim geri alınır, hiçbir sayaç artmaz. 10 dk kuralı aynı işlemde yarışsızdır.
- Genel tavan yalnız hesapsız cihaz yolunu etkiler (sayaç `g:all`); hesaplı 13+
  yolunun kendi tavanları (OST-053: `g:<gün>` 300, adres başına 20) ayrı sayaçlardır
  ve etkilenmez. İki yolun genel sayacı birleştirilmemiştir (toplam en çok 800
  posta/gün); birleştirme kararı Yönetim'dedir.
- IP bloğu yalnız `cf-connecting-ip` başlığından okunur (`x-forwarded-for` ve
  `x-real-ip` istemci tarafından yazılabildiği için yok sayılır). Başlık yoksa o
  istek için IP tavanı uygulanmaz; ebeveyn, cihaz ve genel tavan sürer. Başlığın
  Supabase edge'de güvenilirliği canlıda doğrulanmalıdır.
- IP bloğu ne açık ne tuzsuz özetle saklanır: veritabanı günlük rastgele tuzla
  (`motion_consent_daily_salt`) özetler; tuz ve sayaçlar iki günden sonra silinir
  (günün ilk isteği ve `motion_purge_unconsented_accounts()`).
- **Canlıya uygulama ÖN KOŞULLARI (ikisi de DOĞRULANMADI; OST-CORE-002 adımı
  bunlar kanıtlanmadan uygulanmaz):**
  1. İstemci adresi başlığı `cf-connecting-ip`, Supabase edge'de gerçekten ve
     istemcinin yazdığı değerin üstüne yazılarak mı geliyor? (Resmi belge
     bulunamadı.) Sahte ya da eksik başlıkta IP tavanı kapanır; ebeveyn, cihaz ve
     genel tavan başlıktan bağımsız tutar (sözleşme testleri: dönen sahte
     adresle IP tavanı aşılır, diğer üçü sürer; başlıksız istekte IP tavanı yoktur).
  2. `pgcrypto`, canlı projede `extensions` şemasında mı? Günlük tuz
     `extensions.gen_random_bytes` ile üretilir; yoksa IP bloğu sayacı çalışmaz.
  Ayrıca canlıda log/parametre saklama ayarının IP bloğunu tutmadığı H1'de
  okunur (ham IP uygulama tablolarına yazılmaz; platform günlükleri ayrıdır).
- Sınırlar: ebeveyn adresi yalnız küçük harfe çevrilir; `+etiket` ve Gmail nokta
  varyantları ayrı sayılır (üst sınır IP bloğu ve genel tavandır). Ortak ağlarda
  (operatör CGNAT, okul) bir /24 birçok kişiyi kapsar; 429 oranı izlenmelidir.
  Genel tavan doldurularak meşru istekler engellenebilir (kabul edilen ödünleşim).

## Kısa saklama profili

| Veri | Süre | Core mekanizması |
|---|---|---|
| Hesap + ürün verisi | Silmede hemen | `motion-delete-account` → Auth kullanıcı silme; `motion_profiles`, `motion_entitlements`, `motion_age_declarations`, `motion_parental_consents` FK cascade; anonim makbuz (UUID özeti) |
| Diğer cihaz/app yerel verisi | Sonraki çevrimiçi açılış | Makbuz okuma → yalnız onaylı UUID dosyaları silinir; çevrimdışı cihaz bağlanana kadar dosyayı tutar (silme kanıtı yoksa silmez) |
| Uygulama/altyapı logları | ≤ 30 gün | Supabase plan log saklaması (Pro 7 gün); Core istemcisi kimlik/şifre/token loglamaz |
| Yedekler | 30 gün döngü | PITR/yedek penceresi ≤ 30 gün (proje ayarı, ayrı onay) |
| Restore sonrası | Restore'dan hemen sonra | `motion_reapply_deleted_accounts(digests)` — veritabanı dışı silme günlüğündeki özetler yeniden uygulanır: makbuz yeniden yazılır, dirilen Auth kullanıcıları silinir |
| Silme makbuzu (yalnız özet) | Hedef: en çok 3 yıl (aşağıdaki iki istisna dışında) | `motion_purge_old_deletion_receipts()` — sabit 3 yıl, argüman almaz; makbuz zamanı `created_at`. Günlük çalıştırma (03:17 UTC) `motion_schedule_receipt_purge()` ile pg_cron'a kaydedilir; migration bunu çağırmaz. **Durum: yerelde kanıtlandı, canlıya uygulanmadı; canlıda zamanlama kayıtlı değil** (ayrı onaylı operasyon). Migration'dan önce yazılmış makbuzların gerçek silme zamanı bilinmez; hepsi migration anını alır, yani 3 yıldan biraz uzun tutulur (birinci istisna). Restore sonrası `motion_reapply_deleted_accounts` daha önce temizlenmiş bir özeti yeniden yazarsa makbuz `created_at = şimdi` alır ve yeni 3 yıl başlar (ikinci istisna). Oturumu kalmamış ve çevrimdışı kalmış bir cihaz, makbuzu 3 yıl sonra temizlenmiş bir hesabın dosyalarını artık makbuzdan silemez |
| Onaylanmamış genç hesabı | 30 gün | `motion_purge_unconsented_accounts()` |
| Kapanan destek kaydı | 90 gün | Destek kutusu (`support@yulalab.com`) operasyonu; Core dışında |
| Fatura/abonelik | Yalnız yasal süre | Apple/Google mağaza kayıtları (abonelik satışı açık: kurucu kararı 23 Eki 2026, `motionSubscriptionSalesAvailable = true`); Core yalnız `motion_entitlements` hak kaydını tutar, hesap silmede cascade ile gider. Mağaza aboneliği silmeyle iptal olmaz |
| Motion+ deneme defteri (`motion_trial_ledger`) | Hesapla birlikte (silmede cascade) | Hesap başına tek Motion+ ücretsiz denemesi; yalnız uygulama/mağaza/işlem referansı ve başlangıç zamanı, istemci yalnız kendi satırının app/zaman alanlarını okur |

**Silme günlüğü veritabanı dışında tutulmalıdır**: aksi halde restore, restore
noktasından sonraki makbuzları da geri alır. Önerilen: her gün yeni makbuz
özetlerinin (yalnız özet, kişisel veri yok) ayrı, şifreli, ≥ 30 gün saklanan bir
konuma dışa aktarımı. Konum ve iş zamanlaması ayrı servis kararıdır.

## Silinen hesabın aboneliği: Ostinato'da geri yükleme (OST-056, karar H-2)

Mağaza aboneliği mağaza hesabınındır, Motion hesabının değil. Ostinato'da:
- Abonelik, **silinmiş** bir eski Motion hesabına bağlıysa (mağaza izi eski
  hesabı gösterir ve sunucudaki silme makbuzu o hesabın silindiğini doğrular)
  yeni hesaba geri yüklenir (`motion-verify-purchase`; sonraki yenilemeler de
  bunu korur).
- Abonelik hâlâ başka bir hesapta duruyorsa (sunucuda o işlemin satırı var) ya da
  eski hesap duruyorsa aktarım yoktur: `409 purchase_account_conflict` ("bu
  abonelik başka bir hesaba bağlı"). **Tek abonelik tek hesap:** ilk yeni hesap
  aktardıysa ikinci bir yeni hesap aynı aboneliği alamaz; eşzamanlı iki talepte
  biri kazanır (`unique (store, original_transaction_id)`).
- Silinme bilgisi **sunucu kaydından** gelir (`motion_marker_account_deleted`,
  yalnız `service_role`; makbuz özetinin birincil anahtar araması, `auth.users`
  taraması yok), istemci beyanından değil.
- Yol yalnız `originatingAppId = ostinato` ve Ostinato kapsamında vardır;
  Motion+ ve Gravita/Choreia/JabLab/Lissom için davranış değişmedi (iz
  uyuşmazlığı eskisi gibi reddedilir).
- Aktarılmış satırın sonraki yenilemesinde makbuz düşmüşse (3 yıl) ya da
  okunamıyorsa satır iptal EDİLMEZ (değişmez, alarm); yalnız mağazanın açık
  reddi iptal eder.

**Riskler:** makbuz 3 yıl sonra düşer; o zaman yeni bir geri yükleme `403`
olur (aktarılmış satır korunur). Mağaza jetonunu/işlem kimliğini bilen kişi,
sahibi silinmiş bir aboneliği kendi hesabına alabilir: Apple'da işlem kimliği ve
Google'da satın alma jetonu sahibe özeldir ama bir sır değildir (H-2 kuralının
doğası; kayıt sunucuda tutulur).

## Silme makbuzu okuması: bilinçli anon erişim (OST-060)

`motion_was_account_deleted(uuid)` → `boolean`, `anon` rolüne BİLİNÇLİ olarak
açıktır. **Gerekçe:** beş app'in ortak istemcisi makbuzu oturum taşımayan ayrı
bir istemciyle okur (`motion_account_runtime.dart`, `receiptClient`): Auth
süresi dolmuş oturumu atmış olsa bile cihazdaki hesap dosyaları silme
makbuzuyla temizlenebilsin. Donuk dört app (Core `5b15308`'e pinli) aynı yolu
kullanır; `anon` yürütme hakkını kaldırmak onlarda makbuzu "sonuçsuz"
bırakır ve silinen hesabın yerel dosyaları hiç temizlenmez. Bu yüzden hakkı
kaldıran bir migration YAZILMADI.

**Ne öğrenilebilir:** kendisinde zaten bulunan bir UUID'nin hesabının silinip
silinmediği (evet/hayır). Canlı bir hesap ile hiç var olmamış bir UUID'nin
ikisi de `false` döner, yani hesap varlığı ayırt edilemez; makbuz tablosu ve
`auth.users` anon'a kapalıdır. **Kalan risk:** UUID'si bilinen bir hesabın
silindiği öğrenilebilir; UUID 122 bit rastgele olduğundan numaralandırma
pratikte yoktur. **Önlem:** `supabase/tests/motion_function_privileges.sql`
sınırı sabitler: `public` şemasında `anon` yalnız bu fonksiyonu çalıştırabilir,
hiçbir tabloya erişemez, tüm `security definer` fonksiyonlarda `search_path`
sabittir; yeni bir fonksiyon ya da genişleme bu testte kırılır. Test yerel
yığının durumunu kanıtlar; barındırılan projede Supabase varsayılan ayrıcalıkları
daha fazlasını açabilir (o canlı okumadır, bu dosyayla gösterilemez). Yaş/onay
migration'larındaki dört saf yardımcı (`motion_consent_age`, `motion_age_years`,
`motion_age_band`, `motion_consent_no_revive`) `REVOKE`'suz oluşturulduğundan
PostgreSQL'in varsayılan PUBLIC hakkıyla anon ve authenticated'a açıktı; tablo
okumazlar, istemci çağırmaz (yalnız `security definer` fonksiyonlar ve tetikleyici
çağırır). OST-191 bu dördünü kapattı (migration
`20261204110000_motion_revoke_pure_helpers.sql`: `REVOKE ... FROM PUBLIC, anon,
authenticated`; çağıranlar sahip yetkisiyle çalıştığı için etkilenmez) ve testteki
geçici liste boşaldı. Canlıya uygulama H1 / OST-CORE-002 sırası. Oturumlu ya da
anon'suz bir okuma yolu ancak yeni istemci sürümünde mümkündür (ayrı bilet;
donuk uygulamalar bu yüzden bu fonksiyonu kullanmaya devam eder). **Hata
metni:** geçersiz UUID ya da null girdide hata gövdesi iç ayrıntı (tablo,
şema, özet) vermez; sınama aynı dosyadadır. **Durum:** KARAR H-22
(Orchestration): `anon` erişimi gerekçeli olarak kalır; Supabase güvenlik
danışmanının bulgusu bu gerekçeyle kabul edilmiştir. **Kapanış koşulu:**
donuk dört app emekli olunca (OST-190) bu erişim kapatılır ve istemci
makbuzu oturumlu yoldan okur.

## Tek hesap, beş app

Tek Motion hesabı beş app'te ortaktır; silme hepsini etkiler (silme iletişim
kutusu bunu ve diğer cihazların çevrimiçi açılışta temizleneceğini söyler).
Bir app'teki satın alma diğerini açmaz; mağaza aboneliği silmeyle iptal olmaz.
Yaş kısıtı ve veli onayı hesap düzeyindedir: bir app'te verilen onay beşinde
geçerlidir.
