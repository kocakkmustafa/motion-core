# Motion hesabı — 13+ yaş, veli onayı ve kısa saklama profili

21 Ekim 2026 kurucu kararlarının Core uygulaması: beş Motion app'i global pazarda
13+ gençler dahil; saklama kısa profil. **Bu belge hukuki görüş değildir.** Ülke
yaş tablosu bir ürün kararıdır (2026-12-22). Kaynak: `packages/motion_account/lib/src/motion_age_policy.dart`
ve `supabase/migrations/20261222180000_motion_age_table.sql` (ilk tablo:
`20261021190000`). Tablo eşliği paket testinde denetlenir: iki taraf ayrılırsa kırmızı.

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
18. Beyan bir kez yapılır; düzeltme destek
üzerinden (reddedilen gencin yaşı yeniden yazması engellenir). Rıza yaşına
ulaşan genç, sunucu bandı tarihle yeniden hesapladığı için kendiliğinden açılır.

Ülke tablosu (rıza yaşı), sürüm `2026-12-22.1`: AB/AEA üye ülke GDPR Art. 8
değerleri (DK 15, NO 13); GB 13; US 13;
CA 14 (Quebec); BR 16 (ECA Digital); MX 18; AR 16; KR 14; CN 14; JP 16;
IN 18 (DPDP); ID 18; SA 18; AE 18; TR 18; AU 16; CH 16; diğer → 18.

### Tablo değişince eski hesaplar (O2-057)

Her beyan, sorulduğu tablonun sürümünü taşır (`policy_version`) ve hep o tabloyla
değerlendirilir. İlk tablo (`2026-10-21.1`: DK 13, diğer 16) bu yüzden iki tarafta da
durur. Sonuç: var olan hesap ve eski uygulama sürümü aynı yanıtı alır; hiçbir hesap
silinmez, kısıtlanmaz ya da açılmaz, üyelik kaydı değişmez. Yeni tablo yalnız onunla
sorulan beyanlara uygulanır. Bilinmeyen sürüm yeni tabloyu alır. Yaş değişikliği her
zaman yeni bir sürüm ve yeni bir migration'dır.

**Tersi, bilinen sınır:** eski çekirdeğe bağlı bir uygulama `policy_version` alanına
bakmaz ve yeni tabloyla verilmiş beyanı eski yaşla gösterir. Örnek: Danimarka'da 13
yaşındaki genç yaşını yeni Ostinato'da yazar, sonra eski Choreia'yı açar. Sunucu yine
doğru karar verir (hesap kısıtlıdır), ama o uygulama hesabı açık gösterir, veli
bölümünü çıkarmaz ve profil kaydı genel bir hatayla kapanır. Satın alma ekranı da açık
kalır; sunucunun satın alma kuralı yalnız yaşın beyan edilmiş olmasına bakar, veli
onayına bakmaz. Bu yüzden beş uygulamanın
çekirdek pini, yeni tabloyu soran ilk sürüm yayımlanmadan önce bu sürüme taşınır.

Yaşını hiç beyan etmemiş hesap: sunucu onu kısıtlı saymaz (eski sürümler çalışmaya
devam eder), ama çalışma eşitlemesi yaşı ister ve yeni satın alma, ayarı açıkken,
yaşsız yapılamaz. `MotionAccountPage` için `limitUndeclaredAge` profil kaydını da yanıta
kadar kapatır; `ageQuestionOnly` yalnız soruyu gösterir ("Şimdi değil" ile kapanır,
hesap sınırlı kalır). İkisi de varsayılan olarak kapalıdır.

## Veli/vasi onayı

1. Genç oturum açıkken veli e-postasını girer → `motion-parental-consent`
   (`request`). Sunucu: hesap gerçekten kısıtlı mı, kendi adresi mi, 10 dk
   yeniden gönderim / günde 5 sınırı (hesap başına ve veli adresi başına). Bağlantı 7 gün geçerli.
2. Veli adresi **açık metin saklanmaz** (anahtarlı özet, onayda silinir; aşağıda
   "Bekleyen veli adresi"); bağlantı jetonu
   yalnız özet olarak saklanır ve URL fragment'inde taşınır (sunucu loguna düşmez).
3. Veli sayfası (`https://yulalab.com/motion/consent#token=…`, YULALAB sitesi)
   `view` ile maskeli genç e-postasını gösterir, `decide` ile onay/ret gönderir.
4. Onay → kısıt kalkar. **Ret:** aşağıda "Ret ve geri çekme". Anahtar kapalıyken
   (bugünkü varsayılan) ret hesabı siler; açıkken hesap kalır ve kısıtlıdır.
5. Onaylanmayan hesap **kapalı kalır; kendiliğinden silinmez**. ("Kapalı", hesap
   özelliklerinin kısıtlı olmasıdır; postadaki söz "kısıtlı kalır"dır.) 30 günlük silme
   tasarlandı ama çalışmıyor: aşağıda "Onaylanmamış hesapların temizliği".

### Ret ve geri çekme (O2-056, karar 18)

Bir Yula Lab hesabı beş uygulamada ortaktır; bir velinin reddi tek başına ortak
hesabı silmez, önce erişimi kısıtlar. Davranış `MOTION_CONSENT_REFUSAL` ayarına
bağlıdır: yalnız tam `keep` değeri açar; varsayılan kapalıdır.

| | Kapalı (varsayılan) | Açık (`keep`) |
|---|---|---|
| Hesap yolunda ret | Hesap silinir, makbuz yazılır | Tek korumalı güncelleme: `denied`; hiçbir şey silinmez |
| Postadaki ret cümlesi | "hesap silinir" | "hesap kısıtlı kalır; hesap bununla silinmez" |
| Cihaz yolunda ret kaydı | İlk okumada silinir | Retten 30 gün sonraki temizliğe kadar okunur (kaybolan yanıt reddi kaybetmez) |
| Reddin ardından yeni istek | Hesap yoktur | `409 already_decided` |
| Geri çekme (`withdraw`) | `withdrawn`, hesap kalır | Aynı |

- **Kısıtlama anında başlar.** Hesabın yaşı ve ülkesi veli onayı istediği sürece
  `motion_account_restricted()` onaydan başka her durumu kısıtlı sayar ve her
  yazmada yeniden sorulur (o yaşı geçen genç kendiliğinden açılır); açık oturum da profil
  yazamaz, çalışma eşitlemesi `sync_closed` olur. Cihazdaki kısıtlama uygulamanın
  bir sonraki sormasında görünür.
- **Satın alma hakları ayrı korunur.** Üyelik okuma ve satın alma doğrulama ret ya
  da geri çekmeden etkilenmez: `motion_entitlements` ve deneme defteri değişmez,
  ödenmiş hak beş uygulamada da durur. Mağaza aboneliğini ne ret ne silme iptal eder.
- **Ret son karardır** (geri çekme gibi). Bağlantısı kalmamış `denied` kaydı ne yeni
  istek ne başka bir yazma geri çevirebilir (`motion_consent_request_claim` ve
  `motion_consent_refusal_final` tetikleyicisi). Yanlışlıkla reddeden veli için yol
  destektir ya da hesabı silip yeniden açmaktır.
- **Kayıtta özet kalmaz:** ret, veli adresinin özetini ve bağlantı özetlerini
  aynı anda siler. İki yolda da günlük `p:` sayacı bilerek kalır (yeni postayı
  durdurur) ve eski günlerin temizliğiyle gider.
- Anahtar açılmadan yarım kalmış bir ret, anahtar açıldıktan sonra aynı bağlantıyla
  silme olmadan tamamlanır. Bağlantısının süresi dolmuşsa kayıt `denied` ve kısıtlı
  kalır; anahtar açıkken yeni istek almaz, kapalıyken bugünkü gibi alabilir. Bakım
  işi bu kaydın durumunu ve bağlantısını bilerek değiştirmez (o veliye "hesap
  silinir" denmişti); yalnız veli adresinin özetini siler.
- **Bağlantı, postasının sözünü tutar:** "silinmez" diyen bağlantı (`kept-` ile
  başlar) ayar kapatılsa da hesabı silmez. "Silinir" diyen eski bağlantı da ayar
  açıkken silmez. `view` yanıtındaki `refusal` alanı (`kept` / `deleted`) sayfaya
  hangisinin geçerli olduğunu söyler; sayfa bu değeri `decide` ile geri gönderirse,
  arada ayar kapansa da "silinmez" sözü tutulur. Saklanan ret `refusal: kept` ile
  yanıtlanır.
- **Sıra:** `20261222170000` migration'ı (eskiler eksikse kendini durdurur), sonra
  işlevin yeni sürümü her yerde, en son ayar. Migration yokken ayar açılırsa aynı
  anda gelen yeni istek reddi ezebilir.
- **Açmadan önce iki koşul daha:** veli sayfası "hesap silinir" sözünü bırakmış olmalı
  (site, `refusal` alanı) ve bakım işi zamanlanmış olmalı (cihaz reddinin 30 günü ve
  özetlerin silinmesi ona bağlıdır).
- **Geri dönüş:** önce yalnız ayar kapatılır. İşlevin eski sürümü `kept-` sözünü
  bilmez ve retle hesabı siler: son `kept-` bağlantısının üstünden 7 gün geçmeden
  eski sürüm yayımlanmaz.
- Cihaz onayı, istek günü 13 yaşından küçük olup kayıt sırasında 13'ü geçmiş ve
  ülkesi yine onay isteyen çocukta da sayılır (eskiden veliye ikinci kez sorulurdu).
  Aynı cihazda istek günü 13 ya da üstü olan kardeş bu onayı kullanamaz (saat
  dilimi için bir gün pay vardır; yinelenen istekte ilk isteğin günü sayılır).
  **Bilinen sınır:** aynı cihazda istek günü 13'ten küçük iki çocuk ayırt edilemez,
  çünkü istek sırasında çocuğun adı ya da doğum tarihi alınmaz; onay bir kez ve tek
  hesapta kullanılır.

### Veliye ilk postada bilgi ve onayı geri alma (O2-057)

İki ayar, ikisi de varsayılan olarak kapalı; kapalıyken posta ve yanıtlar aynıdır.

| Ayar | Açan değer | Ne yapar |
|---|---|---|
| `MOTION_CONSENT_NOTICE` | `on` | İki veli postası da kim olduğumuzu ve bizdeki kopyanın 30 gün sonra silindiğini söyler; hesap postası ayrıca adresin nereden geldiğini ve ne kadar tutulduğunu, cihaz postası onayın tek çocuk ve tek hesap için olduğunu yazar |
| `MOTION_CONSENT_WITHDRAW` | `link` | Postadaki bağlantı onaydan sonra da açılır ve onayı geri alır; posta bunu söyler. Kapalıyken (`NOTICE` açıksa) posta destek adresini ve 30 günü yazar |

- **`view` sözleşmesi, ayar açıkken:** onaylı bağlantı `200 {"status":"approved",
  "teenEmail","decidedAt","locale"}`, geri alınmış olan `200 {"status":"withdrawn",
  "decidedAt","locale"}` döner; cihaz bağlantısında e-posta yerine `"subject":"device"`
  vardır. Bekleyen bağlantının yanıtı aynıdır, öbür bütün bağlantılar `410` alır.
  Sayfa `approved` görünce "onayı geri al" düğmesini gösterir ve
  `{"action":"withdraw","token"}` gönderir (`withdrawn` · `409` · `404` · `503`).
  Bağlantı, hesap veli onayı gerektiren yaşta olduğu sürece çalışır
  (`motion_account_needs_parent`, migration `20261222180000`). Genç o yaşı geçince
  `view` `410`, `withdraw` `404` verir: artık kısıtlanacak bir şey yoktur ve büyümüş
  birinin adresi gösterilmez. Yaş okunamazsa `503`. `decide` bu bağlantıyla hiçbir şey
  yapamaz.
- **Geri alınca** hesap yeniden kısıtlanır. Hesap, yaş beyanı ve satın alma kaydı
  durur; onayın günü `approved_at`, geri almanın günü `decided_at` sütunundadır
  (migration `20261222190000`). Geri alma son karardır.
- **`NOTICE` açılmadan önce iki iş çalışıyor olmalı:** `motion_consent_housekeeping()`
  canlıda zamanlanmış (yanıtsız isteğin özeti) ve gönderilen postaların 30 gün
  kuralı posta kutusunda kurulmuş. Yoksa posta tutulmayan bir söz verir.
  **Açık nokta:** posta "karar verdiğinde sileriz" der; retten sonra kayıttaki özet
  hemen gider, günlük `p:` sayacındaki özet ise yaklaşık iki gün daha kalır (iki
  yolda da). `NOTICE` açılmadan önce metin buna göre düzeltilir.
- **`WITHDRAW` açılmadan önce** onay sayfası yeni iki yanıtı tanımalı ve
  `20261222180000` ile `20261222190000` canlıda olmalıdır (ilki yoksa karar verilmiş
  bağlantı 503 döner). Geri
  kapatılırsa gönderilmiş postaların sözü bozulur: kapatmak yerine düzelt, zorunluysa
  destek adresine gelen istekleri elle işle.
- Kanıt: `parental_consent_contract_test.ts`, `motion_age_consent.sql`.

**Kullanılamayan bağlantı (O2-041):** bilinmeyen, bozuk, süresi dolmuş, yeni
postayla değişmiş ya da kullanılmış bağlantı `view` ve `decide` için hep aynı
nötr yanıtı alır: `410 {"status":"expired"}`; hiçbir kayıt değişmez. (Eskiden
bazıları `404 invalid_link` alırdı; veli sayfası iki kodu da tanır, uygulamalar
bu iki eylemi çağırmaz. `withdraw` yanıtları aynıdır.) Sorgu hatası `503`tür:
kesinti, bağlantıyı geçersiz göstermez. Karar, tam o bağlantıyı taşıyan ve hâlâ
bekleyen kayda tek korumalı güncellemeyle yazılır; aynı anda gelen kararlardan
yalnız biri geçer. (Ayar kapalıyken) ret sırasında hesap silinemezse kayıt yeniden beklemeye
alınır; bu da olmazsa kayıt `denied` kalır, hesap kısıtlıdır, bağlantı (süresi
dolmadıysa, yerine yenisi gelmediyse) açılmaya devam eder: yinelenen ret silmeyi
tamamlar, onay kabul edilmez.
Kanıt: `parental_consent_contract_test.ts` (CI) ve gerçek yerel yığında
`tests/local/consent_paths_local_test.ts` (paralel istek, kota ve bağlantı; hesap
ve cihaz yolu ayrı; CI'da koşmaz).

**Satın alma (0.8.0, app başına `MotionTeenPurchasePolicy`):** varsayılan
`parentalConsentRequired` — onay bekleyen gence satın alma teklifi gösterilmez
(geri yükleme açık). `storeFamilyControls` seçen app'te teklifler açık kalır ve
ödeme kararı mağazanın aile/ebeveyn denetimine (Ask to Buy, Google Play ebeveyn
onayı) bırakılır; sayfa 18 yaş altı notunu gösterir. Hesap özellikleri iki
politikada da onaya kadar kapalıdır; 13 yaş altı bandı hiç satın alamaz; sunucu
doğrulaması değişmez. **Kurucu K-2 (2026-10-27):** beş app de
`storeFamilyControls` seçer; Core varsayılanı (`parentalConsentRequired`) API
için aynen kalır, hiçbir app'te kullanılmaz. **Dikkat:** ödeme yapmış ya da
denemesi olan hesap onaysız da olsa temizliğe girmez (madde 5). Hesap başka yoldan
silinirse mağaza aboneliği bununla iptal olmaz; Ostinato'da yeni hesapta geri
yüklenir (aşağıda "Silinen hesabın aboneliği"), diğer app'lerde şimdilik
geri yüklenmez —
K-2 ile bu durum beş app'te de oluşabilir (veli onayı almadan mağaza
denetimiyle satın alan genç); etkileşim hukuk/ürün kararına açıktır.

E-posta 14 dilde (`_shared/motion_consent_copy.ts`). Gönderim sağlayıcısı
yapılandırılmadıysa istek `503 mail_unavailable` döner ve kayıt oluşturulmaz.

## Bekleyen veli adresi: anahtarlı özet (OST-092, OST-187; O2-042)

Sunucu, veli adresini yalnız **HMAC-SHA256** özetiyle yazar
(`_shared/motion_parent_address.ts`): iki yolda da kayda ve günlük `p:` sayacına.

**Kotada tek adres sayılan yazımlar, tam liste.** Posta yine yazılan adrese gider
(baştaki ve sondaki boşluk atılır, küçük harfe çevrilir).
- Baştaki ve sondaki boşluk, büyük/küçük harf. (İçinde boşluk olan adres geçersizdir.)
- Alan adının sonundaki tek nokta (aynı DNS adı).
- Yalnız `gmail.com` ve `googlemail.com`: iki alan adı, addaki noktalar ve ilk
  `+` işaretinden sonrası (Google: [noktalar](https://support.google.com/mail/answer/7436150),
  [`+` ve googlemail](https://gmail.googleblog.com/2008/03/2-hidden-ways-to-get-more-from-your.html)).
- Başka hiçbir şey birleştirilmez: öbür sağlayıcılarda (şirket ve okulun
  Google hesapları dahil) `a.b`, `ab` ve `ab+x` başka kişiler olabilir.

**Onaydan sonra tablolarda 0 artık.** Onay, kayıttaki özeti ve
o özetin `p:` sayacını (her gün için) siler; iki yolda da. Sayaç silinemezse bir kez daha
denenir, sonra veri içermeyen `motion_consent_forget_failed` satırı yazılır; onay
geçerli kalır, sayaç eski günlerin temizliğiyle gider. Bedeli: her onay o
adresin günlük beş posta hakkını yeniden başlatır; onay olmadan başlamaz. **Ret
sayacı silmez:** yeni postayı durduran odur. Aynı adres için onay bekleyen başka
bir istek varsa onun kaydı kendi kararına kadar durur.

**Yanıtsız kalan istek (O2-056).** `motion_consent_housekeeping()` süresi geçen ve
karara bağlanmış her kayıttan (hesap ve cihaz) özeti siler; eski kayıtlar da ilk
koşuda temizlenir. Söz, bu iş zamanlanmışsa doğrudur.

**Anahtar ve değişimi.** `MOTION_CONSENT_DIGEST_KEY` (en az 32 karakter) ve isteğe
bağlı `MOTION_CONSENT_DIGEST_KEY_PREVIOUS`; değerleri yalnız kurucu girer.
- Gönderilmiş bağlantı bu anahtara bağlı değildir (rastgele jeton, kendi özeti);
  anahtar değişse de 7 günlük ömrü boyunca açılır, onaylar, reddeder, geri çeker.
- Değişimde eski değer `…_PREVIOUS` olur ve en az 7 gün (bağlantı ömrü) kalır:
  aynı adrese gelen ilk istekte (hesap ya da cihaz) eski anahtarın sayacı ve
  bekleyen kayıtları yeni anahtara taşınır; adres bir kez sayılır, onay yine hepsini siler.
  Yazılmazsa bağlantılar yine çalışır, yalnız o günün `p:` sayacı baştan başlar.
- Anahtar yoksa ya da kısaysa özet sunucu anahtarıyla üretilir (`i:` sayacı gibi;
  sunucu anahtarı değişirse `p:` sayacı da baştan başlar); kimse geri çevrilmez,
  kısa değer günlükte yalnız değişken adıyla anılır.
- **Geçiş anı:** işlev yayına girdiğinde ve ilk anahtar girildiğinde `p:` sayacı
  bir kez baştan başlar. İki sürüm yan yana sayarsa, taşıma yarıda kesilirse
  ya da onay taşımayla veya aynı hesabın yeniden gönderme isteğiyle aynı ana denk
  gelirse, bir sayaç satırı eski günlerin temizliğine kadar kalabilir.

Migration yok. Yanıt kodları ve adları aynıdır; aynı adresin öbür yazımları iki
yolda da aynı beş postadan düşer. Kanıt:
`parental_consent_contract_test.ts` (CI) ve gerçek yığında
`tests/local/consent_paths_local_test.ts`.

## Posta tavanları: iki yol, tek tablo (OST-075, OST-188)

`motion-parental-consent` içinde iki posta yolu vardır: hesaplı 13+ `request`
(OST-053) ve hesapsız cihaz `request_device`. Posta kötüye kullanımına karşı UTC
günü başına sayaçlar uygulanır; hesapsız cihaz yolunda claim + slot tek işlemde
yapılır. **OST-188 ile iki yol AYNI genel sayacı ve AYNI adres anahtarını
kullanır.** Değerler kodda durur (`motion-parental-consent/index.ts`); ortam
değişkeni yalnız adres tavanını geçersiz kılar (canlı değer operatör işidir).

| Anahtar | Tavan (posta/gün) | Hangi yol | Geçersiz kılma |
|---|---|---|---|
| Genel `g:<UTC gün>` (herkes) | 300 | 13+ VE cihaz (ortak) | yok |
| İstemci adresi `i:<HMAC>` (IPv4 adres başına, IPv6 /64) | 20 | 13+ VE cihaz (ortak) | `MOTION_CONSENT_ADDRESS_CAP` (0 = kapalı) |
| Ebeveyn adresi özeti `p:` | 5 | 13+ VE cihaz (ortak, P2-30) | yok |
| Cihaz jetonu özeti `d:` | 5 | yalnız cihaz | yok |

- **Daralma (bilinçli):** cihaz yolu eskiden kendi genel sayacını (`g:all`, 500) ve
  /24 (IPv4) ya da /48 (IPv6) IP bloğu tavanını (`MOTION_CONSENT_IP_LIMIT`,
  `MOTION_CONSENT_GLOBAL_LIMIT`) kullanırdı; iki yolun toplamı en çok 800 posta/gündü.
  Artık iki yol birlikte en çok **300 posta/gün** gönderir (cihaz yolu için 500 → 300).
  IPv4 adres tavanı /24 yerine tek adrestir (ortak ağlarda yanlış ret azalır, tek
  adresten kötüye kullanım yine 20'de kesilir); IPv6 /48 yerine /64'tür. **Bunun
  bedeli:** adres tavanı bu yönde GEVŞER; bir /24'ün sahibi genel tavan (300)
  devreye girene kadar adres başına 20 ile onlarca adresten istek gönderebilir.
  Bu yüzden asıl koruma ortak genel tavandır. Eski iki ortam değişkeni cihaz
  yolunda okunmaz.
- Tavan dolunca yanıt hep aynıdır: `429 daily_limit` (anahtar ya da kimlik adı yok);
  claim geri alınır, hiçbir sayaç artmaz. 10 dk kuralı aynı işlemde yarışsızdır.
- Adres, sunucunun gördüğü adres olarak VARSAYILIR (doğrulanmadı), istemcinin yazdığı
  değil: tek değerli `cf-connecting-ip`; yoksa `x-forwarded-for`'un EN SAĞ girdisi
  (en yakın vekilin eklediği varsayılır; soldaki girdiler istemcinin sözüdür, yok
  sayılır; ağ geçidi araya eklemiyorsa o girdiyi de istemci yazar); `x-real-ip`
  okunmaz. OST-075'te cihaz yolu `x-forwarded-for`'u hiç okumuyordu; bu kural 13+
  yoluyla ortaktır.
  Genel olmayan adres (özel, döngü, bağlantı-yerel, paylaşımlı CGNAT, çok noktalı)
  "adres yok" sayılır: o istek için adres tavanı uygulanmaz; genel tavan, ebeveyn
  tavanı (ve cihaz yolunda cihaz tavanı) sürer. Başlığın Supabase edge'de güvenilirliği
  canlıda doğrulanmalıdır.
- Adres veritabanına HİÇ gelmez: edge, hizmet anahtarıyla (zaten var; yeni sır ya da
  ortam değişkeni yok) günlük HMAC-SHA256 anahtarı üretir (`i:<64 hex>`); veritabanı
  yalnız anahtarın biçimini denetler (`g:` anahtarı günün kendi anahtarı olmalıdır,
  başka sayaç adlandırılamaz). Sayaçlar OST-053'ün gün anahtarlı
  tablosundadır; onay yalnız o velinin `p:` satırını siler. Dünden eski günler (her anahtar ailesi: `p:`, `d:`, `i:`, `g:`)
  `request_capped_v2` çağrısında silinir; ayrıca temizlik işi
  (`motion_consent_housekeeping`, zamanlama ayrı onaylı operasyon) ve 13+
  yolunun en iyi çaba temizliği (yalnız `i:` ve `p:`) vardır.
- **13+ yolunda ebeveyn tavanı (P2-30):** başka başka hesaplardan aynı veliye bir
  günde en çok beş posta gider ve cihaz yolunun postaları aynı beşten düşer. Altıncı
  istek bilinen `429 daily_limit` yanıtını alır; kayıt yazılmaz, alınan öbür slotlar
  geri verilir. Beş hak bittiyse yeni istek ertesi UTC
  gününü bekler; cihaz yolunda da böyledir.
- **Posta sunucusunun yanıtı kaybolursa (P2-30):** ileti sonuna kadar yazıldıysa ama
  geçerli yanıt gelmediyse posta velide olabilir. İki yolda da gönderilmiş sayılır:
  bağlantı çalışır, sayaçlar kalır, uygulama `pending` yanıtını alır, günlüğe yine
  `motion_consent_mail_failed` satırı düşer. Posta gerçekte gitmediyse on dakika sonra
  yeniden istenir; o günün beş hakkı bittiyse ertesi UTC günü. Yeniden göndermede
  önceki postanın bağlantısı bu durumda da geçersizdir (yenisi onun yerini aldı). Kesin ret (4xx, 5xx) ve ileti bitmeden kopan bağlantı eskisi gibi
  "gönderilmedi" sayılır; ileti bitmeden kopan ama yine de teslim edilen posta bilinen sınırdır.
- Veritabanında iki sürüm yan yanadır (eklemeli): OST-075 işlevleri
  (`motion_device_consent_request_capped`, `…_mail_failed`, `motion_consent_slot_keys`)
  ve günlük tuz tablosu (`motion_consent_daily_salt`, `motion_consent_ip_key`)
  SİLİNMEZ; cihaz yolu artık kullanmaz ("emekli"), ama OST-133 gözlem kanalı aynı
  günlük tuzu kullanır, bu yüzden tuz yolu kalır. Yeni işlevler
  `…_request_capped_v2`, `…_mail_failed_v2`, `motion_consent_slot_keys_v2`; yalnız
  `service_role`. Eski edge, yeni migration'dan önce de sonra da çalışmaya devam eder
  (OST-075 migration'ı uygulanmış olmak kaydıyla). **Geçiş penceresi:** yayın sırasında
  eski edge örnekleri `g:all` ve /24 ile saymaya devam eder; bu sürede ortak tavan
  tam işlemez (en çok 300 + 500).
- **Canlıya uygulama sırası (H1 / OST-CORE-002):** önce migration
  `20261204120000_motion_consent_device_caps_v2.sql`, SONRA edge. Edge önce giderse
  cihaz isteği 503 döner (v2 işlevi yok).
- **Canlıya uygulama ÖN KOŞULU (DOĞRULANMADI):** istemci adresi başlığı
  `cf-connecting-ip`, Supabase edge'de gerçekten ve istemcinin yazdığı değerin üstüne
  yazılarak mı geliyor? (Resmi belge bulunamadı.) Sahte ya da eksik başlıkta adres
  tavanı kapanır; genel tavan, ebeveyn tavanı (ve cihaz yolunda cihaz tavanı) başlıktan
  bağımsız tutar (sözleşme testleri: dönen sahte adresle adres tavanı aşılır, diğerleri
  sürer; adressiz istekte adres tavanı yoktur). Ayrıca canlıda log/parametre saklama
  ayarının adresi tutmadığı H1'de okunur (adres uygulama tablolarına yazılmaz;
  platform günlükleri ayrıdır). `pgcrypto` ön koşulu bu yol için artık gerekmez
  (tuz yalnız OST-133 için).
- Sınırlar: ebeveyn adresinin hangi yazımları tek sayılır, yukarıda "Bekleyen veli
  adresi"; Gmail dışındaki `+etiket` yazımları ayrı sayılır (üst sınır adres ve
  genel tavandır). Ortak ağlarda
  (operatör CGNAT, okul) paylaşılan genel bir adres birçok kişiyi kapsar; 429 oranı
  izlenmelidir. Genel tavan doldurularak (iki yoldan biriyle) meşru istekler
  engellenebilir; artık bir yolun doldurulması öbür yolu da durdurur (kabul edilen
  ödünleşim; yeni tavan 300 Orchestration kararıdır).
- Kanıt durumu: sözleşme testi (`parental_consent_contract_test.ts`, sahte RPC'li) 76/76
  geçti. Migration, veritabanı testi (`supabase/tests/motion_consent_device_caps_v2.sql`)
  ve paralel betik (`supabase/tests/consent_device_caps_v2_local.sh`) yerel yığında
  HENÜZ KOŞULMADI; koşulunca sonuç PR'a yazılır. Bulutta denenmedi.

## Kısa saklama profili

| Veri | Süre | Core mekanizması |
|---|---|---|
| Hesap + ürün verisi | Silmede hemen | `motion-delete-account` → Auth kullanıcı silme; `motion_profiles`, `motion_entitlements`, `motion_age_declarations`, `motion_parental_consents` FK cascade; anonim makbuz (UUID özeti) |
| Diğer cihaz/app yerel verisi | Sonraki çevrimiçi açılış | Makbuz okuma → yalnız onaylı UUID dosyaları silinir; çevrimdışı cihaz bağlanana kadar dosyayı tutar (silme kanıtı yoksa silmez) |
| Uygulama/altyapı logları | Hedef: ≤ 30 gün | Süreyi barındırma planı belirler. Core istemcisi kimlik/şifre/token loglamaz |
| Yedekler | Hedef: ≤ 30 gün | Yedek penceresini barındırma planı belirler |
| Restore sonrası | Restore'dan hemen sonra | `motion_reapply_deleted_accounts(digests)` — veritabanı dışı silme günlüğündeki özetler yeniden uygulanır: makbuz yeniden yazılır, dirilen Auth kullanıcıları silinir. Sıra: bütün zamanlamalar kapalı; eksik migration'lar; `motion_cleanup_notices` ve `motion_cleanup_lists` boşaltılır, `rule_start` işareti restore gününe alınır (yedekten sonra gelen koruma ve kullanım kayıpken eski bildirim geçerli sayılmasın); araçta `replay-check` (kaç yaşayan hesap silinecek, kaçı ödemeli ya da korumalı); ancak sayı açıklanabiliyorsa `log-digests` ve yeniden uygulama; geri okuma; `log`. Günlük ile veritabanı ayrılıyorsa neden bulunmadan yeniden uygulama yapılmaz; elle onarılmış hesap araçta `void` ile günlükten düşülür |
| Silme makbuzu (yalnız özet) | Hedef: en çok 3 yıl (aşağıdaki iki istisna dışında) | `motion_purge_old_deletion_receipts()` — sabit 3 yıl (UTC), argüman almaz, yalnız sahibi çalıştırır; makbuz zamanı `created_at`. Günlük çalıştırma (03:17 UTC) `motion_schedule_receipt_purge()` ile pg_cron'a kaydedilir; migration bunu çağırmaz. **Hiçbir migration zamanlamaz** (ayrı onaylı operasyon). Süresi dolan makbuz bir sonraki günlük çalışmada, yani en geç bir gün sonra gider. Migration'dan önce yazılmış makbuzların gerçek silme zamanı bilinmez; hepsi migration'ın o veritabanına uygulandığı anı alır, yani silme ile o an arasındaki süre kadar 3 yıldan uzun tutulur (birinci istisna). Restore sonrası `motion_reapply_deleted_accounts` daha önce temizlenmiş bir özeti yeniden yazarsa makbuz `created_at = şimdi` alır ve yeni 3 yıl başlar (ikinci istisna). Oturumu kalmamış ve çevrimdışı kalmış bir cihaz, makbuzu 3 yıl sonra temizlenmiş bir hesabın dosyalarını artık makbuzdan silemez |
| İstek sayaçları | En çok 30 gün (iş her gün çalışınca) | Mağaza uçlarının hesap başına sayacı (`motion_edge_rate_limits`): `motion_purge_old_request_counters()` 28 günden eskisini siler; bir günlük çalışma kaçsa da 30 gün aşılmaz. Silinen sayacın yalnız günü, daha yeni bir uygulama günü yoksa, hesabın son kullanım günü olarak kalır (`motion_account_app_days`, `unknown`). Aynı iş, eski veli isteğindeki (hesap ve cihaz) günlük istek sayısını 0 yapar; isteğin yanıtı ve zamanları kalır. Günlük çalıştırma (03:47 UTC) `motion_schedule_request_counter_purge()` ile **kapalı** kaydedilir. Posta ve gözlem sayaçları ile günlük tuz yaklaşık iki günde kendi bakım işleriyle gider. **Hiçbir migration bu işleri zamanlamaz; iş zamanlanıp okunana kadar metinler kesin süre söylemez** |
| Onaylanmamış genç hesabı | Onay, ret ya da kullanıcının kendi silmesine kadar | Kendiliğinden silinmez; hesap kısıtlı kalır. Ret: "Ret ve geri çekme". Aşağıda "Onaylanmamış hesapların temizliği" |
| Kullanılan uygulama ve son gün (`motion_account_app_days`) | Hesapla birlikte (silmede cascade) | Uygulama başına tek satır, yalnız gün; geçmiş tutulmaz. Yalnız sunucu |
| Aile planındaki yer (`motion_family_seats`; kapalı, `docs/97-FAMILY-PLAN-CONTRACT.md`) | Sahibin ya da üyenin hesabıyla birlikte (silmede cascade); yer boşaltılınca hemen | Hangi hesabın kimin planında olduğu ve katılma zamanı, sahibin isteğe bağlı notu (en çok 40 karakter; yalnız sahip görür), davet kodunun yalnız özeti. Üyenin adı, adresi ya da ilerlemesi sahibe gösterilmez. Süresi geçen davet sahibin sonraki davetinde silinir. Yalnız sunucu. Veli onayı bekleyen hesap ve 13 yaşından küçük kişi (veli onayı olsa da) davet edemez, katılamaz; onay geri çekilirse erişim durur |
| Temizlik koruması, "veliye soruldu" günü, bildirim zamanı (`motion_account_holds`, `motion_parent_mail_attempts`, `motion_cleanup_notices`) | Hesapla birlikte (silmede cascade) | Adres, ad ya da açıklama yazılmaz. Yalnız sunucu |
| Aylık sayım, liste özeti (`motion_unconsented_counts`, `motion_cleanup_lists`) | 400 gün; 45 gün | Yalnız sayı ve özet; `motion_consent_housekeeping()` siler |
| Kapanan destek kaydı | 90 gün | Destek kutusu (`support@yulalab.com`) operasyonu; Core dışında |
| Fatura/abonelik | Yalnız yasal süre | Apple/Google mağaza kayıtları (abonelik satışı açık: kurucu kararı 23 Eki 2026, `motionSubscriptionSalesAvailable = true`); Core yalnız `motion_entitlements` hak kaydını tutar, hesap silmede cascade ile gider. Mağaza aboneliği silmeyle iptal olmaz |
| Motion+ deneme defteri (`motion_trial_ledger`) | Hesapla birlikte (silmede cascade) | Hesap başına tek Motion+ ücretsiz denemesi; yalnız uygulama/mağaza/işlem referansı ve başlangıç zamanı, istemci yalnız kendi satırının app/zaman alanlarını okur |

### Silip dönen kişi ve ücretsiz deneme (O2-051)

İki yol vardı: hesaptan sonra da duran bir iz, ya da ortak Motion+ denemesini hiç
sunmamak. **İkincisi seçildi, yeni bir iz tutulmaz** (kurucu: başlangıçta yeni deneme
yok, Motion+ satışa açılmıyor).

- **Sunucu ayarı:** `MOTION_PLUS_TRIAL_OFFER` tam olarak `on` değilse
  `motion-check-membership` her hesaba `motionPlusTrialAvailable: false` döner;
  `motion-offer-eligibility` App Store'daki Motion+ ürünleri için imzalı ret üretir (imza
  anahtarı varsa). İkisi de defteri okumaz. Uygulama denemeyi sunucuya sorar.
- **Mağaza tarafı:** mağazadaki deneme teklifleri panelde yönetilir; bu ayar onları
  değiştirmez. Panel adımı yayın adımlarındadır.
- **Kalan veri:** canlı veritabanında silinen hesaptan denemeye dair kayıt kalmaz.
  Yedekler ve mağazanın kendi kayıtları yukarıdaki satırlarındadır. Silme makbuzu
  denemeyi bilmez ve bunun için kullanılmaz.
- **Defter satırının nedeni ve süresi:** alınmış denemenin kaydı, hesap başına tek deneme
  kuralı ve onaylanmamış hesap temizliğinde koruma (denemesi olan hesap silinmez) içindir;
  hesabın silinmesiyle biter.
- **Ostinato bireysel üyeliği** bu defterin dışındadır; denemesi mağaza panelinin ayarıdır.
- **Teklif açılacaksa önce** dönen kişinin neyle, hangi gerekçeyle ve ne kadar süre
  tanınacağına karar verilir.

### Yeni satın almadan önce yaş kuralı (O2-046)

**Kapalı teslim edildi.** `MOTION_PURCHASE_AGE_RULE` tam olarak `on` değilse yaş kaydı
okunmaz ve hiçbir yanıt değişmez. Kural: yaşını beyan etmeyen kişi yeni satın alma
yapmaz. Veli onayı burada aranmaz; satın almayı mağazanın aile onayı karşılar, bizim
onayımız ortak hesap verisi içindir ve biri ötekinin yerine geçmez.

- **Ödemeden önce:** kuralı kullanan uygulama `motion-check-membership`e
  `newPurchase: true` ile sorar; yanıt `allowed`, `age_required` ya da `unavailable`.
  `allowed` dışında ödeme ekranı açılmaz. Soru mağazaya gitmez, üyelik yanıtını beklemez.
  Uygulamadaki yaş bandı kuralları (yukarıda) yerinde kalır; bu onlara eklenir.
- **Ödemeden sonra:** sunucuda kaydı olmayan bir alım, yaş beyanı yokken kendiliğinden
  hakka çevrilmez (409 `purchase_age_required`) ve Google Play'de onaylanmaz. Alım
  kaybolmaz: beyandan sonra uygulama yeniden gönderince ya da kişi "Satın almaları geri
  yükle"ye basınca kabul edilir. Play'de üç gün içinde olmazsa parayı Play iade eder; App Store'da
  iade mağazadan istenir. Kayıt okunamadıysa ret değil, "yeniden dene" (503) döner.
- **Dokunulmayanlar:** kaydı olan abonelik (yenilenmesi, App Store'da aynı numarayla
  yeniden başlaması), "Satın almaları geri yükle", biten alım. Yeniden başlayan abonelikte
  kural, ödemeden önceki sorudur.
- **Eski sürümler:** geri yükleme işaretini (`restoreRequested`) göndermeyen sürümün
  yanıtı kural açıkken de aynıdır ve yaş kaydı okunmaz.
- **Veri:** yeni kayıt yok. Yalnız beyanın olup olmadığına bakılır; doğum ayı ve yılı
  okunmaz, mağazaya bir şey gönderilmez.

### Onaylanmamış hesapların temizliği (O2-054)

**Çalışan bir silme yok.** Eski ad `motion_purge_unconsented_accounts(interval)`
artık hesap silmez: verilen süreye bakmaz, yalnız `motion_consent_housekeeping()`
çağırır ve 0 döner. Bakım süresi geçmiş bağlantıları kapatır, bekleyen istek dışında
veli özeti bırakmaz, 30 günden eski cihaz
isteklerini, eski posta sayaçlarını ve tuzları siler; hesaba dokunmaz.

- **Kural tek yerdedir:** `motion_unconsented_classes()`. Her hesap tek sınıfa düşer;
  tanınmayan hesap korunur. Yalnız şu hesap aday olabilir: ülkesinin rıza yaşının
  altında, velisine hiç sorulmamış, beyanı 30 günden eski, 30 gündür kullanılmamış,
  tek uygulamada kullanıldığı **bilinen**, satın alması, denemesi, profili, saklanmış
  çalışması, mağaza inceleme erişimi ve koruma kaydı olmayan hesap. Ödeme yapmış genç
  onay olmadan kısıtlı kalır, silinmez. Son 30 günde kullanılmış hesap bekletilir ve
  sayımda görünür.
- **Bugün kimse aday olamaz:** beş uygulamanın her açılışta kullanım bildirmesi ve
  30 günün başlangıç işareti gerekir (`motion_cleanup_marks`); migration hiçbir işaret
  yazmaz. Kurallar (yaş tablosu dahil) değişirse 30 gün yeniden başlar.
- **Sayım** `motion_unconsented_count()`: salt okur, yalnız sınıf adı ve sayı.
- **Silme** (`motion_cleanup_approve`, `_begin`, `_delete_one`) teslim edilir ama
  **hiçbir rolün çalıştırma yetkisi yoktur**, sahibin de. Yetki ayrı, onaylı bir canlı
  adımdır. Koşul: en az 7 gün arayla iki liste, 14 ile 60 gün arası önce ulaşmış bildirim,
  veritabanı dışındaki silme günlüğü, sayıyı ve listeyi adlandıran 48 saatlik onay; bir
  koşuda en çok 10 hesap. Durma koşulları bayrakla geçilemez; her hesap silinmeden
  önce, hesap kilitliyken yeniden sorulur. Biri varsa hesap kalır ve koşu biter.
- **Araç** `tools/account_cleanup/`: varsayılanı sayımdır ve hiçbir şey silmez; silen
  kip yalnız yerel test veritabanının adresini kabul eder. Silme günlüğünün yeri bir
  ayardır; yer ayarlanmadıysa hiçbir şey silinmez.
- **Altı aydır kullanılmayan hesaplar (O2-055):** yalnız sayım,
  `motion_idle_count()`; araçta `idle`. Silen bir işlev, liste ya da zamanlama yoktur
  ve hiçbir metin altı ay sonra silme sözü vermez. Ödemeli, denemeli, korumalı, birden
  çok uygulamada kullanılmış ya da uygulaması bilinmeyen hesaplar ayrı sayılır.
  Çevrimdışı çalışan biri sunucuda kullanılmıyor görünür: sayı üst sınırdır.
- **Zamanlama** iki işlevle **kapalı** kaydedilir: `motion_schedule_unconsented_count()`
  (ayın 1'i 04:07 UTC, yalnız sayım) ve `motion_schedule_consent_housekeeping()` (her
  gün 04:17 UTC). Migration ikisini de çağırmaz. Bakım, 13 yaş altı cihaz yolundan
  **önce** açılmalıdır; cihaz postasındaki "en fazla 30 gün" sözü ona dayanır.
- **Sıra:** bu migration, `motion_purge_unconsented_accounts` işlevini değiştiren
  öncekilerle (`20261117100000`, `20261203100000`) **aynı seferde** uygulanır; arada
  eski işlevi çağıran bir zamanlama açık olmamalıdır.
- Hangi metnin hangi süreye söz verdiği ve işin çalışıp çalışmadığı
  `tools/account_cleanup/promises.v1.json` içinde yazar; metin ile gerçek ayrılırsa
  testi kırmızı olur.

**Silme günlüğü veritabanı dışında tutulmalıdır**: aksi halde restore, restore
noktasından sonraki makbuzları da geri alır. Araç (`log`) yeni makbuz özetlerini
(yalnız özet, kişisel veri yok) veritabanı dışındaki şifreli bir klasöre ekler;
satırlar zincirlidir, eksilen ya da değişen satır fark edilir. Klasör ve anahtar
ayardır; ne sıklıkta çalışacağı ayrı servis kararıdır.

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

- **Yalnız istek üzerine (O2-052, kurucu kararı 2026-12-22):** 2.0'dan başlayarak
  hak, yalnız kişi "Satın alımları geri yükle" düğmesine basınca geçer. Uygulama
  her satın alma isteğinde `restoreRequested: true|false` gönderir; mağazanın
  kendiliğinden ilettiği olay (`false`) hakkı taşıyacaksa sunucu yazmaz ve
  `409 purchase_restore_required` döner, işlem uygulamada bitirilmez ve düğmeyle
  geri yüklenebilir kalır. Taşınacak erişim kalmamışsa (bitmiş, iade edilmiş ya
  da ödemesi askıda) düğme istenmez: sunucu bitmiş durumu söyler, satır yazmaz;
  uygulama işlemi bitirir ve aynı plan yeniden alınabilir. Hak zaten bu hesaptaysa düğme gerekmez. Alanı
  göndermeyen eski sürümler bugünkü yanıtı alır ve yeni kodu hiç görmez. İşaret
  uygulamanın beyanıdır, kanıt değildir: göndermeyen ya da uyduran bir istek eski
  sürümün aldığından fazlasını alamaz, yukarıdaki bütün kurallar yine geçerlidir.

**Riskler:** makbuz 3 yıl sonra düşer; o zaman yeni bir geri yükleme `403`
olur (aktarılmış satır korunur). Mağaza jetonunu/işlem kimliğini bilen kişi,
sahibi silinmiş bir aboneliği kendi hesabına alabilir: Apple'da işlem kimliği ve
Google'da satın alma jetonu sahibe özeldir ama bir sır değildir (H-2 kuralının
doğası; kayıt sunucuda tutulur).

## Deneme (test) satın alması gerçek hak değildir (O2-048, OST-084, karar 28)

Apple sandbox ve Google Play test satın alması ödemesizdir ama mağaza onu gerçek
gibi doğrular ve yeniler. Ortamı her mağaza yanıtı söyler; sunucu bunu satın alma,
geri yükleme, yenileme, iade ve bildirimde her seferinde yeniden okur
(`_shared/motion_test_purchase.ts`). Bu yüzden veritabanında ayrı bir iz tutulmaz.
- Süren bir inceleme izni (`motion_store_review_access`, en çok 90 gün) olmayan
  hesapta deneme satın alması hak vermez: `403 purchase_not_verified`, satır
  yazılmaz. Var olan bir satır sonraki mağaza sorgusunda kapanır.
- İzni olan hesapta satın alma akışı çalışır; hak en geç izinle birlikte biter.
- Deneme satın alması ücretli bir hakkın yerine geçmez ve Motion+ ücretsiz deneme
  defterine yazılmaz.
- İnceleme izni okunamazsa karar verilmez (`503`), satır değişmez.
- Deneme projesinde izin tek başına üyelik verdiği için satın alma, iade ve bitiş
  görülemez. Yalnız orada `MOTION_TEST_PURCHASES=made-up:<proje>` kurulur: izinsiz
  deneme satın alması yalnız `tools/trial_project` hesaplarında (sabit kimlik)
  sayılır. Gerçek hesap kimliklerini oturum servisi rastgele verir; ayar onlara
  hak vermez. Değer, işlevin çalıştığı projeyi adıyla söylemelidir: başka projeye
  kopyalanan, boş ya da tanınmayan değer kapalı demektir.
  Canlı projede kurulmaz; ayar yokken davranış değişmez (O2-107).

**Sonuç:** mağaza incelemecisi ve test eden kişi, izni olan hesapla girmelidir;
izinsiz bir hesapta deneme satın alması bilerek başarısız görünür.

## Aynı ürünün iki satın alması (O2-052)

Bir hesabın aynı üründeki satın almaları tek satırı paylaşır
(`_shared/motion_purchase_order.ts`). Satırda başka bir satın alma varsa mağazaya
önce o sorulur; kayıtlı durum eski olabilir. Sonra sıra şudur:
- Hak veren satın alma, ödemesi askıda olandan; o da bitmiş olandan önce gelir.
- İkisi de hak veriyorsa gerçek olan denemeden, yenilenen iptal edilmişten önce
  gelir; eşitse bitişi geç olan kalır.
- Deneme satın alması, ödemesi askıda olan gerçek bir hakkın da yerine geçmez.
- Mağaza kayıtlı olan için yanıt veremezse, hak veren yeni bir gerçek satın alma
  yine yazılır: yeni ödeyen kişi başka bir satın almanın yanıtını beklemez. İptal
  edilmiş ve daha erken biten bir satın alma ise kayıtlı olanın yerine geçmez.

Yanıt gönderilen satın almayı anlatır, eskisi gibi. **Sınır:** tek satır iki süren
aboneliği birden tutamaz; geride kalan, kalan bittiğinde "Satın alımları geri
yükle" ile geri gelir. Apple yanıtında yenilemenin kapatıldığı ayrıca okunmaz;
orada bitiş tarihi belirler.

## Silme makbuzu okuması: bilinçli anon erişim (OST-060)

`motion_was_account_deleted(uuid)` → `boolean`, `anon` rolüne BİLİNÇLİ olarak
açıktır. **Gerekçe:** beş app'in ortak istemcisi makbuzu oturum taşımayan ayrı
bir istemciyle okur (`motion_account_runtime.dart`, `receiptClient`): Auth
süresi dolmuş oturumu atmış olsa bile cihazdaki hesap dosyaları silme
makbuzuyla temizlenebilsin. Donuk dört app (Core `5b15308`, Lissom `4145a04`) aynı yolu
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
makbuzu oturumlu yoldan okur. Ostinato 1.0.2 ve 1.0.3 de makbuzu aynı
oturumsuz yoldan okur (Core `5b15308` ve `aad116d`); kapanış bu iki sürümü de
beklemelidir.

**Yetkisiz yollar (O2-053):** hesap silme, hesabın kendi canlı oturumunu ister.
Oturumsuz istek, proje anahtarı, bozulmuş ya da süresi dolmuş jeton, çıkış
yapılmış oturum ve silinmiş hesabın jetonu `401`; başka bir hesabın (başka
ürünün üyesi dahil) `expectedUserId` ile adı verilen hesabı silme isteği `409`
alır ve hiçbir hesap silinmez. Makbuz kayıtlarını ve sunucunun makbuz
işlevlerini hiçbir istemci rolü okuyamaz, yazamaz, silemez. Yayındaki
istemcilerin silme isteği ve makbuz okuması bugünkü yanıtını korur. Testler:
`supabase/functions/tests/deletion_contract_test.ts` (CI) ve
`supabase/functions/tests/local/deletion_access_local_test.ts` (yerel yığın).
Süresi dolmuş jeton yalnız ilk dosyada, Auth'un ret yanıtı taklit edilerek
sınanır.

## Tek hesap, beş app

Tek Motion hesabı beş app'te ortaktır; silme hepsini etkiler (silme iletişim
kutusu bunu ve diğer cihazların çevrimiçi açılışta temizleneceğini söyler).
Bir app'teki satın alma diğerini açmaz; mağaza aboneliği silmeyle iptal olmaz.
Yaş kısıtı ve veli onayı hesap düzeyindedir: bir app'te verilen onay beşinde
geçerlidir.
