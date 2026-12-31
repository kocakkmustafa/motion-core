## 0.4.1 — 2026-12-31 — MediaPipe Tasks 0.10.33 on iOS, 0.10.35 on Android

iOS `MediaPipeTasksVision` 0.10.21 → 0.10.33, Android `tasks-vision` 0.10.29 →
0.10.35. The Dart API, the channel messages and the native code of the bridge
are unchanged; only the library tag of the envelopes names the new version. The
iOS `MPPPoseLandmarker` headers of both versions are identical, the Android
library asks for the same other packages as before and still for API 24.

The versions differ on purpose. The iOS pod of 0.10.35 brings a network client
that sends use statistics of the library; 0.10.21 and 0.10.33 have no network
code (read from the symbols and strings of the files). Android had such a
client before and has it unchanged; the app decides there whether it can send.

The pods of 0.10.33 are packed with a wrong table of contents (`Info.plist` of
the xcframeworks names `<pod>.a`, the archive holds `<pod>.framework`), so a
consumer needs the `pre_install` step of Ostinato's `ios/Podfile`; without it
Swift does not find the module. The podspec now names the system libraries that
the module map of 0.10.21 used to ask for.

A consumer that moves its pin here needs iOS 15 or later (the pod asks for it;
0.10.21 asked for iOS 12, this plugin for 14). Nothing changes for a consumer
that keeps its pin. A new library version can move the landmarks a little: each
consumer measures its own thresholds again.

## 0.4.0 — 2026-11-05 — isteğe bağlı önizleme texture'ı

`start/startOwned/CameraCaptureLease.start` yeni `preview` bayrağını alır
(varsayılan `false`). `false` iken kanal mesajı ve native davranış bire bir
eskisidir; mevcut tüketiciler (Ostinato dahil) değişmeden çalışır. `true` iken
aynı kamera oturumu bir Flutter texture'ına da çizer; `CameraSessionInfo`
`previewTextureId` ve `previewQuarterTurns` taşır. Yeni `MotionCameraPreview`
widget'ı texture'ı ve üstüne çizilen landmark katmanını birlikte aynalar —
ayna ve iskelet tek kamerayla, tek-kamera kuralı korunarak.

- iOS: `FlutterTexture` en son `CVPixelBuffer`'ı tutar; bağlantı zaten portre
  ve aynasız olduğu için ek döndürme yok. Kapanışta texture kaydı silinir.
- Android: CameraX `Preview` kullanım durumu analizle aynı kameraya bağlanır,
  `TextureRegistry.SurfaceProducer`'a çizer; döndürme sensör açısından
  (`previewQuarterTurns`). Kapanışta unbind + producer release.
- Uygulama kodu yine piksel görmez: görüntü yalnız ekrana gider.

Kanıt sınıfı: Dart sözleşme testleri (5). Native kod Lissom'un iOS/Android
release derlemelerinde derlenir; iOS cihaz smoke'u Lissom raporunda. Android
cihazda henüz denenmedi (döndürme/ayna yönü cihazda doğrulanmalı).

## 0.3.0 — 2026-10-27 — Flutter Built-in Kotlin

Android eklentisi Kotlin Gradle Plugin'i (`kotlin-android`) artık uygulamıyor;
`kotlinOptions` yerine `kotlin.compilerOptions` (JVM 17) kullanılır (Flutter
"migrate to built-in Kotlin — plugin authors" kılavuzu; `in_app_purchase_android`
0.5.3 ile aynı desen). Asgari sürüm Flutter 3.44 (Dart 3.12 ile gelir); paketin
Dart dil sürümü bilerek `^3.11.0`'da kalır (3.12 dil özellikleri lint/semantik
kaydırmasın). Dart API'si ve native davranış değişmedi.

## 0.2.0 — 2026-10-02 — yerel kaynak, native kabul açık

`CameraCaptureLease` ve ek `startOwned/stopOwned/readback/setPassPlanOwned`
protokolü eklendi. İzin/model beklemesinden önce oluşturulan lease hemen retire
edilebilir; denied/stale owner successor'ı durdurmaz. Kapanış tek native stream
subscription'ını da drain eder, native ACK ardından yeni nonce ile exact owner
readback ister. Eski global `start/stop/frames/setPassPlan` API'leri korunur;
route sahipliği için yeni lease'e tüketici geçişi gerekir. Yeni failure enum
değerleri `ownedProtocolUnavailable` ve `closeUncertain` exhaustive switch'lerde
ele alınmalıdır; eski plugin'e sessiz fallback yoktur.

İki platformun stop/cancel/lifecycle yolu tek fiziksel/model close completion
paylaşır; hata sticky uncertain olur. Android CameraState.CLOSED/unbind ve bütün
landmarker.close çağrıları beklenir. iOS stopRunning readback ve inference drain
ardından pinin public close API'si olmadığı için son model referansları bırakılır.
Dual pass ayrı VIDEO graph'larıyla aynı gerçek capture timestamp'ini kullanır.

Swift ve Kotlin gerçek helper kaynakları host harness'te ayrı ayrı 7 senaryo/40
assertion geçti. Bu değişmiş plugin dosyaları henüz pinli framework/plugin build,
MediaPipe çalışması veya fiziksel cihaz kabulü görmedi; geçmiş 0.1.2 compile
kanıtı bu kaynağa aktarılmaz. Production medya gate kapalı kalır.

## 0.1.2 — 2026-09-03

Kamera lifecycle sahipliği fail-closed hale getirildi. Android sentetik
always-RESUMED owner yerine gerçek Activity `LifecycleOwner` kullanıyor;
Android/iOS ortak idempotent teardown ve generation guard ile pending start,
bind, capture, inference ve emit yarışlarını geçersiz kılıyor. iOS
`willResignActive` anında kapanır ve aktif olmayan uygulamada yeni başlangıcı
reddeder. `stop()` artık zaten durmuş oturumda da başarıyla döner; iOS aktif
oturumda sonucu fiziksel `stopRunning()` tamamlanmadan bildirmez. Native bridge iki platformun pinli
toolchain'inde yeniden derlendi; fiziksel cihaz canlılık kapısı hâlâ açıktır.

## 0.1.1 — 2026-07-30

iOS Swift katmanı 0.10.21'e karşı İLK KEZ DERLENDİ (J-071) ve iki gerçek
kırık düzeldi: `ImageProcessingOptions` bu sürümde HİÇ YOK; rotasyon
`MPImage(pixelBuffer:orientation:)` ile (.down = 180°). Semantik korunmuş
(geri-eşleme aynen). Android tarafı ilk denemede derlendi (jni .so üç
ABI'de ölçüldü). "Derleniyor ≠ çalışıyor": cihaz koşumu hâlâ §7 canlılık
listesinde.

## 0.1.0 — 2026-07-30

İlk iskelet. Dart katmanı (zarf codec'i, EnvelopeDriver dikişi, PassPlan,
ThroughputMonitor, isimli hata çevirisi) testli; iOS/Android native katman
pinli API'lere karşı yazıldı, PROVISIONAL — canlılık listesi sözleşme §7.
