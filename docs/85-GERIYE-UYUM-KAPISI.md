# Geriye Uyum Kapısı (OST-CORE-004)

**Statü:** CI işi `consumer-contract` · maliyet 0 USD · yığın, Flutter ya da ağ gerekmez (yalnız Python standart kitaplığı).

Dört uygulama (Lissom, JabLab, Gravita, Choreia) eski bir Core pininde donuktur ve main'e inen her Core değişikliğinden sonra bozulmadan çalışabilmelidir. Bu kapı, bir Core PR'ı **yalnız ekleyici** kalmadıkça kırmızı verir.

## Ne denetler
Kaynak: `tools/consumer_contract/contract_check.py`, veri: `tools/consumer_contract/frozen_consumers.v1.json`.

1. **Yüzey: tipler, işlevler, sabitler.** Donuk dört uygulamanın kullandığı herkese açık Core adları (class, enum, mixin, typedef, extension ve üst düzey işlev/sabit; bugün 136 tekil ad) hâlâ `packages/*/lib/*.dart` kapılarından (`export`, `show`/`hide` dahil) dışa aktarılıyor mu. Bir ad yeniden adlandırılırsa, taşınıp dışa aktarımı düşerse ya da silinirse kırmızı. Yeni ad eklemek serbest.
2. **Sunucu sözleşmesi.** İstemci paketlerinin dayandığı tablolar (`motion_profiles`, `motion_age_declarations`, `motion_parental_consents`, `motion_trial_ledger`, `motion_entitlements`), RPC (`motion_was_account_deleted`) ve beş uç işlev (`supabase/functions/<ad>/index.ts`). Tablo silinir/yeniden adlandırılır, sütunu düşer ya da yeniden adlandırılırsa, RPC silinip yeniden yaratılmazsa, uç işlev kalkarsa kırmızı.
3. **Migration'lar: uygulanmışlar değişmez, yeniler yalnız ekler.**
   - *Taban listesi.* `baseline_migrations`, `migration_baseline` damgasına kadar (dahil) her migration'ın sha256'sını tutar. Bu dosyalardan biri düzenlenirse ya da silinirse, ya da taban damgasına eşit/öncesi damgalı listede olmayan (geriye tarihli) yeni bir dosya eklenirse kırmızı. Bu yüzden eski bir damga taban kontrolünü dolanamaz.
   - *Yeni migration* (damga tabandan büyük) yıkıcı deyim içermez: her `drop` (tablo, sütun — `column` sözcüğü olsun olmasın —, işlev, politika, indeks, tetikleyici, şema, görünüm, tip …), `rename`, sütun tipi değişimi, `set not null`, RLS kapatma, bölüm ayırma, `set schema`, `revoke`, `delete from`, `truncate`, sözleşme tablosunda `update`, ve dinamik SQL (`do`/`execute`). Ekleyici deyimler (create, add column/constraint, index, politika, grant, insert, comment, işlev gövdeleri) geçer.
   - *Çözümleme.* Denetim ham metinde değil, yorumları (iç içe dahil), dize değişmezlerini, `$tag$…$tag$` gövdelerini ve tırnaklı adları bilen bir belirteç çözücüden (`mask_sql`) geçmiş deyimlerde yapılır; `select '--'; drop table …` gibi gizleme denemeleri kırmızıdır. Sunucu sözleşmesi (2. madde) de aynı çözücüyü ve tırnaklı şema adlarını (`"public"."tablo"`) kullanır.
   - **Kaçış işareti yoktur (Orchestration kararı H-27):** migration'a `compat-break-ok` ya da başka bir yorum yazmak hiçbir şeyi değiştirmez; yıkıcı deyim yorumla da, yorumsuz da aynı kırmızıyı verir. Bilerek kıran bir migration yolu: bilet + Orchestration kararı + kapı tabanını değiştiren AYRI PR (`migration_baseline` ve gerekiyorsa `frozen_consumers.v1.json`; ayrı gözden geçiren). **Donuk dördü kıran değişiklik hiçbir yolla geçmez** (kurucu sözü/H1 olmadan); 2. maddedeki sunucu sözleşmesi kaybı baz kaydırmayla da örtülemez, çünkü donuk uygulamaların ortak sözleşmesidir.
4. **Sessiz yeşil yok.** Manifest boşsa (uygulama, tip, tablo, RPC, uç işlev listesi), pin 40 hane değilse, baz geçersizse, migration ya da paket bulunmuyorsa ya da manifest okunamıyorsa kapı kırmızıdır; yeşil çıktı neyi saydığını yazar (uygulama, tip, tablo, migration sayıları).
5. **Pin atası** (`--check-pins`, CI'da açık). Dört uygulamanın pin SHA'sı HEAD'in atası mı; geçmiş yeniden yazıldıysa kırmızı.

## Ne denetlemez (sınır)
Yöntem imzaları, kurucu parametreleri, davranış; uç işlevin içeriği (boş `index.ts` de dosya sayılır); `$$` gövdesi içindeki çalışma zamanı mantığı. Bunun kanıtı `tools/consumer_matrix.sh`tır (beş uygulamada `pub get`, analiz, test, derleme) ve yerelde, ağır iş olarak koşar; Core CI'sında koşamaz (uygulama depoları yan yana yok, Flutter derlemeleri ağır).

**Kural:** bir uygulamanın Core pinini yükselten her PR, gövdesine `consumer_matrix.sh`ın ürettiği `consumer-matrix.json`un özetini ekler: `core_sha` yeni pine eşit, beş uygulamanın hepsi geçti (dört geçti, biri düştü kabul edilmez). Kanıtsız pin yükseltme PR'ı birleştirilmez.

## Kapının tabanını kim değiştirebilir (yönetişim)
`tools/consumer_contract/` altındaki manifesti (`frozen`, `server_contract`, `migration_baseline`, `baseline_migrations`) ya da kapının kodunu değiştiren bir PR, kapının kendisini gevşetebilir; kapı bunu kendi kendine engelleyemez (baz yükseltme PR'ı doğal olarak hem migration hem manifest değiştirir). Kural (Yönetim merge kuralı): bu dosyalara dokunan PR **yalnız Orchestration kararıyla ve ayrı bir gözden geçirenle** birleşir; PR gövdesi neyin gevşediğini (baz ileri, tablo/uygulama çıkarıldı, kalıp silindi) açıkça yazar. Kuralı otomatik zorlamak için `.github/CODEOWNERS` + dal koruması seçeneği Orchestration/H1 kararına bırakılmıştır (bu PR eklemez).

## SQL testleri (RLS, yaş-rıza, deneme defteri)
`supabase/tests/*.sql` dosyaları gerçek Postgres yığını ister; bugün yalnız `tools/local_supabase/run_local_suite.sh` ile yerelde koşar (OST-CORE-001, `docs/80-YEREL-SUPABASE.md`). **Bu PR onları CI'ya bağlamaz**: hosted koşucuda yığın (Docker, `supabase` CLI) bu oturumda koşulup doğrulanmadı. Yerelde kanıtlanmış, CI'da denenmemiştir; bağlama ayrı iş (yığın koşusu Yönetim'in "BAŞLA"sı ile).

## Paket kilitleri (karar)
`.gitignore` içindeki `packages/*/pubspec.lock` satırı kasıtlıdır: kütüphane paketleri kilit dosyası commit'lemez (Dart rehberi). Tüketici çözümlemesi her uygulamanın kendi `pubspec.lock`undadır ve pin SHA'sı oradan okunur; Core paketlerinin kilitleri uyum kanıtı sayılmaz. `motion_core`un zaten izlenen kendi kilidi bu satırdan etkilenmez.

## Kapıyı yenilemek
- Pin yükseltildiğinde (yeni uygulama pini): `python3 tools/consumer_contract/extract_used_types.py --keep --out tools/consumer_contract/frozen_consumers.v1.json --app <ad>=<uygulama-dizini>@<pin>` (uygulamalar salt-okur).
- Kapı açıkken yerelde: `python3 -m unittest tools/tests/test_consumer_contract.py -v` ve `python3 tools/consumer_contract/contract_check.py --check-pins`.
- Taban ilerlerken (yalnız yönetişim kuralındaki karardan sonra): `python3 tools/consumer_contract/extract_used_types.py --keep --baseline-from-tree <YYYYMMDDHHMMSS> --out tools/consumer_contract/frozen_consumers.v1.json --app …` (aynı uygulama listesiyle); `baseline_migrations` bu checkout'taki dosyalardan yeniden yazılır.
- `migration_baseline` yalnız bilinçli kararla ilerler (yeni migration'lar o tarihten sonra yargılanır).
