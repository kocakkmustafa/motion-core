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
`all` = `up` → `reset` → `test` → `down`. Çıkış kodu test sonucudur; yığın her durumda (hata, SIGTERM/SIGHUP, kesinti) `supabase stop` ile kapanır; kapatma başarısızsa yeşil bir koşu bile çıkış 1 verir. Ağır iş olduğundan ortak makinede `holding/bin/agir-is-kilidi calistir -- <komut>` ile koşulur.

| Alt komut | Ne yapar |
|---|---|
| `check` | Yalnız bekçileri koşar; hiçbir araç çağırmaz |
| `up` / `down` | `supabase start -x …` / `supabase stop` (başka bayrak yok) |
| `reset` | `supabase db reset --local --no-seed` |
| `test` | migration listesi = dosya listesi; `supabase/tests/*.sql` (dosya başına PASS/FAIL, 0 dosya FAIL); kanarya kendi istisnasıyla FAIL olmalı; edge duman testi (aşağıda); CI'daki 9 Deno dosyası (≥ 95 geçen) ve `supabase/functions/tests/local/` (≥ 6 geçen): 0 kalan, 0 atlanan (ignored), çıkış kodu 0; `deno fmt --check`; `deno check` (CI'daki 6 işlev girişi); Dart kayıt yolu testi (≥ 1 geçen, skip 0). Eşikler bugünkü sayılardır; test eklemek serbest, silmek ya da atlatmak FAIL verir |
| `upgrade` | prod'daki 11 migration durumuna `reset --version`, sonra `migration up`, 12/12 ve SQL testleri |
| `sql <dosya>…` | `psql -v ON_ERROR_STOP=1` ile dosya başına çalıştırır |
| `migrations-check` | uygulanan sürümler = `supabase/migrations/*.sql` önekleri |

Çıkış kodları: 0 geçti · 1 bir adım başarısız (`FAIL` satırı) · 2 bekçi reddi (`REJECT` satırı). Statik bekçiler (adres, port, bağlı dizin, soket, seçenek) hiçbir araç çağrılmadan reddeder; iki çalışma zamanı bekçisi tek bir `supabase status` sonrası reddedebilir: `all` zaten çalışan bir yığın bulursa ve veritabanı adresi çalışan yığınınki değilse (hiçbiri start/reset/stop/psql çağırmaz).

### Edge duman testi
Kimliksiz `POST {}` ile 6 işlev yoklanır: `motion-check-membership`, `motion-delete-account`, `motion-offer-eligibility`, `motion-verify-purchase` → 401; `motion-parental-consent` → 400 ve gövdede `invalid_action`; `motion-store-notifications` → 404 ve gövdede `not_found`. **Ne kanıtlar:** yerel edge çalışma zamanı ve ağ geçidi altı yol için yanıt veriyor. Dört JWT'li uçta 401'i işleyiciden önce ağ geçidi verir (gerçek yığında 2026-12-02 doğrulandı: gövde `UNAUTHORIZED_NO_AUTH_HEADER` / "Missing authorization header"), yani 401 o işlevin ayağa kalktığını kanıtlamaz; işleyicisi gerçekten çalışan iki uçta (JWT kapısı yok) gövde de denetlenir. İşleyici davranışı `supabase/functions/tests/local/` testlerindedir.

## Portlar ve tek yığın kuralı
- API `55321`, DB `55322`, Mailpit `55324` koşucuya kilitlidir: `supabase/config.toml` içindeki `[api]`, `[db]`, `[local_smtp]` portları bunlar olmalı, başka port ya da adres G/Ç'den önce reddedilir; yalnız tam `127.0.0.1` kabul edilir (`localhost` değil). Gölge DB `55320` config.toml'da tanımlıdır ama koşucu onu denetlemez.
- `project_id` (`foundation-core-2026-09-24`) her worktree'de aynıdır: **aynı anda tek yerel yığın** olur. `all` bunu zorlar: `$TMPDIR/ostinato-motion-local-supabase.lock` kilidini alır (sahibi ölmüşse devralır; sahibi yaşıyorsa ya da pid dosyası yoksa `REJECT`) ve başka bir yığın çalışıyorsa `REJECT` verir, ona dokunmaz. Elle `up`/`reset` için de kuralı siz uygulayın: ikinci koşu başlamadan öncekini bitirin.
- Kullanılmayan servisler (`realtime`, `storage-api`, `imgproxy`, `studio`, `postgres-meta`, `logflare`, `vector`, `supavisor`) açılmaz; migration'lar bunları kullanmaz.

## Docker soketini koşucu seçer
Koşucu `DOCKER_HOST`u kendisi ayarlar (`unix://$HOME/.colima/default/docker.sock`) ve ortamdaki `DOCKER_HOST`/`DOCKER_CONTEXT` değerini yok sayar; böylece uzak ya da ücretli bir daemon yanlışlıkla seçilemez. Başka bir yerel çalışma zamanı için tek yol `LOCAL_SUITE_DOCKER_SOCK=/mutlak/yol/docker.sock` (yalnız yerel, mutlak, `.sock` ile biten yol; `tcp://`, `ssh://`, göreli yol reddedilir). Colima kapalıyken `up` Docker'a ulaşamaz ve `FAIL` verir.

## Bağlı dizinde koşmayın
Ana checkout (`lib/`) uzak bir projeye bağlı olabilir (`supabase/.temp/project-ref`, `linked-project.json`, `pooler-url`). Bu işaretlerden biri varsa koşucu reddeder. Koşucuyu yalnız taze bir bilet worktree'sinde çalıştırın. Elle `supabase link`, `db push`, `functions deploy`, `--linked`, `--project-ref`, uzak `--db-url` kullanılmaz.

## Yasaklar
`supabase stop --all`, `--no-backup`, `docker system/volume/image prune`, başka projenin kapsayıcısı ya da hacmi. Bunların hiçbiri koşucuda yoktur.

## Anahtarlar
Yerel anon ve service_role anahtarları `supabase status -o env` çıktısından yalnız süreç ortamına alınır; dosyaya, loga ya da rapora yazılmaz. Konsola ve log dosyalarına giden her araç çıktısı (supabase, psql, deno, flutter) `redact()` süzgecinden geçer: JWT, `sb_secret_`/`sb_publishable_`, URL parolası, `JWT secret │ ` ve `JWT secret: ` satırları, `Access Key │ ` satırı, `*_KEY=`/`*_SECRET=` atamaları ve JSON'daki `"…key"/"…secret"/"…token"/"…password"` alanları. Komut satırında (`ps`'te görünen argv) anahtar yoktur; veritabanı adresi yerel varsayılan parolayı (`postgres`) içerir ve yalnız 127.0.0.1'e gider.

## Ortam ve ağ
Koşucu başlarken çağıranın ortamını temizler: `PG*` (örn. `PGHOSTADDR`, `PGSERVICE` psql'i adres denetimini aşıp başka yere yönlendirir), `SUPABASE_*` (CLI port/proje geçersiz kılmaları, erişim jetonu), `DATABASE_URL`, her `DOCKER_*` ve tüm `*_proxy` değişkenleri araçlara ulaşmaz; `NO_PROXY=127.0.0.1` verilir, `curl` `--noproxy '*'` ile çalışır. Böylece yerel anahtarlar bir vekil sunucusundan geçemez. Çağıranın verebildiği tek girdiler: `--log-dir`, `LOCAL_SUITE_ROOT` (başka bir motion-core kökü; yine config portları ve bağlı-dizin bekçisinden geçer), `MOTION_LOCAL_API_URL` / `MOTION_LOCAL_DB_URL` / `MOTION_LOCAL_MAILPIT_URL` (yalnız tam 127.0.0.1 ve sabit port; veritabanı adresi verilse bile koşucu önce çalışan yığını `supabase status` ile doğrular), `LOCAL_SUITE_DOCKER_SOCK`.

## Ölçümler (2026-12-02, M-serisi Mac, colima 4 CPU / 6 GiB / 40 GiB, Supabase CLI 2.117.0)
- İlk çalıştırma: 8 imaj ≈ 5,1 GB iner (hariç tutulan `realtime` ve `storage-api` imajları da çekilir; kapsayıcıları açılmaz), `up` ≈ 5 dk.
- Sıcak `up` ≈ 25 sn; boştaki yığın (6 kapsayıcı: db, auth, rest, kong, edge-runtime, mailpit) ≈ 200 MiB bellek.
- Sıcak `all` (up → reset → test → down; `deno check` dahil) ≈ 70–85 sn (82 sn ölçüldü); sonunda kapsayıcı 0.
- Yükseltme provası (`upgrade`): 11 migration'a sıfırlama + `migration up` + 12/12 + SQL testleri ≈ 45 sn (yığın açıkken).
- `supabase/seed.sql` yoktur; CLI "no files matched pattern" uyarısı verir, zararsızdır (`reset` zaten `--no-seed` ile çalışır).

## Göç sırası kanıtı (O2-021)
**Soru:** boş bir veritabanına bütün zinciri uygulamak ile "önceki sürüm"deki (kişisiz örnek satırlı) bir veritabanına kalan göçleri uygulamak aynı şemaya varır mı, donuk dört uygulamanın sözleşmesi bozulmadan? `upgrade` yalnız sürüm listesini ve SQL testlerini denetler; bu kanıt iki şemayı birebir karşılaştırır.

```
tools/migration_order/migration_order_proof.sh --out-dir <yeni-boş-dizin>
```
Aynı yerel yığını, aynı bekçileri (bağlı dizin, sabit portlar, colima soketi ya da `LOCAL_SUITE_DOCKER_SOCK`, `PG*`/`SUPABASE_*`/`DOCKER_*`/vekil temizliği) ve aynı tek yığın kilidini (`$TMPDIR/ostinato-motion-local-supabase.lock`) kullanır; çalışan bir yığın varsa `REJECT` verir, sonunda her durumda `supabase stop`. Uzak proje, canlı okuma, anahtar yok. Ortak makine kuralı (1 dk yük > 30 ya da boş bellek < %15 iken başlatma) yukarıdaki gibi **elle** uygulanır; betik yükü okumaz.

**Önceki sürüm seçimi:** donuk dört uygulamanın (Choreia, Gravita, JabLab `5b15308`, Lissom `4145a04`) Core pinlerinin her biri `supabase/migrations/` altında aynı 11 dosyayı bilir; sonuncusu `20261029120000`. Bu, `upgrade`ın kullandığı ve 2026-12-01 canlı okumasındaki 11 kayıtla aynı sayıdır. Betik bunu her koşuda git'ten yeniden türetir (pin başına son göçün en küçüğü) ve her pinin o sürüme kadarki göç dosyalarının bu ağaçtakilerle **ad ve içerikçe** (git blob) aynı olduğunu denetler; sabitten (`PREVIOUS_VERSION`, `migration_order_compare.py`) ya da içerikten sapma kırmızıdır. Pin nesneleri klonda olmalıdır (CI'da `actions/checkout` ile `fetch-depth: 0`; sığ klonda hata bunu söyler). Canlıdaki 11 kaydın içeriğinin bu 11 dosyayla aynı olduğu doğrulanmadı (canlı okuma bu işin dışında).

| Adım | Ne yapılır |
|---|---|
| A · boş | `db reset --local --no-seed` → 21/21 göç; sürüm listesi, katalog envanteri, şema dökümü, `supabase/tests/*.sql` |
| B · önceki sürüm | `db reset --version 20261029120000` → 11/11; envanter; `previous_version_sample.sql` (o sürümdeki 7 `public` tablosunun hepsine ve `auth.users`a kişisiz satır: sabit `0a210000-…` UUID'ler, e-posta yok, özetler yer tutucu kelimelerin sha256'sı; biri yaş tetikleyicisinden geçer); parmak izi; `supabase migration up --local` → 21/21; parmak izi; envanter; döküm; örnek silinir (`previous_version_sample_cleanup.sql`, kalan satır 0 olmalı: SQL testleri tablo sahibi olarak satır sayar ve eski bildirimleri temizler, yabancı satır onları bozar); SQL testleri |
| Negatif kontroller | B'ye önce bir fazladan indeks, sonra bir fazladan yetki (`grant`); her biri kendinden önceki duruma göre hem dökümde hem envanterde fark üretmeli (karşılaştırma kör değil) |
| Sözleşme kapısı | `contract_check.py` çıktısı ve izlenen `tools/consumer_contract/*` + `test_consumer_contract.py` dosyalarının sha256'ları önce ve sonra aynı, iki çıkış kodu 0. Bu kapı dosya tabanlıdır ve veritabanına bakmaz: yalnız "statik kapı yeşil, kapı dosyalarına dokunulmadı" der. Veritabanı tarafındaki sözleşme kanıtı aşağıdaki eklemeli denetim ve sunucu sözleşmesi satırıdır |

**Yeşil koşulları** (`migration_order_compare.py report`, `evidence.json` yazar): normalleştirilmiş `pg_dump --schema-only --no-comments` farkı 0 satır (yorum satırları, `SET`, `set_config` ve `\restrict` rastgele anahtarı atılır); katalog envanteri (`schema_inventory.sql`: şema, ilişki türü/RLS/sahip, sütun sırası/türü/NOT NULL/varsayılan, kısıt, indeks, politika, işlev imzası + kaynak md5 + `security definer`/`search_path`, tetikleyici, tablo/sütun/işlev/şema yetkileri, varsayılan yetkiler, eklenti; görünüm tanımı ve enum etiketleri yalnız dökümde) farkı 0; örnek satırlar kayıpsız (7 `public` tablosunun o sürümdeki bütün sütunları ile `auth.users`ın örnekte doldurulan sütunlarında satır sayısı ve içerik md5'i aynı) ve testlerden önce silinmiş; önceki sürümün `public` tabloları ve sütun türleri sonda duruyor, hiçbir eski sütun sonradan NOT NULL olmuyor, istemcinin (anon/authenticated/PUBLIC) çağırabildiği her işlevin imzası ve dönüş türü duruyor; donuk sunucu sözleşmesi (5 tablo, 1 RPC) hem önceki hem son sürümde var; SQL testleri iki yolda da tüm dosyalarda PASS; iki negatif kontrol görülüyor; sözleşme kapısı değişmedi. Çıkış kodları: 0 geçti · 1 bir adım ya da denetim başarısız (`FAIL` satırı; araçların kendi çıkış kodu dışarı sızmaz) · 2 bekçi reddi · 130/143 kesinti.

**Testler:** `python3 -I -m unittest discover -s tools/migration_order -p 'test_*.py' -v` (Docker'sız: normalleştirme, envanter, eklemeli denetim, önceki sürüm türetimi ve pin içerik sapması, örnek kişisizliği ve kapsamı, rapordaki her kırmızı yol, bekçiler). `MIGRATION_ORDER_STACK=1` ile aynı komut yığın kanıtını da koşar. Test `tools/tests/` altında değildir (orası korunan kapı klasörü, docs/85); CI'ya bağlanması `ci.yml` değişikliği ister ve ayrı karardır.

**Bilinen sınırlar:**
- İki yol aynı yerel Supabase sürümünün `auth`/`storage` tabanından başlar; platform şemasının canlıdakiyle aynı olduğu kanıtlanmaz. `pg_cron` yerelde kurulu değildir; zamanlama işlevleri iki yolda da yalnız tanımlanır.
- Şema dökümü ve envanter şunları görmez: roller ve rol üyelikleri, `ALTER ROLE/DATABASE … SET` ayarları, göçlerin yazdığı yapılandırma ya da tohum satırları (ör. `storage.buckets`, `cron.job`), nesne yorumları. Bugünkü 22 göçün yalnız sonuncusu veri yazar (aşağıda); yapılandırma ya da tohum satırı yazan bir göç eklenirse bu kanıt genişletilmeden yeşil kalabilir.
- `20261222150000_motion_unconsented_accounts.sql`, veli isteği olan hesaplar için `motion_parent_mail_attempts` satırlarını doldurur; döküm bunu görmez, `supabase/tests/unconsented_accounts_local.py` denetler.
- Eklemeli denetim önceki sürümden sona şunları kırmızı saymaz: yetki ve politika daralması (güvenlik göçleri istemci yetkisini bilerek daraltır, ör. `20261204110000`), yeni ya da sıkılaşan CHECK/UNIQUE, düşen sütun varsayılanı, işlev gövdesi. A = B eşitliği de bunları yakalamaz, çünkü iki yol aynı göçleri uygular. İstemcinin hâlâ yazıp okuyabildiğini yalnız SQL testlerinin kapsadığı davranışlar gösterir; `docs/85` kapısı dosya tabanlıdır, veritabanı davranışını kanıtlamaz.
- Göçlerin içindeki zamana bağlı değerler (ör. `created_at default now()` ile doldurulan eski satırlar) veri olduğu için karşılaştırmaya girmez.
- Sunucu-içi işlevlerin (istemciye kapalı) imzası sonraki göçte değişebilir (`20261117100000`, `motion_store_age_declaration`); son biçimleri A = B eşitliğiyle kapsanır.

## Son prova (O2-105)
**Soru:** mağazadaki uygulamaların istemci kodu, bütün göçlerden sonra bugünkü servisle çalışır mı; zincir ve bütün erişim testleri aynı ağaçta yeşil mi?

```
python3 tools/final_rehearsal/final_rehearsal.py --out-dir <yeni-dizin> [--part chain] [--part access] [--part clients]
```
Bölüm verilmezse üçü sırayla koşar; yığını kendisi açar ve kapatır, kilit ve bekçiler yukarıdakilerle aynıdır. Commit'lenmemiş değişiklikte başlamaz. Çıkış: 0 yeşil · 1 kırmızı · 2 başlamadı · 130/143 kesildi (koşan adım biter, temizlik yapılır, sonuç yazılmaz). Sonuç `result.json` içindedir ve commit'i yazar.

| Bölüm | Ne koşar |
|---|---|
| `chain` | Göç sırası kanıtı (yukarıda) |
| `access` | `run_local_suite.sh all`: bütün SQL dosyaları, bütün Deno testleri, bu ağacın istemcisi |
| `clients` | Veritabanı yayınlanmış uygulamaların bildiği sürüme kurulur; `released_clients.v1.json` içindeki her istemci orada hesap açar; kalan göçler gelir; aynı hesaplar ve yenileri o istemcilerle ve bu ağacın istemcisiyle kullanılır. İki kontrol (adı değişen sütun, adı değişen yanıt alanı) yalnız kendi testini ve beklenen nedenle kırmızı yapmalıdır |

Yeni bir uygulama sürümü çıkınca commit'i `released_clients.v1.json` içine eklenir; bu commit'ler bir dalda ya da etikette kalmalıdır. GitHub'da `final-rehearsal` iş akışı yayından önce elle başlatılır: üç bölümü koşar, sonucu ve düşen Deno testinin adını günlüğe yazar. Docker'sız testler: `python3 -I -m unittest discover -s tools/final_rehearsal -p 'test_*.py' -v`.

**Sınırlar:** uygulamanın kendisi değil, Core istemci paketleri koşar. Mağaza ve posta sunucusu yerel taklittir; bu yüzden satın alma, üyeliğin mağazaya yeniden sorulması, deneme ve veli izni işlevleri yerel uç çalışma ortamında değil, Deno sürecinde koşar. Canlı ayarlar, canlı veri ve göçler ile işlevlerin yayını arasındaki an (yeni tablolar, eski işlevler) kapsam dışıdır.

## Taban testleri (053/054/083 bunların üstüne kurulur)
`supabase/functions/tests/local/`: `membership_local_test.ts` (kimliksiz 401, satırsız hesap, mağaza çağrısı sayacı) ve `consent_request_local_test.ts` (veli izni isteği: 1 posta, 1 bekleyen satır). Üretim işleyicileri süreç içinde yerel gerçek yığına karşı koşar; mağaza ana makineleri sayaçlı saplamadır, başka dış ana makine hata verir.

## Şifre için yakın zamanda giriş (O2-060, OST-093)
`config.toml` içinde `secure_password_change = true`: 24 saatten eski oturumla şifre değişmez, sunucu `reauthentication_needed` döner. Canlı projenin ayrı ayarı vardır; bu dosya onu değiştirmez.
- `password_change_local_test.ts` (koşucu ve CI): girişten hemen sonra ve sıfırlama bağlantısından şifre değişir.
- `supabase/tests/secure_password_change_local.py` (CI'da değil, `up` sonrası elle): 23 ve 25 saatlik oturum, yenilenen belirteç, eski şifrenin kalması, bir günden uzun açık kalan sıfırlama formu. Oturumun yaşı API'den değişmediği için `psql` kullanır; yalnız `127.0.0.1:55322` kabul edilir. İz bırakır: ardından `test` koşulacaksa önce `reset` gerekir, yoksa bir SQL dosyası kırmızı olur.
