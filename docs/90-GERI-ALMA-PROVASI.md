# Geri Alma Provası: Supabase ve Mağaza (OST-025)

**Statü:** şablon · süreler ölçülmedi · maliyet 0 USD · yalnız Motion yönü ve yerel yığın; mağaza adımları H1/kurucu işidir.

## 1. Supabase: geri alma = ileri düzeltme
Migration'ın geri alması yoktur; yeni ileri-düzeltme migration'ı yazılır. İlke, sıra ve her migration'ın notu: `docs/88-MIGRATION-ILERI-DUZELTME.md` ve `docs/migration-geri-donus-notlari.v1.json`; burada tekrarlanmaz. Canlıya uygulamayı yalnız H1 / Motion yönü yapar.

## 2. Edge işlevini önceki sürüme döndürme
1. Hatalı işlevi ve onu getiren birleşme commit'ini belirle (`git log -- supabase/functions/<işlev>`).
2. Acil durumda işlev önce kapatılır (migration'a dokunmadan; `docs/88` "Bozuk migration canlıdayken").
3. Yeni dalda işlev dizinini son iyi commit'in içeriğine döndüren bir düzeltme commit'i yaz. Paylaşılan `_shared/` dosyaları başka işlevleri etkiler, onları da kontrol et.
4. Yerel yığında doğrula (bölüm 3), PR, CI yeşil, main.
5. H1 işlevi yeniden dağıtır. Bağlı migration varsa sıra: migration önce, işlev sonra (`docs/88`).

## 3. Yerel yığında prova
Koşucu: `tools/local_supabase/run_local_suite.sh` (`docs/80-YEREL-SUPABASE.md`). Yığın taze bir bilet worktree'sinde, bağlı olmayan dizinde ve tek seferde açılır.
1. `run_local_suite.sh up` · `reset` (tüm migration'lar).
2. Kasıtlı hatalı bir değişiklik uygula, `test` ile kırmızıyı gör.
3. Düzeltme migration'ını ya da önceki işlev sürümünü uygula; `test` yeşil, `migrations-check` temiz.
4. İstenirse `upgrade` ile prod'daki duruma sıfırlama + ileri uygulama provası.
5. `down`.

## 4. Ölçülecek süreler
| Adım | Süre |
|---|---|
| Hata tespiti → karar | ölçülmedi |
| İşlevi kapatma (H1) | ölçülmedi |
| Düzeltme yazma + yerel doğrulama | ölçülmedi |
| PR → CI yeşil → main | ölçülmedi |
| Canlıya uygulama + işlev dağıtımı (H1) | ölçülmedi |
| Toplam (tespit → sağlıklı) | ölçülmedi |

## 5. Mağaza tarafı (yalnız H1 / kurucu adımı)
Komut ve panel yazımı yok; yalnız adım listesi:
- App Store: aşamalı yayını durdurma; gerekirse önceki sürüme dönüş kararı.
- Google Play: aşamalı yayını durdurma; önceki sürüm.

## 6. Kabul ölçütü: prova kaydı ve ölçülen süre
Kayıt bu şablonla H1 ya da yerel provada doldurulur; doldurulana dek OST-025 "belge hazır, prova yapılmadı" durumundadır.
| Alan | Değer |
|---|---|
| Tarih (YYYY-MM-DD) | ölçülmedi |
| Yapan | ölçülmedi |
| Ortam (yerel yığın / sürüm) | ölçülmedi |
| Senaryo (migration ya da işlev) | ölçülmedi |
| Bölüm 4 süreleri | ölçülmedi |
| Sonuç ve çıkan eksikler | ölçülmedi |
| Kanıt (log dizini, commit SHA) | ölçülmedi |
