# Migration İleri-Düzeltme Politikası ve Geri Dönüş Notu Kapısı (YENİ-17)

**Statü:** CI işi `app-specific-word-scan` içindeki iki adım · maliyet 0 USD · yalnız Python standart kitaplığı; ağ ve canlı Supabase gerekmez.

Depoda **down-migration yoktur** ve olmayacaktır. Bu belge geri almanın nasıl yapıldığını, canlıya uygulama sırasını ve her migration için tutulan geri dönüş notunu tanımlar.

## Politika
1. **Migration'lar yalnız ileri yönlüdür ve ekleyicidir** (bkz. `docs/85-GERIYE-UYUM-KAPISI.md`: uygulanmış dosyalar taban sha256 listesindedir, değişmez). Dosyada `down`, geri alma bloğu ya da "yorumla geri al" yoktur.
2. **Geri alma = yeni bir ileri-düzeltme migration'ı.** Hatalı migration'ı düzenleme, silme ya da yerinden oynatma; yeni, daha büyük damgalı bir dosya yaz (işlevlerde `create or replace`, yetkide `grant`/`revoke`, politikada `drop policy` + `create policy`). Tablo, sütun ya da veri DÜŞÜRMEK son çaredir; geri dönüşsüzdür ve ayrı karar ister.
3. **Veri kaybı riski dürüst işaretlenir.** `var` = migration ya da geri alma yolu satır siler/yeniden yazar, kısıt daraltır, ya da eklediği işlev çağrılınca veri siler. `yok` = yalnız işlev gövdesi, yetki ya da önemsiz geçici sayaç.
4. **Yeni migration, notu olmadan birleşmez.** CI kapısı (aşağıda) `supabase/migrations/*.sql` altındaki her dosya için not girdisi arar; yoksa kırmızı.
5. Geriye uyum kapısı (OST-CORE-004) ayrıca geçerlidir: yeni migration kaba kuraldan geçmiyorsa Orchestration kararı + tabanı taşıyan ayrı PR gerekir. İleri-düzeltme migration'ı da bu yolu izler.

## Canlıya uygulama: sıra ve kim
- **Kim:** oturum hazırlar, kuru koşuyu yapar, komutu başlatır ve geri okur; **kurucu bu adım için tarihli sözünü verir ve `UPDATE` sözcüğünü klavyeden kendisi yazar**. Araç: `tools/live_update/live_update.py` (`docs/96-CANLI-GUNCELLEME.md`). PR'lar, CI ve bu depodaki hiçbir iş kendiliğinden canlıya gitmez.
- **Sıra:** önce yerel koşu (`docs/80-YEREL-SUPABASE.md`: `run_local_suite.sh all`), PR CI yeşil, main'e birleşme; sonra migration canlıya uygulanır; **ardından** ona dayanan uç işlevi dağıtılır (örnek: `20261204120000_motion_consent_device_caps_v2.sql` önce, edge sonra). Edge önce giderse eksik işlevden 503 döner.
- **Bozuk migration canlıdayken:** geri sarma yok; dur, ileri-düzeltme migration'ını yaz, aynı yoldan (yerel → CI → main → kurucunun sözü) uygula. Acil durumda uç işlevi önce devreden çıkarılır (migration'a dokunmadan): anahtarı (ayarı) olan işlevde kurucu ayarı kaldırır (alarmda önce GitHub'daki `HEALTH_ALARM_WATCH` silinir, `docs/94`), olmayanda önceki kaynak yeniden konur (`docs/90`, bölüm 2).
- Para, fiyat ya da canlıda geri dönüşsüz veri silme gerektiren düzeltme kurucu sözü ister (Anayasa §3).

## Geri dönüş notu şablonu
Notlar `docs/migration-geri-donus-notlari.v1.json` içindedir (makinece okunur). Uygulanmış migration dosyalarının içeriği DEĞİŞTİRİLMEZ; not ayrı dosyada tutulur.

| Alan (JSON anahtarı) | İçerik |
|---|---|
| `dosya` | `supabase/migrations/` altındaki dosya adı (birebir) |
| `ne_degisir` | Migration'ın şemaya/işlevlere/yetkiye yaptığı değişiklik |
| `geri_alma` | İleri-düzeltme taslağı: hangi türde yeni migration, neye dikkat |
| `veri_kaybi_riski` | `var` ya da `yok` |
| `veri_kaybi_aciklama` | Riskin nedeni (DROP/DELETE/UPDATE, kısıt daraltma, çağrılınca silen işlev) ya da neden yok |
| `uygulamalara_etkisi` | Donuk uygulamalara ve uç işlevlere etkisi |

Yeni migration eklerken aynı PR'da bu dosyaya girdi eklenir; dört metin alanı boş olamaz.

## Kapı
Kaynak: `tools/check_migration_notes.py` · testi: `tools/tests/test_migration_notes.py` (CI'da `app-specific-word-scan` işinde iki adım; `continue-on-error` yok). `consumer-contract` işi `contract_check.py`de sabit metindir (85 §7); bu yüzden kapı o işe eklenmedi.

Kırmızı: notu olmayan migration · notta olup dosyası olmayan ya da yinelenen girdi · eksik/boş zorunlu alan · `veri_kaybi_riski` `var`/`yok` dışında · migration ya da not dosyası bulunamaması (sessiz yeşil yok). Negatif test sahte ağaçta notsuz migration'ın kırmızı verdiğini gösterir.

## Bugünkü durum (2027-01-02)
30 migration'ın 30'unda not var. `veri_kaybi_riski: var` (16): `20260924230933_motion_foundation` · `20260924230952_motion_deleted_account_receipts` · `20260924230957_motion_plus_scope` · `20260925072659_motion_store_review_access` · `20261021190000_motion_age_consent_retention` · `20261025120000_motion_trial_ledger` · `20261117100000_motion_under13_device_consent` · `20261203010000_motion_deleted_receipts_retention` · `20261203100000_motion_consent_device_caps` · `20261204100000_motion_observations` · `20261222140000_motion_ostinato_progress` · `20261222150000_motion_unconsented_accounts` · `20261222170000_motion_consent_refusal` · `20261222200000_motion_counter_retention` · `20270101150000_motion_cleanup_newer_auth_tables` · `20270102130100_motion_cleanup_family_seats`. Gerekçeler not dosyasındadır.
