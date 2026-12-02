# Yerel Supabase Test Ortamı (OST-CORE-001)

**Statü:** koşucu `tools/local_supabase/run_local_suite.sh` · maliyet 0 USD (Docker + Supabase CLI, yalnız yerel yığın) · prod'a ve uzak projeye hiçbir istek gitmez.

Amaç: migration'ları, RLS/SQL testlerini, Edge Function davranışını ve hesap kayıt yolunu **her değişiklikten önce** yerelde koşmak (Kılavuz K5: "her migration önce yerel/test ortamında"). Bulut test ortamı (OST-035) ve yük testi (OST-027) ayrı işlerdir; CI'a bağlama OST-CORE-004'tedir.

## Önkoşul
- Kapsayıcı çalışma zamanı: **colima** (MIT) + `docker` CLI (Apache-2.0), 0 USD: `brew install colima docker`, sonra `colima start --activate=false --cpu 4 --memory 6 --disk 40` (genel docker context'i değişmez). **Docker Desktop kullanılmaz** (ticari lisans eşiği doğrulanmadı); Docker hesabına giriş yok. Ücretli plan ya da hesap girişi gerekiyorsa **durun**: yeni para kurucu sözüdür.
- `supabase` CLI (≥ 2.117), `deno` (CI ile aynı sürüm), `psql`, Flutter (Dart adımı için).
- Yük kuralı (ortak makine): `uptime` 1 dk yük > 30 ya da boş bellek < %15 iken yığın başlatılmaz.

## Tek komut
```
tools/local_supabase/run_local_suite.sh all --log-dir <yeni-boş-dizin>
```
`all` = `up` → `reset` → `test` → `down`. Çıkış kodu test sonucudur; yığın her durumda (hata, kesinti) `supabase stop` ile kapanır. Ağır iş olduğundan ortak makinede `holding/bin/agir-is-kilidi calistir -- <komut>` ile koşulur.

| Alt komut | Ne yapar |
|---|---|
| `check` | Yalnız bekçileri koşar; hiçbir araç çağırmaz |
| `up` / `down` | `supabase start -x …` / `supabase stop` (başka bayrak yok) |
| `reset` | `supabase db reset --local --no-seed` |
| `test` | migration listesi = dosya listesi; `supabase/tests/*.sql` (dosya başına PASS/FAIL); kanarya kendi istisnasıyla FAIL olmalı; 6 edge ucu gerçek yerel edge çalışma zamanında beklenen durumla yanıt verir (kimliksiz POST: dört JWT'li uç 401, `motion-parental-consent` 400, `motion-store-notifications` 404); CI'daki 9 Deno dosyası; `supabase/functions/tests/local/`; `deno fmt --check`; Dart kayıt yolu testi (en az 1 geçen, skip 0). Deno ve Dart aşamalarında 0 koşan test FAIL sayılır |
| `upgrade` | prod'daki 11 migration durumuna `reset --version`, sonra `migration up` ve 12/12 |
| `sql <dosya>…` | `psql -v ON_ERROR_STOP=1` ile dosya başına çalıştırır |
| `migrations-check` | uygulanan sürümler = `supabase/migrations/*.sql` önekleri |

Çıkış kodları: 0 geçti · 1 bir adım başarısız (`FAIL` satırı) · 2 bekçi reddi (`REJECT` satırı; hiçbir araç çağrılmadan).

## Portlar ve tek yığın kuralı
- API `55321`, DB `55322`, gölge DB `55320`, Mailpit `55324` (`supabase/config.toml`; koşucu bu portlara kilitlidir, başka port ya da adres G/Ç'den önce reddedilir).
- `project_id` (`foundation-core-2026-09-24`) her worktree'de aynıdır: **aynı anda tek yerel yığın** olur. Yığın yalnız koşunun ömrü kadar açık kalır; ikinci koşu başlamadan öncekini bitirin.
- Kullanılmayan servisler (`realtime`, `storage-api`, `imgproxy`, `studio`, `postgres-meta`, `logflare`, `vector`, `supavisor`) açılmaz; migration'lar bunları kullanmaz.

## Docker soketini koşucu seçer
Koşucu `DOCKER_HOST`u kendisi ayarlar (`unix://$HOME/.colima/default/docker.sock`) ve ortamdaki `DOCKER_HOST`/`DOCKER_CONTEXT` değerini yok sayar; böylece uzak ya da ücretli bir daemon yanlışlıkla seçilemez. Başka bir yerel çalışma zamanı için tek yol `LOCAL_SUITE_DOCKER_SOCK=/mutlak/yol/docker.sock` (yalnız yerel, mutlak, `.sock` ile biten yol; `tcp://`, `ssh://`, göreli yol reddedilir). Colima kapalıyken `up` Docker'a ulaşamaz ve `FAIL` verir.

## Bağlı dizinde koşmayın
Ana checkout (`lib/`) uzak bir projeye bağlı olabilir (`supabase/.temp/project-ref`, `linked-project.json`, `pooler-url`). Bu işaretlerden biri varsa koşucu reddeder. Koşucuyu yalnız taze bir bilet worktree'sinde çalıştırın. Elle `supabase link`, `db push`, `functions deploy`, `--linked`, `--project-ref`, uzak `--db-url` kullanılmaz.

## Yasaklar
`supabase stop --all`, `--no-backup`, `docker system/volume/image prune`, başka projenin kapsayıcısı ya da hacmi. Bunların hiçbiri koşucuda yoktur.

## Anahtarlar
Yerel anon ve service_role anahtarları `supabase status -o env` çıktısından yalnız süreç ortamına alınır; dosyaya, loga ya da rapora yazılmaz (log satırları `redact()` süzgecinden geçer). Edge testleri için sahte değerler `edge-fixture.vars` benzeri dosyalarda tutulur ve gerçek anahtar içermez.

## Ölçümler (2026-12-02, M-serisi Mac, colima 4 CPU / 6 GiB / 40 GiB, Supabase CLI 2.117.0)
- İlk çalıştırma: 8 imaj ≈ 5,1 GB iner (hariç tutulan `realtime` ve `storage-api` imajları da çekilir; kapsayıcıları açılmaz), `up` ≈ 5 dk.
- Sıcak `up` ≈ 25 sn; boştaki yığın (6 kapsayıcı: db, auth, rest, kong, edge-runtime, mailpit) ≈ 200 MiB bellek.
- Sıcak `all` (up → reset → test → down) ≈ 67 sn; sonunda kapsayıcı 0.
- Yükseltme provası (`upgrade`): 11 migration'a sıfırlama + `migration up` + 12/12 + SQL testleri ≈ 47 sn.
- `supabase/seed.sql` yoktur; CLI "no files matched pattern" uyarısı verir, zararsızdır (`reset` zaten `--no-seed` ile çalışır).

## Taban testleri (053/054/083 bunların üstüne kurulur)
`supabase/functions/tests/local/`: `membership_local_test.ts` (kimliksiz 401, satırsız hesap, mağaza çağrısı sayacı) ve `consent_request_local_test.ts` (veli izni isteği: 1 posta, 1 bekleyen satır). Üretim işleyicileri süreç içinde yerel gerçek yığına karşı koşar; mağaza ana makineleri sayaçlı saplamadır, başka dış ana makine hata verir.
