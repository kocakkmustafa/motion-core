// 13+ age policy, neutral sign-up age screen and parental consent surfaces.
// Synthetic data only; the SQL parity check reads the migration source.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

final _today = DateTime(2026, 10, 21);

MotionAgeDeclaration _born(int year, int month, String? country) =>
    MotionAgeDeclaration(
      birthYear: year,
      birthMonth: month,
      countryCode: country,
      policyVersion: MotionAgePolicy.version,
    );

MotionAgeBand _band(int year, int month, String? country) =>
    MotionAgePolicy.bandFor(_born(year, month, country), today: _today);

/// The body of the newest definition of a function in the migrations.
String _newestSql(String signature) {
  final files =
      Directory('../../supabase/migrations')
          .listSync()
          .whereType<File>()
          .where((f) => f.path.endsWith('.sql'))
          .toList()
        ..sort((a, b) => a.path.compareTo(b.path));
  final definition = RegExp(
    'create (?:or replace )?function public\\.$signature'
    r'.*?\$\$(.*?)\$\$;',
    dotAll: true,
  );
  return [
    for (final file in files)
      ...definition.allMatches(file.readAsStringSync()).map((m) => m.group(1)!),
  ].last;
}

void main() {
  group('policy', () {
    test('under 13 is blocked everywhere, including the US', () {
      for (final country in ['US', 'GB', 'DE', 'TR', null]) {
        expect(_band(2014, 1, country), MotionAgeBand.blocked);
      }
    });

    test('the birth month counts as birthday not yet reached', () {
      // Born October 2013: 13 only from November 2026 on this conservative rule.
      expect(MotionAgePolicy.ageOn(2013, 10, _today), 12);
      expect(_band(2013, 10, 'US'), MotionAgeBand.blocked);
      expect(_band(2013, 9, 'US'), MotionAgeBand.teen);
    });

    test('country consent ages split consent-required and teen', () {
      // 14 years old (born Sep 2012).
      expect(_band(2012, 9, 'US'), MotionAgeBand.teen);
      expect(_band(2012, 9, 'GB'), MotionAgeBand.teen);
      expect(_band(2012, 9, 'ES'), MotionAgeBand.teen);
      expect(_band(2012, 9, 'FR'), MotionAgeBand.parentalConsentRequired);
      expect(_band(2012, 9, 'DE'), MotionAgeBand.parentalConsentRequired);
      expect(_band(2012, 9, 'KR'), MotionAgeBand.teen);
      // 16: Germany opens, India/Turkey still need a guardian.
      expect(_band(2010, 9, 'DE'), MotionAgeBand.teen);
      expect(_band(2010, 9, 'IN'), MotionAgeBand.parentalConsentRequired);
      expect(_band(2010, 9, 'TR'), MotionAgeBand.parentalConsentRequired);
      // Unknown region: 18 (O3). Denmark 15, Norway 13, Turkey 18 (O1, O2).
      expect(_band(2011, 9, null), MotionAgeBand.parentalConsentRequired);
      expect(_band(2009, 9, 'ZZ'), MotionAgeBand.parentalConsentRequired);
      expect(_band(2008, 9, 'ZZ'), MotionAgeBand.adult);
      expect(_band(2012, 9, 'DK'), MotionAgeBand.parentalConsentRequired);
      expect(_band(2011, 9, 'DK'), MotionAgeBand.teen);
      expect(_band(2013, 9, 'NO'), MotionAgeBand.teen);
      expect(_band(2009, 9, 'TR'), MotionAgeBand.parentalConsentRequired);
      expect(_band(2008, 9, 'IN'), MotionAgeBand.adult);
    });

    test('an account keeps the table it was asked with', () {
      MotionAgeBand band(int year, String? country, String version) =>
          MotionAgePolicy.bandFor(
            MotionAgeDeclaration(
              birthYear: year,
              birthMonth: 9,
              countryCode: country,
              policyVersion: version,
            ),
            today: _today,
          );
      const first = MotionAgePolicy.firstVersion;
      expect(band(2013, 'DK', first), MotionAgeBand.teen);
      expect(band(2010, null, first), MotionAgeBand.teen);
      expect(band(2010, 'ZZ', first), MotionAgeBand.teen);
      expect(band(2011, 'ZZ', first), MotionAgeBand.parentalConsentRequired);
      for (final version in [MotionAgePolicy.version, 'unknown', '']) {
        expect(
          band(2013, 'DK', version),
          MotionAgeBand.parentalConsentRequired,
        );
        expect(
          band(2010, 'ZZ', version),
          MotionAgeBand.parentalConsentRequired,
        );
      }
      // Every other country: the two tables agree.
      for (final MapEntry(:key, :value) in MotionAgePolicy.rules.entries) {
        if (key == 'DK') continue;
        expect(MotionAgePolicy.consentAgeFor(key, first), value.consentAge);
      }
    });

    test('teen purchase policy differs only for a consent-pending teen', () {
      const consent = MotionTeenPurchasePolicy.parentalConsentRequired;
      const store = MotionTeenPurchasePolicy.storeFamilyControls;
      MotionAgeStatus status(
        int year,
        String country,
        MotionParentalConsent c,
      ) => MotionAgeStatus(declaration: _born(year, 9, country), consent: c);
      // (status, restricted under consent, restricted under store, store note)
      final cases = <(MotionAgeStatus, bool, bool, bool)>[
        (status(2012, 'DE', MotionParentalConsent.none), true, false, true),
        (status(2012, 'DE', MotionParentalConsent.pending), true, false, true),
        (status(2012, 'DE', MotionParentalConsent.denied), true, false, true),
        (status(2012, 'DE', MotionParentalConsent.expired), true, false, true),
        (
          status(2012, 'DE', MotionParentalConsent.approved),
          false,
          false,
          false,
        ),
        (status(2012, 'US', MotionParentalConsent.none), false, false, false),
        (status(1990, 'TR', MotionParentalConsent.none), false, false, false),
        // An under-13 band never buys, whatever the host chose.
        (status(2014, 'US', MotionParentalConsent.none), true, true, false),
      ];
      for (final (age, underConsent, underStore, note) in cases) {
        expect(age.purchaseRestrictedOn(_today, consent), underConsent);
        expect(age.purchaseRestrictedOn(_today, store), underStore);
        expect(age.storeDecidesPurchaseOn(_today, store), note);
        expect(age.storeDecidesPurchaseOn(_today, consent), isFalse);
      }
      const undeclared = MotionAgeStatus(
        declaration: null,
        consent: MotionParentalConsent.none,
      );
      expect(undeclared.purchaseRestrictedOn(_today, consent), isFalse);
      expect(undeclared.storeDecidesPurchaseOn(_today, store), isFalse);
    });

    test('teens get no marketing and opt-in analytics only', () {
      for (final band in MotionAgeBand.values) {
        expect(
          MotionAgePolicy.marketingAllowed(band),
          band == MotionAgeBand.adult,
        );
        expect(
          MotionAgePolicy.analyticsNeedsOptIn(band),
          band != MotionAgeBand.adult,
        );
      }
    });

    test('declaration JSON carries only YYYY-MM, country and version', () {
      final json = _born(2011, 3, 'DE').toJson();
      expect(json, {
        'birth_year_month': '2011-03',
        'country': 'DE',
        'policy_version': MotionAgePolicy.version,
      });
      final back = MotionAgeDeclaration.fromJson(json)!;
      expect(back.birthYearMonth, '2011-03');
      expect(back.countryCode, 'DE');
      for (final bad in [
        {'birth_year_month': '2011-13', 'policy_version': 'v'},
        {'birth_year_month': '2011-3', 'policy_version': 'v'},
        {'birth_year_month': '2011-03', 'country': 'de', 'policy_version': 'v'},
        {'birth_year_month': '2011-03'},
        'not a map',
      ]) {
        expect(MotionAgeDeclaration.fromJson(bad), isNull, reason: '$bad');
      }
    });

    // One table, two copies: the newest definition in the migrations and the
    // Dart table. A changed age on one side only, or a changed table under an
    // old version, turns this red.
    test('the SQL consent-age tables match the Dart tables exactly', () {
      Map<String, int> named(String body) => {
        for (final m in RegExp(
          r"when '([A-Z]{2})' then (\d+)",
        ).allMatches(body))
          m.group(1)!: int.parse(m.group(2)!),
      };
      int other(String body) =>
          int.parse(RegExp(r'else (\d+)\s').firstMatch(body)!.group(1)!);

      final first = _newestSql(r'motion_consent_age\(\s*p_country text\s*\)');
      expect(named(first).keys.toSet(), MotionAgePolicy.rules.keys.toSet());
      for (final MapEntry(:key, :value) in named(first).entries) {
        expect(
          MotionAgePolicy.consentAgeFor(key, MotionAgePolicy.firstVersion),
          value,
          reason: key,
        );
      }
      expect(
        MotionAgePolicy.consentAgeFor('ZZ', MotionAgePolicy.firstVersion),
        other(first),
      );

      final present = _newestSql(
        r'motion_consent_age\(\s*p_country text,\s*p_policy_version text\s*\)',
      );
      expect(named(present), {
        for (final entry in MotionAgePolicy.rules.entries)
          entry.key: entry.value.consentAge,
      });
      expect(other(present), MotionAgePolicy.defaultRule.consentAge);
      // The only version that keeps an older table, on both sides.
      expect(
        RegExp(
          r"p_policy_version = '([^']+)'",
        ).allMatches(present).map((m) => m.group(1)),
        [MotionAgePolicy.firstVersion],
      );
      final band = _newestSql(
        r'motion_age_band\([^)]*p_policy_version text\s*\)',
      );
      expect(band, contains('< ${MotionAgePolicy.minimumAge}\n'));
      expect(band, contains('< ${MotionAgePolicy.adultAge}\n'));
    });

    // A changed age without a new version would change accounts that were
    // asked before. Whoever changes the table changes both lines.
    test('the table of this version is pinned', () {
      final table = [
        for (final entry in MotionAgePolicy.rules.entries)
          '${entry.key}${entry.value.consentAge}',
        '*${MotionAgePolicy.defaultRule.consentAge}',
      ].join(' ');
      expect(MotionAgePolicy.version, '2026-12-22.1');
      expect(
        table,
        'AT14 BE13 BG14 HR16 CY14 CZ15 DK15 EE13 FI13 FR15 DE16 GR15 HU16 IE16 '
        'IT14 LV13 LT14 LU16 MT13 NL16 PL16 PT13 RO16 SK16 SI15 ES14 SE13 IS13 '
        'LI16 NO13 GB13 CH16 US13 CA14 BR16 MX18 AR16 KR14 CN14 JP16 IN18 ID18 '
        'SA18 AE18 TR18 AU16 *18',
      );
    });
  });

  group('client', () {
    test('sign-up sends the declaration as metadata, nothing more', () async {
      Map<String, dynamic>? sent;
      final client = SupabaseClient(
        'https://motion.example.invalid',
        'public-test-key',
        authOptions: const AuthClientOptions(
          autoRefreshToken: false,
          authFlowType: AuthFlowType.implicit,
        ),
        httpClient: MockClient((request) async {
          if (request.url.path.endsWith('/signup')) {
            sent = jsonDecode(request.body) as Map<String, dynamic>;
          }
          return http.Response(
            jsonEncode({
              'id': '00000000-0000-4000-8000-000000000009',
              'aud': 'authenticated',
              'created_at': '2026-10-21T00:00:00Z',
              'app_metadata': <String, dynamic>{},
            }),
            200,
            headers: {'content-type': 'application/json'},
            request: request,
          );
        }),
      );
      addTearDown(client.dispose);
      await MotionAccountClient(
        supabase: client,
        app: MotionApp.lissom,
        emailRedirectTo: 'com.yulalab.lissom://auth/callback',
      ).signUpWithAge(
        email: 'teen@example.invalid',
        password: 'long-enough',
        age: _born(2011, 3, 'DE'),
      );
      expect(sent!['data'], {
        'motion_age': {
          'birth_year_month': '2011-03',
          'country': 'DE',
          'policy_version': MotionAgePolicy.version,
        },
      });
    });

    test('a runtime-built client exposes its receipt probe to wrappers', () {
      final client = SupabaseClient(
        'https://motion.example.invalid',
        'public-test-key',
        authOptions: const AuthClientOptions(autoRefreshToken: false),
        httpClient: MockClient((_) async => http.Response('{}', 200)),
      );
      addTearDown(client.dispose);
      final runtime = MotionAccountRuntime.forTesting(
        client: client,
        app: MotionApp.gravita,
        onDeletedAccount: (_) async {},
      );
      addTearDown(runtime.dispose);
      expect(runtime.account.deletionReceipt, isNotNull);
      expect(
        MotionAccountClient(
          supabase: client,
          app: MotionApp.gravita,
          emailRedirectTo: 'com.yulalab.gravita://auth/callback',
        ).deletionReceipt,
        isNull,
      );
    });

    test('status restriction follows band and approval', () {
      final teen = _born(2012, 9, 'DE');
      expect(
        const MotionAgeStatus(
          declaration: null,
          consent: MotionParentalConsent.none,
        ).restrictedOn(_today),
        isFalse,
      );
      for (final consent in MotionParentalConsent.values) {
        expect(
          MotionAgeStatus(
            declaration: teen,
            consent: consent,
          ).restrictedOn(_today),
          consent != MotionParentalConsent.approved,
        );
      }
      expect(
        MotionAgeStatus(
          declaration: _born(2010, 9, 'DE'),
          consent: MotionParentalConsent.none,
        ).restrictedOn(_today),
        isFalse,
      );
    });
  });

  group('page', () {
    testWidgets('sign-up requires an age first and sends it', (tester) async {
      final account = _AgeAccount(userId: null);
      await _pump(tester, account);
      await _openRegister(tester);
      await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
      await tester.pump();
      expect(
        find.text('Choose your birth month and year first.'),
        findsOneWidget,
      );
      expect(account.signUps, isEmpty);

      await _chooseAge(tester, 2011, 3);
      await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
      await tester.pump();
      expect(account.signUps.single.birthYearMonth, '2011-03');
      expect(account.signUps.single.countryCode, 'DE');
      expect(tester.takeException(), isNull);
    });

    for (final (label, explicit, store, device, expected) in [
      ('store region wins over device', null, 'TUR', 'US', 'TR'),
      ('explicit override wins over store', 'gb', 'TUR', 'US', 'GB'),
      ('device region when the store is unknown', null, null, 'FR', 'FR'),
      ('unknown everywhere stays null', null, null, null, null),
    ]) {
      testWidgets('country source: $label', (tester) async {
        tester.platformDispatcher.localeTestValue = Locale('en', device);
        addTearDown(tester.platformDispatcher.clearLocaleTestValue);
        var storeReads = 0;
        final account = _AgeAccount(userId: null);
        await _pump(
          tester,
          account,
          countryCode: explicit,
          storefront: () async {
            storeReads++;
            return store;
          },
        );
        await _openRegister(tester);
        await _chooseAge(tester, 2011, 3);
        await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
        await tester.pump();
        await tester.pump();
        expect(account.signUps.single.countryCode, expected);
        expect(storeReads, explicit == null ? 1 : 0);
        expect(tester.takeException(), isNull);
      });
    }

    testWidgets('under 13 creates nothing and stays blocked', (tester) async {
      final account = _AgeAccount(userId: null);
      var blocked = 0;
      await _pump(tester, account, onAgeBlocked: () => blocked++);
      await _openRegister(tester);
      await _chooseAge(tester, 2015, 1);
      await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
      await tester.pump();
      expect(
        find.text(
          "Sorry, you can't create a Yula Lab account. Yula Lab accounts are for people 13 and older.",
        ),
        findsOneWidget,
      );
      expect(blocked, 1);
      expect(account.signUps, isEmpty);
      expect(
        tester
            .widget<FilledButton>(
              find.widgetWithText(FilledButton, 'Create account'),
            )
            .onPressed,
        isNull,
      );
      expect(tester.takeException(), isNull);
    });

    group('store age signal (Declared Age Range / Play Age Signals)', () {
      MotionStoreAgeSignal signal(
        int? lower,
        int? upper, {
        bool shared = true,
      }) => MotionStoreAgeSignal(
        source: 'apple',
        shared: shared,
        lower: lower,
        upper: upper,
      );

      test('a store range only tightens the declared age', () {
        final cases = <(int, MotionStoreAgeSignal?, MotionStoreAgeCheck)>[
          (30, null, MotionStoreAgeCheck.proceed),
          (30, signal(null, null, shared: false), MotionStoreAgeCheck.proceed),
          (30, signal(18, null), MotionStoreAgeCheck.proceed),
          (14, signal(18, null), MotionStoreAgeCheck.proceed),
          (14, signal(13, 15), MotionStoreAgeCheck.proceed),
          (16, signal(13, 15), MotionStoreAgeCheck.mismatch),
          (30, signal(16, 17), MotionStoreAgeCheck.mismatch),
          (30, signal(null, 12), MotionStoreAgeCheck.under13),
          (14, signal(0, 12), MotionStoreAgeCheck.under13),
        ];
        for (final (age, store, expected) in cases) {
          expect(
            MotionAgePolicy.storeCheck(age, store),
            expected,
            reason: '$age vs ${store?.lower}-${store?.upper}',
          );
        }
      });

      testWidgets('a store range under 13 blocks sign-up permanently', (
        tester,
      ) async {
        final account = _AgeAccount(userId: null);
        var blocked = 0;
        await _pump(
          tester,
          account,
          onAgeBlocked: () => blocked++,
          storeAge: () async => signal(null, 12),
        );
        await _openRegister(tester);
        await _chooseAge(tester, 1990, 3);
        await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
        await tester.pump();
        await tester.pump();
        expect(account.signUps, isEmpty);
        expect(blocked, 1);
        expect(find.text(_blockedText), findsOneWidget);
        expect(tester.takeException(), isNull);
      });

      testWidgets('an older declaration than the store range is refused', (
        tester,
      ) async {
        final account = _AgeAccount(userId: null);
        var reads = 0;
        await _pump(
          tester,
          account,
          storeAge: () async {
            reads++;
            return signal(13, 15);
          },
        );
        await _openRegister(tester);
        await _chooseAge(tester, 1990, 3);
        await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
        await tester.pump();
        await tester.pump();
        expect(account.signUps, isEmpty);
        expect(
          find.text(
            "This birth date doesn't match the age range shared by your store "
            'account. Check your birth month and year.',
          ),
          findsOneWidget,
        );

        // A second attempt reuses the page's one store read.
        await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
        await tester.pump();
        await tester.pump();
        expect(account.signUps, isEmpty);
        expect(reads, 1);
        expect(tester.takeException(), isNull);
      });

      testWidgets('a declaration inside the store range proceeds', (
        tester,
      ) async {
        final account = _AgeAccount(userId: null);
        await _pump(tester, account, storeAge: () async => signal(13, 15));
        await _openRegister(tester);
        await _chooseAge(tester, 2011, 3);
        await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
        await tester.pump();
        await tester.pump();
        expect(account.signUps.single.birthYearMonth, '2011-03');
        expect(tester.takeException(), isNull);
      });

      testWidgets('no store signal keeps the declaration flow', (tester) async {
        for (final store in <MotionStoreAgeSignal?>[
          null,
          signal(null, null, shared: false),
        ]) {
          final account = _AgeAccount(userId: null);
          await _pump(tester, account, storeAge: () async => store);
          await _openRegister(tester);
          await _chooseAge(tester, 1990, 3);
          await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
          await tester.pump();
          await tester.pump();
          expect(account.signUps.single.birthYearMonth, '1990-03');
          await tester.pumpWidget(const SizedBox.shrink());
        }
        expect(tester.takeException(), isNull);
      });
    });

    testWidgets('a host-persisted block keeps sign-up closed', (tester) async {
      final account = _AgeAccount(userId: null);
      await _pump(tester, account, ageBlocked: true);
      await _openRegister(tester);
      expect(
        tester
            .widget<FilledButton>(
              find.widgetWithText(FilledButton, 'Create account'),
            )
            .onPressed,
        isNull,
      );
      // The reason is shown on reopening too (Lissom LIS-01 report), once.
      expect(find.text(_blockedText), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('consent-pending teen sees the request form; profile save is '
        'closed', (tester) async {
      final account = _AgeAccount(
        userId: 'teen-a',
        status: MotionAgeStatus(
          declaration: _born(2012, 9, 'DE'),
          consent: MotionParentalConsent.none,
        ),
      );
      await _pump(tester, account);
      await tester.pump();
      expect(
        find.text(
          'A parent or guardian needs to approve this account before account features open. Practice on this device keeps working.',
        ),
        findsOneWidget,
      );
      await tester.enterText(_displayName, 'Teen');
      await tester.pump();
      expect(_saveProfile(tester).onPressed, isNull);

      await tester.enterText(
        find.widgetWithText(TextField, 'Parent or guardian email'),
        'parent@example.invalid',
      );
      await tester.tap(find.text('Send approval request'));
      await tester.pump();
      expect(account.consentRequests.single, ('parent@example.invalid', 'en'));
      account.status = MotionAgeStatus(
        declaration: _born(2012, 9, 'DE'),
        consent: MotionParentalConsent.pending,
      );
      account.consentReply.single.complete();
      await tester.pump();
      await tester.pump();
      expect(
        find.text(
          'Approval request sent. Ask your parent or guardian to check their email. The link works for 7 days.',
        ),
        findsWidgets,
      );
      expect(tester.takeException(), isNull);
    });

    testWidgets('a rate-limited request is explained, not retried', (
      tester,
    ) async {
      final account = _AgeAccount(
        userId: 'teen-a',
        status: MotionAgeStatus(
          declaration: _born(2012, 9, 'DE'),
          consent: MotionParentalConsent.pending,
        ),
      );
      await _pump(tester, account);
      await tester.pump();
      await tester.enterText(
        find.widgetWithText(TextField, 'Parent or guardian email'),
        'parent@example.invalid',
      );
      await tester.tap(find.text('Send approval request'));
      await tester.pump();
      account.consentReply.single.completeError(
        const MotionConsentRequestRefused(MotionConsentRequestError.tooSoon),
      );
      await tester.pump();
      await tester.pump();
      expect(
        find.text(
          'A request was sent recently. Wait a few minutes before sending another.',
        ),
        findsOneWidget,
      );
      expect(account.consentRequests, hasLength(1));
      expect(tester.takeException(), isNull);
    });

    testWidgets('an undeclared legacy account confirms its age once', (
      tester,
    ) async {
      final account = _AgeAccount(
        userId: 'legacy-a',
        status: const MotionAgeStatus(
          declaration: null,
          consent: MotionParentalConsent.none,
        ),
      );
      await _pump(tester, account);
      await tester.pump();
      expect(
        find.text(
          'Confirm your birth month and year to keep using your Yula Lab account.',
        ),
        findsOneWidget,
      );
      await _chooseAge(tester, 1990, 5);
      await tester.tap(find.text('Confirm age'));
      await tester.pump();
      expect(account.declarations.single.birthYearMonth, '1990-05');
      expect(tester.takeException(), isNull);
    });

    const undeclared = MotionAgeStatus(
      declaration: null,
      consent: MotionParentalConsent.none,
    );
    const limitedText =
        'Until you answer, some account features stay closed. You keep what '
        'you have bought, and practice on this device keeps working.';
    const decidedText =
        'Your parent or guardian did not approve this account, or took the '
        'approval back. The account stays limited; practice on this device '
        'keeps working.';

    testWidgets(
      'an undeclared account is limited only where the host says so',
      (tester) async {
        for (final limited in [false, true]) {
          final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
          await _pump(tester, account, limitUndeclaredAge: limited);
          await tester.pump();
          await tester.enterText(_displayName, 'Name');
          await tester.pump();
          expect(_saveProfile(tester).onPressed, limited ? isNull : isNotNull);
          expect(
            find.text(limitedText),
            limited ? findsOneWidget : findsNothing,
          );
          // The answer ends the limit.
          await _chooseAge(tester, 1990, 5);
          account.status = MotionAgeStatus(
            declaration: _born(1990, 5, 'DE'),
            consent: MotionParentalConsent.none,
          );
          await tester.tap(find.text('Confirm age'));
          await tester.pumpAndSettle();
          expect(_saveProfile(tester).onPressed, isNotNull);
          expect(find.text(limitedText), findsNothing);
          await tester.pumpWidget(const SizedBox.shrink());
        }
      },
    );

    testWidgets('question only: an adult answers and the page is done', (
      tester,
    ) async {
      final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
      var closed = 0;
      await _pump(
        tester,
        account,
        limitUndeclaredAge: true,
        ageQuestionOnly: true,
        onAgeQuestionClosed: () => closed++,
      );
      await tester.pump();
      expect(find.text(limitedText), findsOneWidget);
      expect(_displayName, findsNothing);
      expect(find.text('Sign out'), findsNothing);
      expect(closed, 0);
      await _chooseAge(tester, 1990, 5);
      account.status = MotionAgeStatus(
        declaration: _born(1990, 5, 'DE'),
        consent: MotionParentalConsent.none,
      );
      await tester.tap(find.text('Confirm age'));
      await tester.pumpAndSettle();
      expect(account.declarations, hasLength(1));
      expect(closed, 1);
      expect(tester.takeException(), isNull);
    });

    testWidgets('fields and buttons do not touch', (tester) async {
      void apart(List<Finder> column) {
        for (var i = 1; i < column.length; i++) {
          expect(
            tester.getTopLeft(column[i]).dy -
                tester.getBottomLeft(column[i - 1]).dy,
            greaterThanOrEqualTo(8),
            reason: '${column[i]}',
          );
        }
      }

      final year = find.byKey(const ValueKey('motion-birth-year'));
      final month = find.byKey(const ValueKey('motion-birth-month'));
      Finder field(String label) => find.widgetWithText(TextField, label);

      final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
      await _pump(tester, account, ageQuestionOnly: true);
      await tester.pump();
      apart([
        find.textContaining('birth month and year').first,
        find.textContaining('Enter your birth month'),
        year,
        month,
        find.widgetWithText(FilledButton, 'Confirm age'),
      ]);

      await _chooseAge(tester, 2012, 9);
      account.status = MotionAgeStatus(
        declaration: _born(2012, 9, 'DE'),
        consent: MotionParentalConsent.none,
      );
      await tester.tap(find.text('Confirm age'));
      await tester.pumpAndSettle();
      apart([
        find.textContaining('before account features open'),
        find.byType(TextField),
        find.widgetWithText(FilledButton, 'Send approval request'),
      ]);

      await tester.pumpWidget(const SizedBox());
      await _pump(tester, _AgeAccount(userId: null));
      await _openRegister(tester);
      apart([
        field('Email'),
        field('Password'),
        year,
        month,
        find.widgetWithText(FilledButton, 'Create account'),
      ]);
    });

    testWidgets('question only: "Not now" writes nothing', (tester) async {
      final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
      var closed = 0;
      await _pump(
        tester,
        account,
        ageQuestionOnly: true,
        onAgeQuestionClosed: () => closed++,
      );
      await tester.pump();
      await tester.tap(find.text('Not now'));
      await tester.tap(find.text('Not now'));
      await tester.pump();
      expect(closed, 1);
      expect(account.declarations, isEmpty);
    });

    testWidgets('question only: waiting for the parent, then approved', (
      tester,
    ) async {
      final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
      var closed = 0;
      await _pump(
        tester,
        account,
        ageQuestionOnly: true,
        onAgeQuestionClosed: () => closed++,
      );
      await tester.pump();
      await _chooseAge(tester, 2012, 9);
      account.status = MotionAgeStatus(
        declaration: _born(2012, 9, 'DE'),
        consent: MotionParentalConsent.pending,
      );
      await tester.tap(find.text('Confirm age'));
      await tester.pumpAndSettle();
      expect(closed, 0);
      expect(find.text('Send approval request'), findsOneWidget);
      account.status = MotionAgeStatus(
        declaration: _born(2012, 9, 'DE'),
        consent: MotionParentalConsent.approved,
      );
      await tester.tap(find.text('Refresh account'));
      await tester.pumpAndSettle();
      expect(closed, 1);
      expect(tester.takeException(), isNull);
    });

    testWidgets('a refresh without a connection keeps the waiting page', (
      tester,
    ) async {
      final account = _AgeAccount(
        userId: 'teen-a',
        status: MotionAgeStatus(
          declaration: _born(2012, 9, 'DE'),
          consent: MotionParentalConsent.none,
        ),
      );
      await _pump(tester, account);
      await tester.pump();
      await tester.enterText(_displayName, 'Teen');
      account.status = null; // The read fails from here on.
      await tester.ensureVisible(find.text('Refresh account'));
      await tester.tap(find.text('Refresh account'));
      // Closed in every frame: while the read runs and after it failed.
      for (var i = 0; i < 4; i++) {
        await tester.pump();
        expect(find.text('Send approval request'), findsOneWidget);
        expect(_saveProfile(tester).onPressed, isNull);
      }
      expect(tester.takeException(), isNull);
    });

    testWidgets('question only: a refresh that fails is said, the page stays', (
      tester,
    ) async {
      final account = _AgeAccount(
        userId: 'teen-a',
        status: MotionAgeStatus(
          declaration: _born(2012, 9, 'DE'),
          consent: MotionParentalConsent.pending,
        ),
      );
      await _pump(tester, account, ageQuestionOnly: true);
      await tester.pump();
      account.status = null; // The read fails from here on.
      await tester.tap(find.text('Refresh account'));
      await tester.pumpAndSettle();
      expect(find.text('Send approval request'), findsOneWidget);
      expect(find.text(_failedText), findsOneWidget);
    });

    testWidgets('an age the host refuses for an earlier answer is explained', (
      tester,
    ) async {
      final account = _AgeAccount(userId: 'legacy-a', status: undeclared)
        ..refusal = const MotionAgeAnswerRefused();
      await _pump(tester, account, ageQuestionOnly: true);
      await tester.pump();
      await _chooseAge(tester, 1990, 1);
      await tester.tap(find.text('Confirm age'));
      await tester.pumpAndSettle();
      expect(account.declarations, isEmpty);
      expect(
        find.textContaining('An age under 13 was already given'),
        findsOneWidget,
      );
      expect(find.text(_failedText), findsNothing);
    });

    testWidgets('a refusal or a withdrawal shows no form that can only fail', (
      tester,
    ) async {
      for (final consent in [
        MotionParentalConsent.denied,
        MotionParentalConsent.withdrawn,
      ]) {
        final account = _AgeAccount(
          userId: 'teen-a',
          status: MotionAgeStatus(
            declaration: _born(2012, 9, 'DE'),
            consent: consent,
          ),
        );
        await _pump(tester, account);
        await tester.pump();
        expect(find.text(decidedText), findsOneWidget);
        expect(find.text('Send approval request'), findsNothing);
        await tester.enterText(_displayName, 'Teen');
        await tester.pump();
        expect(_saveProfile(tester).onPressed, isNull);
        expect(find.text('Delete Yula Lab account'), findsOneWidget);
        await tester.pumpWidget(const SizedBox.shrink());
      }
    });

    testWidgets('a refusal that arrived meanwhile is named, not "failed"', (
      tester,
    ) async {
      final account = _AgeAccount(
        userId: 'teen-a',
        status: MotionAgeStatus(
          declaration: _born(2012, 9, 'DE'),
          consent: MotionParentalConsent.pending,
        ),
      );
      await _pump(tester, account);
      await tester.pump();
      await tester.enterText(
        find.widgetWithText(TextField, 'Parent or guardian email'),
        'parent@example.invalid',
      );
      await tester.tap(find.text('Send approval request'));
      await tester.pump();
      account.status = MotionAgeStatus(
        declaration: _born(2012, 9, 'DE'),
        consent: MotionParentalConsent.denied,
      );
      account.consentReply.single.completeError(
        const MotionConsentRequestRefused(
          MotionConsentRequestError.alreadyDecided,
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text(decidedText), findsOneWidget);
      expect(find.text('Send approval request'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('a signed-in account under 13 is never led to a second one', (
      tester,
    ) async {
      final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
      var blocked = 0;
      var handedOff = 0;
      await _pump(
        tester,
        account,
        limitUndeclaredAge: true,
        onAgeBlocked: () => blocked++,
        onUnderThirteen: () => handedOff++,
      );
      await tester.pump();
      await _chooseAge(tester, 2015, 1);
      await tester.tap(find.text('Confirm age'));
      await tester.pump();
      expect(handedOff, 0);
      expect(blocked, 1);
      expect(account.declarations, isEmpty);
      expect(
        find.textContaining('This account stays limited;'),
        findsOneWidget,
      );
      expect(find.text('Delete Yula Lab account'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    for (final (label, flag, handOff, names) in [
      ('no parent path (default)', false, false, 'today'),
      ('a hand-off without the switch', false, true, 'today'),
      ('the switch without a hand-off', true, false, 'today'),
      ('the parent path', true, true, 'parent'),
    ]) {
      final open = names == 'parent';

      testWidgets('kept block, guest: $label names $names', (tester) async {
        final account = _AgeAccount(userId: null);
        await _pump(
          tester,
          account,
          ageBlocked: true,
          underThirteenConsentEnabled: flag,
          onUnderThirteen: handOff ? () {} : null,
        );
        await _openRegister(tester);
        expect(find.text(_blockedText), open ? findsNothing : findsOneWidget);
        expect(
          find.text(_blockedParentText),
          open ? findsOneWidget : findsNothing,
        );
        expect(tester.takeException(), isNull);
      });

      testWidgets('kept block, signed in: $label names $names', (tester) async {
        final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
        await _pump(
          tester,
          account,
          ageBlocked: true,
          underThirteenConsentEnabled: flag,
          onUnderThirteen: handOff ? () {} : null,
        );
        await tester.pump();
        expect(
          find.text(_blockedAccountText),
          open ? findsNothing : findsOneWidget,
        );
        expect(
          find.text(_blockedAccountParentText),
          open ? findsOneWidget : findsNothing,
        );
        expect(tester.takeException(), isNull);
      });

      testWidgets('fresh answer, guest: $label', (tester) async {
        final account = _AgeAccount(userId: null);
        var handedOff = 0;
        await _pump(
          tester,
          account,
          underThirteenConsentEnabled: flag,
          onUnderThirteen: handOff ? () => handedOff++ : null,
        );
        await _openRegister(tester);
        await _chooseAge(tester, 2015, 1);
        await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
        await tester.pump();
        expect(handedOff, open ? 1 : 0);
        expect(find.text(_blockedText), open ? findsNothing : findsOneWidget);
        expect(find.text(_blockedParentText), findsNothing);
        expect(account.signUps, isEmpty);
        expect(tester.takeException(), isNull);
      });

      testWidgets('fresh answer, signed in: $label names $names', (
        tester,
      ) async {
        final account = _AgeAccount(userId: 'legacy-a', status: undeclared);
        await _pump(
          tester,
          account,
          underThirteenConsentEnabled: flag,
          onUnderThirteen: handOff ? () {} : null,
        );
        await tester.pump();
        await _chooseAge(tester, 2015, 1);
        await tester.tap(find.text('Confirm age'));
        await tester.pump();
        // Once: the message and the note under the question are one text.
        expect(
          find.text(_blockedAccountText),
          open ? findsNothing : findsOneWidget,
        );
        expect(
          find.text(_blockedAccountParentText),
          open ? findsOneWidget : findsNothing,
        );
        expect(tester.takeException(), isNull);
      });
    }

    testWidgets('deletion dialog explains other apps and offline devices', (
      tester,
    ) async {
      final account = _AgeAccount(userId: 'adult-a');
      await _pump(tester, account);
      await tester.tap(find.text('Delete Yula Lab account'));
      await tester.pumpAndSettle();
      expect(
        find.text(
          "Other Yula Lab apps and devices remove this account's history the next time they open online.",
        ),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    });
  });
}

Finder get _displayName => find.widgetWithText(TextField, 'Display name');

FilledButton _saveProfile(WidgetTester tester) => tester.widget<FilledButton>(
  find.widgetWithText(FilledButton, 'Save profile'),
);

Future<void> _pump(
  WidgetTester tester,
  _AgeAccount account, {
  VoidCallback? onAgeBlocked,
  bool ageBlocked = false,
  String? countryCode = 'DE',
  Future<String?> Function()? storefront,
  Future<MotionStoreAgeSignal?> Function()? storeAge,
  bool limitUndeclaredAge = false,
  bool ageQuestionOnly = false,
  VoidCallback? onAgeQuestionClosed,
  VoidCallback? onUnderThirteen,
  bool? underThirteenConsentEnabled,
}) async {
  tester.view.physicalSize = const Size(1200, 2400);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  addTearDown(() async {
    await tester.pumpWidget(const SizedBox.shrink());
    await account.dispose();
  });
  await tester.pumpWidget(
    MaterialApp(
      locale: const Locale('en'),
      home: MotionAccountPage(
        account: account,
        membershipAvailable: false,
        countryCode: countryCode,
        storefrontCountry: storefront ?? () async => null,
        storeAgeSignal: storeAge ?? () async => null,
        clock: () => _today,
        ageBlocked: ageBlocked,
        onAgeBlocked: onAgeBlocked,
        clearLocalData: (_) async {},
        limitUndeclaredAge: limitUndeclaredAge,
        ageQuestionOnly: ageQuestionOnly,
        onAgeQuestionClosed: onAgeQuestionClosed,
        underThirteenConsentEnabled:
            underThirteenConsentEnabled ?? onUnderThirteen != null,
        onUnderThirteen: onUnderThirteen,
      ),
    ),
  );
}

Future<void> _openRegister(WidgetTester tester) async {
  await tester.enterText(
    find.widgetWithText(TextField, 'Email'),
    'teen@example.invalid',
  );
  await tester.enterText(
    find.widgetWithText(TextField, 'Password'),
    'long-enough',
  );
  await tester.tap(find.text('Create a new account'));
  await tester.pump();
}

Future<void> _chooseAge(WidgetTester tester, int year, int month) async {
  await tester.tap(find.byKey(const ValueKey('motion-birth-year')));
  await tester.pumpAndSettle();
  await tester.scrollUntilVisible(
    find.text('$year').last,
    200,
    scrollable: find.byType(Scrollable).last,
  );
  await tester.tap(find.text('$year').last);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('motion-birth-month')));
  await tester.pumpAndSettle();
  await tester.tap(find.text(month.toString().padLeft(2, '0')).last);
  await tester.pumpAndSettle();
}

class _AgeAccount implements MotionAccountClient {
  _AgeAccount({required String? userId, this.status}) : _userId = userId;

  final _changes = StreamController<AuthState>.broadcast(sync: true);
  final String? _userId;
  MotionAgeStatus? status;
  Exception? refusal;
  final signUps = <MotionAgeDeclaration>[];
  final declarations = <MotionAgeDeclaration>[];
  final consentRequests = <(String, String)>[];
  final consentReply = <Completer<void>>[];

  @override
  SupabaseClient get supabase => const _Supabase();

  @override
  MotionApp get app => MotionApp.lissom;

  @override
  String get emailRedirectTo => 'com.yulalab.lissom://auth/callback';

  @override
  User? get currentUser => _userId == null
      ? null
      : User(
          id: _userId,
          appMetadata: const {},
          userMetadata: null,
          aud: 'authenticated',
          createdAt: '2026-10-21T00:00:00Z',
          email: '$_userId@example.invalid',
        );

  @override
  Stream<AuthState> get authChanges => _changes.stream;

  @override
  Future<Map<String, dynamic>?> loadProfile() async => {'display_name': ''};

  @override
  Future<MotionAgeStatus> ageStatus() async =>
      status ?? (throw StateError('no status fixture'));

  @override
  Future<AuthResponse> signUpWithAge({
    required String email,
    required String password,
    required MotionAgeDeclaration age,
  }) async {
    signUps.add(age);
    return AuthResponse();
  }

  @override
  Future<MotionAgeBand> recordAgeDeclaration(
    MotionAgeDeclaration declaration,
  ) async {
    if (refusal case final refused?) throw refused;
    declarations.add(declaration);
    return MotionAgeBand.adult;
  }

  @override
  Future<void> requestParentalConsent({
    required String parentEmail,
    required String locale,
  }) {
    consentRequests.add((parentEmail, locale));
    final reply = Completer<void>();
    consentReply.add(reply);
    return reply.future;
  }

  Future<void> dispose() => _changes.close();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Supabase implements SupabaseClient {
  const _Supabase();

  @override
  GoTrueClient get auth => const _Auth();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Auth implements GoTrueClient {
  const _Auth();

  @override
  Session? get currentSession => null;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

final _failedText = MotionAccountLocalizations(
  const Locale('en'),
).text(MotionAccountString.requestFailed);

const _blockedParentText =
    "Sorry, you can't create a Yula Lab account here. Under 13 an account "
    'needs the approval of a parent or guardian.';

const _blockedAccountText =
    'Yula Lab accounts are for people 13 and older. This account stays '
    'limited; practice on this device keeps working. You can delete the '
    'account on the account page.';

const _blockedAccountParentText =
    'Under 13 a Yula Lab account needs the approval of a parent or guardian. '
    'This account stays limited; practice on this device keeps working. You '
    'can delete the account on the account page.';

const _blockedText =
    "Sorry, you can't create a Yula Lab account. Yula Lab accounts are for "
    'people 13 and older.';
