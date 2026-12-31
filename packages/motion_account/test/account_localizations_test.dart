import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:motion_entitlements/motion_entitlements.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

void main() {
  test('every key has fourteen nonempty templates with placeholder parity', () {
    final placeholder = RegExp(r'\{([A-Za-z][A-Za-z0-9]*)\}');
    Map<String, int> names(String text) {
      final counts = <String, int>{};
      for (final match in placeholder.allMatches(text)) {
        final name = match.group(1)!;
        counts[name] = (counts[name] ?? 0) + 1;
      }
      return counts;
    }

    expect(MotionAccountLocalizations.supportedLocales, hasLength(14));
    for (final key in MotionAccountString.values) {
      final english = MotionAccountLocalizations.templateFor(
        const Locale('en'),
        key,
      );
      for (final locale in MotionAccountLocalizations.supportedLocales) {
        final template = MotionAccountLocalizations.templateFor(locale, key);
        expect(template.trim(), isNotEmpty, reason: '$locale/$key');
        expect(names(template), names(english), reason: '$locale/$key');
        if (!_typedKeys.contains(key)) {
          expect(MotionAccountLocalizations(locale).text(key), template);
        }
      }
    }
  });

  // Founder decision 29 Oct 2026: the Motion+ benefit names what is unlocked
  // today and says camera coaching is not included (camera stays closed).
  test('Motion+ benefit wording is the approved TR/EN text', () {
    expect(
      MotionAccountLocalizations.templateFor(
        const Locale('en'),
        MotionAccountString.motionPlusBenefit,
      ),
      'Unlocks the paid lessons and practice available today in all five '
      'Yula Lab apps. Camera coaching and lessons not yet released are not '
      'included.',
    );
    expect(
      MotionAccountLocalizations.templateFor(
        const Locale('tr'),
        MotionAccountString.motionPlusBenefit,
      ),
      'Beş Yula Lab uygulamasında bugün yayında olan ücretli dersleri ve '
      'alıştırmaları açar. Kamerayla koçluk ve henüz yayımlanmamış dersler '
      'dahil değildir.',
    );
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      final text = MotionAccountLocalizations.templateFor(
        locale,
        MotionAccountString.motionPlusBenefit,
      ).toLowerCase();
      for (final stale in const ['live', 'canlı', 'en vivo', 'ao vivo']) {
        expect(text.contains(stale), isFalse, reason: '$locale: $stale');
      }
    }
  });

  test('deletion text names the account, every app and the store', () {
    String text(Locale locale) => MotionAccountLocalizations.templateFor(
      locale,
      MotionAccountString.deleteExplanation,
    );
    expect(
      text(const Locale('en')),
      'This deletes your Yula Lab account and your access in every Yula Lab '
      'app that uses it, then erases local history in this app. Cancel any '
      'store subscription separately in your Apple or Google account.',
    );
    expect(
      text(const Locale('tr')),
      'Bu işlem Yula Lab hesabını ve bu hesabı kullanan tüm Yula Lab '
      'uygulamalarındaki erişimini siler, ardından bu uygulamadaki yerel '
      'geçmişi temizler. Mağaza aboneliğini Apple veya Google hesabından '
      'ayrıca iptal etmelisin.',
    );
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      final names = 'Yula Lab'.allMatches(text(locale));
      expect(names, hasLength(2), reason: '$locale');
      expect(text(locale), contains('Apple'), reason: '$locale');
      expect(text(locale), contains('Google'), reason: '$locale');
    }
  });

  // "Pratik çalışmaya devam eder" can be read as practice going on by itself.
  test('Turkish says that the person can keep practising', () {
    String text(MotionAccountString key) =>
        MotionAccountLocalizations.templateFor(const Locale('tr'), key);
    expect(
      text(MotionAccountString.parentalConsentNeeded),
      'Hesap özellikleri açılmadan önce bir ebeveynin ya da vasinin bu hesabı '
      'onaylaması gerekiyor. Bu cihazda çalışmaya devam edebilirsin.',
    );
    for (final key in MotionAccountString.values) {
      expect(
        text(key),
        isNot(contains('pratik çalışmaya devam')),
        reason: '$key',
      );
    }
  });

  // O2-057: with a parent path "13 and older" is untrue; without it, it stays.
  test('the parent path has block texts of its own in every language', () {
    const pairs = [
      (
        MotionAccountString.ageBlocked,
        MotionAccountString.ageBlockedParentPath,
      ),
      (
        MotionAccountString.ageBlockedAccount,
        MotionAccountString.ageBlockedAccountParentPath,
      ),
    ];
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      String text(MotionAccountString key) =>
          MotionAccountLocalizations.templateFor(locale, key);
      for (final (today, parent) in pairs) {
        expect(text(parent), isNot(text(today)), reason: '$locale/$parent');
        expect(text(parent), contains('13'), reason: '$locale/$parent');
      }
      // What happens to a signed-in account is the same sentence in both.
      final (today, parent) = (text(pairs[1].$1), text(pairs[1].$2));
      var same = 0;
      while (same < today.length &&
          same < parent.length &&
          today[today.length - 1 - same] == parent[parent.length - 1 - same]) {
        same++;
      }
      expect(same, greaterThan(today.length ~/ 2), reason: '$locale');
    }
  });

  // Text of another language in a row would pass every other check here.
  test('the parent path names a parent in the language of the row', () {
    const parent = {
      'tr': 'ebeveyn ya da vasi',
      'en': 'parent or guardian',
      'es_419': 'madre, padre o tutor',
      'pt_BR': 'aprovação de um responsável',
      'de': 'Elternteils',
      'fr': 'd’un parent ou d’un tuteur',
      'ja': '保護者',
      'ar': 'وليّ الأمر',
      'it': 'genitore o tutore',
      'ko': '보호자',
      'id': 'orang tua atau wali',
      'pl': 'rodzica lub opiekuna',
      'hi': 'अभिभावक',
      'zh_Hans': '家长或监护人',
    };
    expect(
      parent,
      hasLength(MotionAccountLocalizations.supportedLocales.length),
    );
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      for (final key in [
        MotionAccountString.ageBlockedParentPath,
        MotionAccountString.ageBlockedAccountParentPath,
      ]) {
        expect(
          MotionAccountLocalizations.templateFor(locale, key),
          contains(parent['$locale']),
          reason: '$locale/$key',
        );
      }
    }
  });

  testWidgets('block texts of the parent path fit large text, small screen', (
    tester,
  ) async {
    tester.view
      ..devicePixelRatio = 1
      ..physicalSize = const Size(320, 568);
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      final strings = MotionAccountLocalizations(locale);
      await tester.pumpWidget(
        _app(
          locale,
          MotionAccountPage(
            key: UniqueKey(),
            account: _CatalogAccount(signedIn: false),
            ageBlocked: true,
            underThirteenConsentEnabled: true,
            onUnderThirteen: () {},
          ),
        ),
      );
      final register = find.text(strings.text(MotionAccountString.newAccount));
      await tester.ensureVisible(register);
      await tester.pumpAndSettle();
      await tester.tap(register);
      await tester.pumpAndSettle();
      final blocked = find.text(
        strings.text(MotionAccountString.ageBlockedParentPath),
      );
      await tester.ensureVisible(blocked);
      await tester.pumpAndSettle();
      expect(blocked, findsOneWidget, reason: '$locale');
      expect(tester.takeException(), isNull, reason: '$locale');

      await tester.pumpWidget(
        _app(
          locale,
          MotionAccountPage(
            key: UniqueKey(),
            account: _UndeclaredAccount(),
            ageBlocked: true,
            underThirteenConsentEnabled: true,
            onUnderThirteen: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();
      final account = find.text(
        strings.text(MotionAccountString.ageBlockedAccountParentPath),
      );
      await tester.ensureVisible(account);
      await tester.pumpAndSettle();
      expect(account, findsOneWidget, reason: '$locale signed in');
      expect(tester.takeException(), isNull, reason: '$locale signed in');
    }
  });

  testWidgets('deletion text stays reachable at large text, small screen', (
    tester,
  ) async {
    tester.view
      ..devicePixelRatio = 1
      ..physicalSize = const Size(320, 568);
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      final strings = MotionAccountLocalizations(locale);
      await tester.pumpWidget(
        _app(
          locale,
          MotionAccountPage(
            key: UniqueKey(),
            account: _CatalogAccount(signedIn: true),
            clearLocalData: (_) async {},
          ),
        ),
      );
      await tester.pump();
      final delete = find.text(
        strings.text(MotionAccountString.deleteMotionAccount),
      );
      await tester.ensureVisible(delete);
      await tester.pumpAndSettle();
      await tester.tap(delete);
      await tester.pumpAndSettle();
      // No overflow error, and the last paragraph can be scrolled into view.
      expect(tester.takeException(), isNull, reason: '$locale');
      final last = find.text(
        strings.text(MotionAccountString.deleteOtherDevices),
      );
      await tester.ensureVisible(last);
      await tester.pumpAndSettle();
      await tester.tap(find.text(strings.text(MotionAccountString.cancel)));
      await tester.pumpAndSettle();
      expect(last, findsNothing, reason: '$locale');
    }
  });

  test('resolver keeps supported variants and English fallback', () {
    expect(
      MotionAccountLocalizations.localeFor(const Locale('es', 'MX')),
      const Locale('es', '419'),
    );
    expect(
      MotionAccountLocalizations.localeFor(const Locale('pt', 'PT')),
      const Locale('pt', 'BR'),
    );
    expect(MotionAccountLocalizations.localeFor(null), const Locale('en'));
    const hans = Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hans');
    expect(
      MotionAccountLocalizations.localeFor(const Locale('zh', 'CN')),
      hans,
    );
    expect(MotionAccountLocalizations.localeFor(hans), hans);
    for (final locale in const [
      Locale('zh', 'TW'),
      Locale('zh', 'HK'),
      Locale('zh', 'MO'),
      Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hant'),
      Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Latn'),
    ]) {
      expect(MotionAccountLocalizations.localeFor(locale), const Locale('en'));
      expect(MotionAccountLocalizations.delegate.isSupported(locale), isFalse);
      expect(
        MotionAccountLocalizations.localeListResolutionCallback([
          locale,
          const Locale('fr'),
        ], MotionAccountLocalizations.supportedLocales),
        const Locale('fr'),
      );
    }
    expect(
      MotionAccountLocalizations.localeListResolutionCallback(
        const [Locale('de'), Locale('fr')],
        const [Locale('tr'), Locale('fr')],
      ),
      const Locale('fr'),
    );
    expect(
      MotionAccountLocalizations.localeResolutionCallback(hans, const [
        Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hant'),
        Locale('en'),
      ]),
      const Locale('en'),
    );

    expect(
      MotionAccountLocalizations.localeFor(const Locale('xx')),
      const Locale('en'),
    );
    expect(
      MotionAccountLocalizations.localeResolutionCallback(
        const Locale('ar'),
        const [Locale('tr'), Locale('en')],
      ),
      const Locale('en'),
    );
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      expect(
        MotionAccountLocalizations.localeResolutionCallback(
          locale,
          MotionAccountLocalizations.supportedLocales,
        ),
        locale,
      );
      expect(
        MotionAccountLocalizations(locale).textDirection,
        locale.languageCode == 'ar' ? TextDirection.rtl : TextDirection.ltr,
      );
    }
  });

  test('trial copy carries the store price and the trial length', () {
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      final strings = MotionAccountLocalizations(locale);
      for (final yearly in [false, true]) {
        final text = strings.trialThenPrice(
          yearly: yearly,
          days: 14,
          price: 'PRICE{days}',
        );
        expect(text, contains('14'), reason: '$locale');
        expect('PRICE{days}'.allMatches(text), hasLength(1), reason: '$locale');
        expect(text, isNot(contains('{price}')), reason: '$locale');
      }
      expect(
        () => strings.text(MotionAccountString.trialThenMonthly),
        throwsArgumentError,
      );
      expect(
        strings.text(MotionAccountString.trialRenewTerms),
        contains('24'),
        reason: '$locale',
      );
    }
  });

  test('typed placeholder values are inserted once', () {
    for (final locale in MotionAccountLocalizations.supportedLocales) {
      final strings = MotionAccountLocalizations(locale);
      expect(
        strings.membershipForApp('Demo{appName}'),
        contains('Demo{appName}'),
      );
      expect(
        () => strings.text(MotionAccountString.appMembership),
        throwsArgumentError,
      );
    }
    expect(
      MotionAccountLocalizations(
        const Locale('xx'),
      ).text(MotionAccountString.accountTitle),
      'Yula Lab account',
    );
  });

  for (final locale in MotionAccountLocalizations.supportedLocales) {
    testWidgets('shared account surfaces use $locale and its direction', (
      tester,
    ) async {
      final strings = MotionAccountLocalizations(locale);
      final guest = _CatalogAccount(signedIn: false);
      final member = _CatalogAccount(signedIn: true);
      final store = _CatalogStore();
      final runtime = MotionAccountRuntime.forTesting(
        client: const _CatalogSupabase(),
        app: MotionApp.ostinato,
        onDeletedAccount: (_) async {},
      );
      runtime.dispose();
      addTearDown(() async {
        await tester.pumpWidget(const SizedBox.shrink());
        await store.dispose();
      });

      await tester.pumpWidget(_app(locale, MotionAccountPage(account: guest)));
      expect(
        find.text(strings.text(MotionAccountString.accountTitle)),
        findsOneWidget,
      );
      expect(find.text(strings.text(MotionAccountString.signIn)), findsWidgets);
      await tester.tap(find.text(strings.text(MotionAccountString.newAccount)));
      await tester.pump();
      expect(
        find.text(strings.text(MotionAccountString.createAccount)),
        findsWidgets,
      );

      await tester.pumpWidget(
        _app(
          locale,
          MotionAccountPage(account: guest, initialPasswordRecovery: true),
        ),
      );
      await tester.tap(
        find.text(strings.text(MotionAccountString.savePassword)),
      );
      await tester.pump();
      expect(
        find.text(strings.text(MotionAccountString.invalidNewPassword)),
        findsOneWidget,
      );

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pumpWidget(
        _app(
          locale,
          MotionAccountPage(account: member, clearLocalData: (_) async {}),
        ),
      );
      await tester.pump();
      final delete = find.text(
        strings.text(MotionAccountString.deleteMotionAccount),
      );
      await tester.ensureVisible(delete);
      await tester.tap(delete);
      await tester.pumpAndSettle();
      expect(
        find.text(strings.text(MotionAccountString.deleteExplanation)),
        findsOneWidget,
      );
      expect(
        Directionality.of(tester.element(find.byType(AlertDialog))),
        strings.textDirection,
      );
      await tester.tap(find.text(strings.text(MotionAccountString.cancel)));
      await tester.pumpAndSettle();

      await tester.pumpWidget(
        _app(
          locale,
          MotionMembershipPage(
            account: member,
            purchaseAdapter: store,
            serverAdapter: _CatalogServer(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        find.text(strings.text(MotionAccountString.membershipTitle)),
        findsOneWidget,
      );
      expect(find.text(strings.membershipForApp('Ostinato')), findsOneWidget);
      // Store text is opaque: no currency parsing or translation.
      expect(find.text('STORE_PRICE_9.90'), findsOneWidget);
      final disclosure = find.text(
        strings.text(MotionAccountString.subscriptionDisclosure),
      );
      await tester.scrollUntilVisible(disclosure, 200);
      expect(disclosure, findsOneWidget);

      await tester.pumpWidget(
        _app(
          locale,
          Scaffold(
            body: Builder(
              builder: (context) => TextButton(
                onPressed: () => requireMotionPaidAccess(
                  context,
                  account: guest,
                  accountPageBuilder: (_) => const SizedBox.shrink(),
                  salesAvailable: false,
                ),
                child: const Text('CLOSED_ACCESS'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('CLOSED_ACCESS'));
      await tester.pump();
      expect(
        find.text(strings.text(MotionAccountString.futureSession)),
        findsOneWidget,
      );

      // A retired runtime gives a deterministic blocked gate without HTTP IO.
      // Its nested MaterialApp must inherit the selected parent locale.
      await tester.pumpWidget(
        _app(
          locale,
          MotionIdentityGate(
            runtime: runtime,
            child: const Text('PRIVATE_CONTENT'),
          ),
        ),
      );
      await tester.pump();
      final blocked = find.text(
        strings.text(MotionAccountString.accountVerificationFailed),
      );
      expect(blocked, findsOneWidget);
      expect(Directionality.of(tester.element(blocked)), strings.textDirection);
      expect(find.text('PRIVATE_CONTENT'), findsNothing);
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets('an open validation error follows the selected locale', (
    tester,
  ) async {
    final locale = ValueNotifier<Locale>(const Locale('en'));
    final account = _CatalogAccount(signedIn: false);
    addTearDown(locale.dispose);
    await tester.pumpWidget(
      ValueListenableBuilder<Locale>(
        valueListenable: locale,
        builder: (_, value, _) =>
            _app(value, MotionAccountPage(account: account)),
      ),
    );
    await tester.tap(find.widgetWithText(FilledButton, 'Sign in'));
    await tester.pump();
    expect(find.text('Enter your email and password.'), findsOneWidget);
    locale.value = const Locale('ar');
    await tester.pumpAndSettle();
    final arabic = MotionAccountLocalizations(const Locale('ar'));
    final error = find.text(
      arabic.text(MotionAccountString.invalidCredentials),
    );
    expect(error, findsOneWidget);
    expect(find.text('Enter your email and password.'), findsNothing);
    expect(Directionality.of(tester.element(error)), TextDirection.rtl);
  });

  testWidgets('an open profile success follows the selected locale', (
    tester,
  ) async {
    final locale = ValueNotifier<Locale>(const Locale('en'));
    final account = _CatalogAccount(signedIn: true);
    addTearDown(locale.dispose);
    await tester.pumpWidget(
      ValueListenableBuilder<Locale>(
        valueListenable: locale,
        builder: (_, value, _) =>
            _app(value, MotionAccountPage(account: account)),
      ),
    );
    await tester.pump();
    await tester.tap(find.text('Save profile'));
    await tester.pump();
    expect(find.text('Profile saved.'), findsOneWidget);
    locale.value = const Locale('ja');
    await tester.pumpAndSettle();
    expect(
      find.text(
        MotionAccountLocalizations(
          const Locale('ja'),
        ).text(MotionAccountString.profileSaved),
      ),
      findsOneWidget,
    );
    expect(find.text('Profile saved.'), findsNothing);
  });

  testWidgets('pending membership copy changes locale but not store price', (
    tester,
  ) async {
    final locale = ValueNotifier<Locale>(const Locale('en'));
    final account = _CatalogAccount(signedIn: true);
    final store = _CatalogStore();
    addTearDown(() async {
      await tester.pumpWidget(const SizedBox.shrink());
      await store.dispose();
      locale.dispose();
    });
    await tester.pumpWidget(
      ValueListenableBuilder<Locale>(
        valueListenable: locale,
        builder: (_, value, _) => _app(
          value,
          MotionMembershipPage(
            account: account,
            purchaseAdapter: store,
            serverAdapter: _CatalogServer(),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    store.pending();
    await tester.pump();
    expect(find.text('Waiting for the store…'), findsOneWidget);
    locale.value = const Locale('fr');
    await tester.pumpAndSettle();
    expect(
      find.text(
        MotionAccountLocalizations(
          const Locale('fr'),
        ).text(MotionAccountString.waitingStore),
      ),
      findsOneWidget,
    );
    expect(find.text('Waiting for the store…'), findsNothing);
    expect(find.text('STORE_PRICE_9.90'), findsOneWidget);
  });

  testWidgets('retained deletion dialog follows locale after page removal', (
    tester,
  ) async {
    final locale = ValueNotifier<Locale>(const Locale('en'));
    final visible = ValueNotifier<bool>(true);
    final account = _CatalogAccount(signedIn: true);
    var cleanupCalls = 0;
    addTearDown(() {
      locale.dispose();
      visible.dispose();
    });
    await tester.pumpWidget(
      ValueListenableBuilder<Locale>(
        valueListenable: locale,
        builder: (_, value, _) => _app(
          value,
          ValueListenableBuilder<bool>(
            valueListenable: visible,
            builder: (_, show, _) => show
                ? MotionAccountPage(
                    account: account,
                    clearLocalData: (_) async {
                      cleanupCalls++;
                    },
                  )
                : const Scaffold(body: Text('REPLACEMENT_PAGE')),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.ensureVisible(find.text('Delete Yula Lab account'));
    await tester.tap(find.text('Delete Yula Lab account'));
    await tester.pumpAndSettle();
    visible.value = false;
    await tester.pump();
    locale.value = const Locale('ar');
    await tester.pumpAndSettle();
    final arabic = MotionAccountLocalizations(const Locale('ar'));
    final explanation = find.text(
      arabic.text(MotionAccountString.deleteExplanation),
    );
    expect(explanation, findsOneWidget);
    expect(Directionality.of(tester.element(explanation)), TextDirection.rtl);
    await tester.enterText(
      find.descendant(
        of: find.byType(AlertDialog),
        matching: find.byType(TextField),
      ),
      'aaaaaaaa',
    );
    await tester.tap(
      find.text(arabic.text(MotionAccountString.confirmDeleteAccount)),
    );
    await tester.pumpAndSettle();
    expect(account.deleteCalls, 0);
    expect(cleanupCalls, 0);
    expect(find.text('REPLACEMENT_PAGE'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
  testWidgets('identity blocker inherits a changed parent appearance', (
    tester,
  ) async {
    final runtime = MotionAccountRuntime.forTesting(
      client: const _CatalogSupabase(),
      app: MotionApp.ostinato,
      onDeletedAccount: (_) async {},
    )..dispose();
    final brightness = ValueNotifier<Brightness>(Brightness.dark);
    addTearDown(brightness.dispose);
    await tester.pumpWidget(
      ValueListenableBuilder<Brightness>(
        valueListenable: brightness,
        builder: (_, value, _) => Theme(
          data: ThemeData(brightness: value),
          child: MotionIdentityGate(
            runtime: runtime,
            child: const SizedBox.shrink(),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final scaffold = find.byType(Scaffold);
    expect(scaffold, findsOneWidget);
    expect(Theme.of(tester.element(scaffold)).brightness, Brightness.dark);
    brightness.value = Brightness.light;
    await tester.pumpAndSettle();
    expect(Theme.of(tester.element(scaffold)).brightness, Brightness.light);
    expect(runtime.isDisposed, isTrue);
  });

  testWidgets(
    'identity blocker accepts explicit light dark and system themes',
    (tester) async {
      final runtime = MotionAccountRuntime.forTesting(
        client: const _CatalogSupabase(),
        app: MotionApp.ostinato,
        onDeletedAccount: (_) async {},
      )..dispose();
      final mode = ValueNotifier<ThemeMode>(ThemeMode.dark);
      addTearDown(mode.dispose);
      await tester.pumpWidget(
        ValueListenableBuilder<ThemeMode>(
          valueListenable: mode,
          builder: (_, value, _) => MotionIdentityGate(
            runtime: runtime,
            theme: ThemeData.light(),
            darkTheme: ThemeData.dark(),
            themeMode: value,
            child: const SizedBox.shrink(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        Theme.of(tester.element(find.byType(Scaffold))).brightness,
        Brightness.dark,
      );
      mode.value = ThemeMode.light;
      await tester.pumpAndSettle();
      expect(
        Theme.of(tester.element(find.byType(Scaffold))).brightness,
        Brightness.light,
      );
      tester.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
      addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
      mode.value = ThemeMode.system;
      await tester.pumpAndSettle();
      expect(
        Theme.of(tester.element(find.byType(Scaffold))).brightness,
        Brightness.dark,
      );
      expect(runtime.isDisposed, isTrue);
    },
  );

  testWidgets(
    'identity blocker resolves ordered preferences and explicit host locale',
    (tester) async {
      final runtime = MotionAccountRuntime.forTesting(
        client: const _CatalogSupabase(),
        app: MotionApp.ostinato,
        onDeletedAccount: (_) async {},
      )..dispose();
      await tester.pumpWidget(
        MotionIdentityGate(
          runtime: runtime,
          preferredLocales: const [Locale('xx'), Locale('fr')],
          child: const SizedBox.shrink(),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        find.text(
          MotionAccountLocalizations(
            const Locale('fr'),
          ).text(MotionAccountString.accountVerificationFailed),
        ),
        findsOneWidget,
      );
      await tester.pumpWidget(
        Localizations(
          locale: const Locale('ar'),
          delegates: MotionAccountLocalizations.delegates,
          child: MotionIdentityGate(
            runtime: runtime,
            preferredLocales: const [Locale('fr')],
            locale: const Locale('ja'),
            child: const SizedBox.shrink(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final japanese = find.text(
        MotionAccountLocalizations(
          const Locale('ja'),
        ).text(MotionAccountString.accountVerificationFailed),
      );
      expect(japanese, findsOneWidget);
      expect(Directionality.of(tester.element(japanese)), TextDirection.ltr);
      await tester.pumpWidget(
        Localizations(
          locale: const Locale('ar'),
          delegates: MotionAccountLocalizations.delegates,
          child: MotionIdentityGate(
            runtime: runtime,
            preferredLocales: const [Locale('fr')],
            child: const SizedBox.shrink(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final arabic = find.text(
        MotionAccountLocalizations(
          const Locale('ar'),
        ).text(MotionAccountString.accountVerificationFailed),
      );
      expect(arabic, findsOneWidget);
      expect(Directionality.of(tester.element(arabic)), TextDirection.rtl);
      expect(runtime.isDisposed, isTrue);
    },
  );
}

Widget _app(Locale locale, Widget home) => MaterialApp(
  locale: locale,
  supportedLocales: MotionAccountLocalizations.supportedLocales,
  localizationsDelegates: MotionAccountLocalizations.delegates,
  localeResolutionCallback: MotionAccountLocalizations.localeResolutionCallback,
  home: home,
);

class _CatalogAccount implements MotionAccountClient {
  _CatalogAccount({required this.signedIn});
  final bool signedIn;
  int deleteCalls = 0;

  @override
  SupabaseClient get supabase => const _CatalogSupabase();
  @override
  MotionApp get app => MotionApp.ostinato;
  @override
  String get emailRedirectTo => 'com.yulalab.ostinato://auth/callback';
  @override
  User? get currentUser => signedIn
      ? const User(
          id: 'catalog-user',
          appMetadata: {},
          userMetadata: null,
          aud: 'authenticated',
          createdAt: '2026-10-20T00:00:00Z',
        )
      : null;
  @override
  Stream<AuthState> get authChanges => const Stream.empty();
  @override
  Future<Map<String, dynamic>?> loadProfile() async => {'display_name': 'Name'};
  @override
  Future<void> saveDisplayName(String name) async {}
  @override
  Future<MotionMembershipStatus> membershipStatus() async =>
      const MotionMembershipStatus(active: false, anyActive: false);
  @override
  Future<void> confirmPassword(String password) async {}

  @override
  Future<void> deleteCommonAccount({
    Future<void> Function(String userId)? afterRemoteDelete,
  }) async {
    deleteCalls++;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _UndeclaredAccount extends _CatalogAccount {
  _UndeclaredAccount() : super(signedIn: true);

  @override
  Future<MotionAgeStatus> ageStatus() async => const MotionAgeStatus(
    declaration: null,
    consent: MotionParentalConsent.none,
  );
}

class _CatalogSupabase implements SupabaseClient {
  const _CatalogSupabase();
  @override
  GoTrueClient get auth => const _CatalogAuth();
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _CatalogAuth implements GoTrueClient {
  const _CatalogAuth();
  @override
  Session? get currentSession => null;
  @override
  User? get currentUser => null;
  @override
  Stream<AuthState> get onAuthStateChange => const Stream.empty();
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _CatalogStore implements PurchaseAdapter {
  final _updates = StreamController<StorePurchaseUpdate>.broadcast(sync: true);
  @override
  Stream<StorePurchaseUpdate> get updates => _updates.stream;
  @override
  Future<List<StoreProductRef>> fetchProducts(List<String> ids) async => const [
    StoreProductRef(
      productId: 'com.yulalab.ostinato.individual.monthly',
      platform: StorePlatform.ios,
      planId: 'monthly',
      localizedPrice: 'STORE_PRICE_9.90',
    ),
  ];
  @override
  Future<void> startPurchase(StoreProductRef offer) async {}
  @override
  Future<void> restore() async {}
  @override
  Future<void> complete(StorePurchaseUpdate update) async {}

  void pending() => _updates.add(
    const StorePurchaseUpdate(
      kind: StorePurchaseKind.pending,
      localHandle: 'catalog-pending',
    ),
  );

  Future<void> dispose() => _updates.close();
}

class _CatalogServer implements ServerAdapter {
  @override
  Future<EntitlementStatus?> verify(StorePurchaseEvidence evidence) async =>
      null;
}

const _typedKeys = {
  MotionAccountString.appMembership,
  MotionAccountString.trialThenMonthly,
  MotionAccountString.trialThenYearly,
};
