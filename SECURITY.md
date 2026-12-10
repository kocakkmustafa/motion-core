# Güvenlik Politikası

Motion Core, Yula Lab uygulamalarının ortak altyapısıdır. Güvenlik sorunlarını ciddiye alırız; bildirimler için teşekkür ederiz.

## Bir açığı nasıl bildirirsiniz

Lütfen açığı **herkese açık bir Issue ya da PR'da yazmayın.**

1. Deponun **Security** sekmesinden **Report a vulnerability** düğmesini kullanın (GitHub özel güvenlik bildirimi).
2. Düğmeyi göremiyorsanız, ayrıntı vermeden "güvenlik bildirimi var" diyen bir Issue açın; sizinle özel bir kanal kurulur.

Bildirimde şunlar işimizi hızlandırır: etkilenen sürüm ya da commit, adım adım yeniden üretim, beklenen ve görülen sonuç. Gerçek kullanıcı verisi, parola ya da anahtar paylaşmayın.

## Ne bekleyebilirsiniz

- Bildiriminizi en kısa sürede alındı olarak yanıtlarız.
- Doğrulanan açık için düzeltme planını ve tahmini zamanı paylaşırız.
- Düzeltme yayımlandıktan sonra, isterseniz katkınızı anarız.

## Kapsam

Bu depodaki ortak paketler (`packages/`), sunucu işlevleri (`supabase/`), derleme/CI yapılandırması ve bağımlılık kilitleri kapsamdadır. Üçüncü taraf bileşenlerin kendi açıkları için lütfen ilgili projeye bildirin; bizi etkiliyorsa bize de haber verin.

## Biz ne yapıyoruz

Bağımlılık açıkları (osv-scanner) ve sır taraması (gitleaks) her değişiklikte ve haftalık olarak CI'da koşar; Dependabot haftalık güncelleme önerir. CI eylemleri sabit sürüme kilitlidir ve en az yetkiyle çalışır.
