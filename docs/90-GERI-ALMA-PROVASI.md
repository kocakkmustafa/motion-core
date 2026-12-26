# Geri Alma Provası: Supabase ve Mağaza (OST-025)

**Statü:** 2026-12-26'da güncellendi · süreler ölçülmedi · maliyet 0 USD · ilk gerçek ölçüm deneme projesinde yapılır (`docs/93-DENEME-PROJESI-KURULUMU.md`); mağaza adımları kurucunundur. Olay anında izlenecek sayfa uygulama deposundadır: `docs/operations/INCIDENT-RUNBOOK.md`.

## 1. Supabase: geri alma = ileri düzeltme
Migration'ın geri alması yoktur; yeni ileri-düzeltme migration'ı yazılır. İlke, sıra ve her migration'ın notu: `docs/88-MIGRATION-ILERI-DUZELTME.md` ve `docs/migration-geri-donus-notlari.v1.json`; burada tekrarlanmaz. Canlıda kim ne yapar: oturum hazırlar ve geri okur, kurucu tarihli sözünü verir ve `UPDATE` yazar (`docs/88`).

## 2. Edge işlevini önceki sürüme döndürme
Önce canlı iyileşir, sonra kaynak düzelir.
1. Hatalı işlevi ve geri dönülecek commit'i belirle: son dağıtımın kaydında geri dönüş olarak yazan commit; kayıt ad vermiyorsa değişiklikten önce canlıda olan. İkisi de yazmıyorsa DUR, tahmin etme.
2. O commit'in temiz bir kopyasını aç: `git worktree add --detach <yeni klasör> <commit>`. İşlev, içe aktardığı bütün `_shared/` dosyalarıyla birlikte bu kopyadan gider.
3. **Anahtar okumasına bak:** `<klasör>/supabase/functions/_shared/motion_api_keys.ts` yoksa o kaynak yalnız Supabase'in eski anahtarlarını (`anon`, `service_role`) bilir ve yalnız bu anahtarların hâlâ açık olduğu bir projede çalışır. 2025-11-01'den sonra açılan ya da duraklatılıp geri getirilen projede eski anahtar yoktur (sağlayıcının duyurusu).
4. Araçla geri koy (`docs/96-CANLI-GUNCELLEME.md`): `python3 tools/live_update/live_update.py functions <işlev …> --root <klasör>` kuru koşudur; aynı satır `--go` ile gönderir, `UPDATE` sözcüğünü kurucu yazar. `motion-parental-consent` her zaman tek başına gider. Migration'lara dokunulmaz.
5. Geri oku: `check` (sürüm numarasının bir artması beklenir; gerçek sağlayıcıda henüz görülmedi), işlevin yanıt kodu, telefonda bir bakış.
6. Sonra kaynağı düzelt: yeni dalda düzeltme commit'i. Paylaşılan `_shared/` dosyaları başka işlevleri etkiler, onları da kontrol et. Yerel yığında doğrula (bölüm 3), PR, CI yeşil, main; oradan aynı araçla yeniden dağıt. Bağlı migration varsa sıra: migration önce, işlev sonra (`docs/88`).

## 3. Yerel yığında prova
Koşucu: `tools/local_supabase/run_local_suite.sh` (`docs/80-YEREL-SUPABASE.md`). Yığın taze bir bilet worktree'sinde, bağlı olmayan dizinde ve tek seferde açılır.
1. `run_local_suite.sh up` · `reset` (tüm migration'lar).
2. Kasıtlı hatalı bir değişiklik uygula, `test` ile kırmızıyı gör.
3. Düzeltme migration'ını ya da önceki işlev sürümünü uygula; `test` yeşil, `migrations-check` temiz.
4. İstenirse `upgrade` ile prod'daki duruma sıfırlama + ileri uygulama provası.
5. `down`.

## 4. Ölçülecek süreler
Deneme projesinde ölçülen süre canlının süresi değildir; ayrı satırda durur.

| Adım | Süre |
|---|---|
| Hata tespiti → karar | ölçülmedi |
| Beş işlevi önceki kaynağa döndürme, deneme projesinde (O2-110) | ölçülmedi |
| Beş işlevi yeniden bugünkü kaynağa alma, deneme projesinde (O2-110) | ölçülmedi |
| Erişim anahtarı + işlevi önceki kaynağa döndürme, canlıda | ölçülmedi |
| Düzeltme yazma + yerel doğrulama | ölçülmedi |
| PR → CI yeşil → main | ölçülmedi |
| Canlıya uygulama + işlev dağıtımı | ölçülmedi |
| Toplam (tespit → sağlıklı) | ölçülmedi |

## 5. Mağaza tarafı (yalnız kurucu)
Hiçbir mağaza yayımlanmış bir uygulamayı eski sürüme döndürmez. Durdurmak yalnız yayılmayı keser; yeni sürümü almış kişilerde o sürüm kalır. Çare, daha yüksek build numaralı yeni bir derlemedir.
Ostinato 2.0 herkese aynı anda açılır (kurucu kararı, 2026-12-26): duraklatılacak bir aşamalı yayın yoktur. Mağazaların kendi yardım sayfalarından, 2026-12-26'da okundu; paneller görülmedi:
- App Store: Apple'ın sayfaları yalnız yayındaki sürümü durduran bir yol saymaz; saydığı yol yeni sürüm ya da uygulamayı satıştan kaldırmaktır (24 saat içinde).
- Google Play: bir kanaldaki ilk yayın durdurulamaz; yol uygulamayı yayından kaldırmaktır. İkinci üretim yayınından sonra "Halt rollout" %100'de de çalışır ve o sürümü henüz almamış olanlara, politika ihlali yoksa, önceki sürümü verir.
- Kaynaklar ve tablo: uygulama deposu, `docs/operations/STAGED-ROLLOUT-PLAN.md` 6. Ayrıntı ve build listesi: `INCIDENT-RUNBOOK.md` 3.3.

## 6. Kabul ölçütü: prova kaydı ve ölçülen süre
Kayıt bu şablonla deneme projesindeki ya da yerel provada doldurulur; doldurulana dek OST-025 "belge hazır, prova yapılmadı" durumundadır.
| Alan | Değer |
|---|---|
| Tarih (YYYY-MM-DD) | ölçülmedi |
| Yapan | ölçülmedi |
| Ortam (yerel yığın / sürüm) | ölçülmedi |
| Senaryo (migration ya da işlev) | ölçülmedi |
| Bölüm 4 süreleri | ölçülmedi |
| Sonuç ve çıkan eksikler | ölçülmedi |
| Kanıt (log dizini, commit SHA) | ölçülmedi |
