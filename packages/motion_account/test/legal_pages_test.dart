import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

/// The language part of the site's address for each catalog language. Typed by
/// hand on purpose: read on yulalab.com on 2026-12-24, every page answers in
/// its own language.
const _sitePaths = {
  'tr': '',
  'en': '/en',
  'es-419': '/es-419',
  'pt-BR': '/pt-BR',
  'de': '/de',
  'fr': '/fr',
  'ja': '/ja',
  'ar': '/ar',
  'it': '/it',
  'ko': '/ko',
  'id': '/id',
  'pl': '/pl',
  'hi': '/hi',
  'zh-Hans': '/zh-Hans',
};

/// Host languages that are not a catalog tag themselves.
final _otherHostLocales = {
  const Locale('nl'): '/en',
  const Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hant'): '/en',
  const Locale('zh', 'TW'): '/en',
  const Locale('zh', 'CN'): '/zh-Hans',
  const Locale('es', 'ES'): '/es-419',
  const Locale('pt', 'PT'): '/pt-BR',
  const Locale('tr', 'TR'): '',
};

void main() {
  const channel = MethodChannel('plugins.flutter.io/url_launcher');
  late List<String> opened;

  setUp(() {
    opened = [];
    TestWidgetsFlutterBinding.ensureInitialized().defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          if (call.method != 'launch') return null;
          opened.add((call.arguments as Map)['url'] as String);
          return true;
        });
  });

  tearDown(() {
    TestWidgetsFlutterBinding.ensureInitialized().defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('every catalog language has its address here', () {
    expect(
      MotionAccountLocalizations.supportedLocales.map((l) => l.toLanguageTag()),
      unorderedEquals(_sitePaths.keys),
    );
  });

  final cases = {
    for (final locale in MotionAccountLocalizations.supportedLocales)
      locale: _sitePaths[locale.toLanguageTag()]!,
    ..._otherHostLocales,
  };
  for (final MapEntry(key: locale, value: path) in cases.entries) {
    testWidgets('${locale.toLanguageTag()} opens its own legal pages', (
      tester,
    ) async {
      final account = MotionAccountClient(
        supabase: SupabaseClient(
          'https://motion.example.invalid',
          'public-test-key',
          authOptions: const AuthClientOptions(autoRefreshToken: false),
        ),
        app: MotionApp.ostinato,
        emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
      );
      final strings = MotionAccountLocalizations(locale);

      Future<void> tapLink(Widget page, MotionAccountString label) async {
        await tester.pumpWidget(
          MaterialApp(
            locale: locale,
            supportedLocales: [locale],
            localizationsDelegates: GlobalMaterialLocalizations.delegates,
            home: page,
          ),
        );
        await tester.pumpAndSettle();
        final link = find.widgetWithText(TextButton, strings.text(label));
        await tester.scrollUntilVisible(
          link,
          200,
          scrollable: find.byType(Scrollable).first,
        );
        await tester.tap(link);
        await tester.pumpAndSettle();
      }

      await tapLink(
        MotionAccountPage(account: account),
        MotionAccountString.privacyPolicy,
      );
      await tapLink(
        MotionMembershipPage(account: account),
        MotionAccountString.termsOfUse,
      );
      await tapLink(
        MotionMembershipPage(account: account),
        MotionAccountString.privacyPolicyTitle,
      );

      expect(opened, [
        'https://yulalab.com$path/privacy/motion',
        'https://yulalab.com$path/terms',
        'https://yulalab.com$path/privacy/motion',
      ]);
      await tester.pumpWidget(const SizedBox());
      account.supabase.dispose();
    });
  }
}
