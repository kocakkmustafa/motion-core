// The account page asks for the password before it deletes the account
// (O2-116). Synthetic data only.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:motion_account/src/motion_delete_dialog.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-000000000001';
const _bob = '00000000-0000-4000-8000-000000000002';
const _password = 'aaaaaaaa';

Map<String, dynamic> _user(String id) => {
  'id': id,
  'aud': 'authenticated',
  'email': 'member@example.invalid',
  'created_at': '2026-09-24T00:00:00Z',
  'app_metadata': <String, dynamic>{},
};

String _token(String id, int left) => [
  for (final part in [
    {'alg': 'none'},
    {'sub': id, 'exp': DateTime.now().millisecondsSinceEpoch ~/ 1000 + left},
  ])
    base64Url.encode(utf8.encode(jsonEncode(part))).replaceAll('=', ''),
  'x',
].join('.');

Map<String, dynamic> _session(String id, {int left = 3600}) => {
  'access_token': _token(id, left),
  'refresh_token': 'synthetic-refresh',
  'token_type': 'bearer',
  'expires_in': 3600,
  'user': _user(id),
};

/// The page's client: what was asked, in order.
class _Account extends MotionAccountClient {
  _Account(SupabaseClient client)
    : super(
        supabase: client,
        app: MotionApp.ostinato,
        emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
      );

  final calls = <String>[];
  Object? refusal;
  Completer<void>? held;

  @override
  Future<Map<String, dynamic>?> loadProfile() async => null;
  @override
  Future<MotionMembershipStatus> membershipStatus() async =>
      const MotionMembershipStatus(active: false, anyActive: false);

  @override
  Future<void> confirmPassword(String password) async {
    calls.add('confirm $password');
    await held?.future;
    if (refusal case final error?) throw error;
  }

  @override
  Future<void> saveDisplayName(String displayName) async => calls.add('save');

  @override
  Future<void> sendPasswordReset(String email) async =>
      calls.add('reset $email');

  @override
  Future<void> deleteCommonAccount({
    Future<void> Function(String userId)? afterRemoteDelete,
  }) async {
    calls.add('delete');
    await afterRemoteDelete?.call(currentUser!.id);
  }
}

void main() {
  group('the page', () {
    late SupabaseClient client;
    late _Account account;
    late List<String> cleared;

    Future<void> open(WidgetTester tester, {Locale? locale}) async {
      cleared = [];
      await tester.runAsync(() async {
        client = SupabaseClient(
          'http://127.0.0.1:9',
          'synthetic-key',
          authOptions: const AuthClientOptions(autoRefreshToken: false),
        );
        await client.auth.setInitialSession(jsonEncode(_session(_alice)));
      });
      account = _Account(client);
      addTearDown(() async {
        await tester.pumpWidget(const SizedBox());
        await tester.runAsync(client.dispose);
      });
      await tester.pumpWidget(
        MaterialApp(
          locale: locale ?? const Locale('en'),
          supportedLocales: MotionAccountLocalizations.supportedLocales,
          localizationsDelegates: MotionAccountLocalizations.delegates,
          home: MotionAccountPage(
            account: account,
            clearLocalData: (id) async => cleared.add(id),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final button = find.text(
        MotionAccountLocalizations(
          locale ?? const Locale('en'),
        ).text(MotionAccountString.deleteMotionAccount),
      );
      await tester.ensureVisible(button);
      await tester.pumpAndSettle();
      await tester.tap(button);
      await tester.pumpAndSettle();
    }

    final requestFailed = MotionAccountLocalizations(
      const Locale('en'),
    ).text(MotionAccountString.requestFailed);
    final field = find.descendant(
      of: find.byType(AlertDialog),
      matching: find.byType(TextField),
    );
    final confirm = find.descendant(
      of: find.byType(AlertDialog),
      matching: find.byType(FilledButton),
    );

    testWidgets('without a password nothing is asked or deleted', (
      tester,
    ) async {
      await open(tester);
      expect(tester.widget<TextField>(field).obscureText, isTrue);
      await tester.tap(confirm);
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsOneWidget);
      expect(
        tester.widget<TextField>(field).decoration?.errorText,
        'Enter your password to delete the account.',
      );
      expect(account.calls, isEmpty);
      await tester.enterText(field, _password);
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(field).decoration?.errorText, isNull);
    });

    testWidgets('the password is checked first, then the account goes', (
      tester,
    ) async {
      await open(tester);
      await tester.enterText(field, _password);
      await tester.tap(confirm);
      await tester.pumpAndSettle();
      expect(account.calls, ['confirm $_password', 'delete']);
      expect(cleared, [_alice]);
    });

    testWidgets('a wrong password deletes nothing and says so', (tester) async {
      await open(tester);
      account.refusal = const MotionPasswordRefused();
      await tester.enterText(field, _password);
      await tester.tap(confirm);
      await tester.pumpAndSettle();
      expect(account.calls, ['confirm $_password']);
      expect(cleared, isEmpty);
      expect(
        find.text(
          'That password is not correct. Your account was not deleted.',
        ),
        findsOneWidget,
      );
      // The next attempt starts clean.
      account.refusal = null;
      final button = find.text('Delete Yula Lab account');
      await tester.ensureVisible(button);
      await tester.pumpAndSettle();
      await tester.tap(button);
      await tester.pumpAndSettle();
      await tester.enterText(field, _password);
      await tester.tap(confirm);
      await tester.pumpAndSettle();
      expect(find.textContaining('That password'), findsNothing);
      expect(cleared, [_alice]);
    });

    testWidgets('saving the name takes the refusal away', (tester) async {
      await open(tester);
      account.refusal = const MotionPasswordRefused();
      await tester.enterText(field, _password);
      await tester.tap(confirm);
      await tester.pumpAndSettle();
      expect(find.textContaining('That password'), findsOneWidget);
      final save = find.text(
        MotionAccountLocalizations(
          const Locale('en'),
        ).text(MotionAccountString.saveProfile),
      );
      await tester.ensureVisible(save);
      await tester.pumpAndSettle();
      await tester.tap(save);
      await tester.pumpAndSettle();
      expect(account.calls.last, 'save');
      expect(find.textContaining('That password'), findsNothing);
    });

    testWidgets('no answer deletes nothing and leaves the button usable', (
      tester,
    ) async {
      await open(tester);
      account.refusal = TimeoutException('synthetic');
      await tester.enterText(field, _password);
      await tester.tap(confirm);
      await tester.pumpAndSettle();
      expect(account.calls, ['confirm $_password']);
      expect(cleared, isEmpty);
      expect(
        find.text(
          MotionAccountLocalizations(
            const Locale('en'),
          ).text(MotionAccountString.requestFailed),
        ),
        findsOneWidget,
      );
      expect(find.textContaining('That password'), findsNothing);
    });

    testWidgets('a session replaced during the check is not deleted', (
      tester,
    ) async {
      await open(tester);
      account.held = Completer<void>();
      await tester.enterText(field, _password);
      await tester.tap(confirm);
      await tester.pump();
      await tester.runAsync(
        () => client.auth.setInitialSession(jsonEncode(_session(_bob))),
      );
      account.held!.complete();
      await tester.pumpAndSettle();
      expect(account.calls, ['confirm $_password']);
      expect(cleared, isEmpty);
    });

    for (final during in ['the dialog', 'the check']) {
      testWidgets('a session renewed during $during: nothing is deleted, and '
          'the page says so', (tester) async {
        await open(tester);
        Future<void> renew() async => tester.runAsync(
          () => client.auth.setInitialSession(jsonEncode(_session(_alice))),
        );
        await tester.enterText(field, _password);
        if (during == 'the dialog') {
          await renew();
          await tester.tap(confirm);
        } else {
          account.held = Completer<void>();
          await tester.tap(confirm);
          await tester.pump();
          await renew();
          account.held!.complete();
        }
        await tester.pumpAndSettle();
        expect(account.calls, isNot(contains('delete')));
        expect(cleared, isEmpty);
        expect(find.text(requestFailed), findsOneWidget);
      });
    }

    testWidgets(
      'a wrong password of the person before is not told to the next',
      (tester) async {
        await open(tester);
        account
          ..held = Completer<void>()
          ..refusal = const MotionPasswordRefused();
        await tester.enterText(field, _password);
        await tester.tap(confirm);
        await tester.pump();
        await tester.runAsync(
          () => client.auth.setInitialSession(jsonEncode(_session(_bob))),
        );
        account.held!.complete();
        await tester.pumpAndSettle();
        expect(find.textContaining('That password'), findsNothing);
      },
    );

    testWidgets('"forgot password" sends the mail and deletes nothing', (
      tester,
    ) async {
      await open(tester);
      final forgot = find.descendant(
        of: find.byType(AlertDialog),
        matching: find.text('Forgot password'),
      );
      await tester.ensureVisible(forgot);
      await tester.pumpAndSettle();
      await tester.tap(forgot);
      await tester.pumpAndSettle();
      expect(account.calls, ['reset member@example.invalid']);
      expect(cleared, isEmpty);
      expect(find.byType(AlertDialog), findsNothing);
      expect(find.text('Check your password reset email.'), findsOneWidget);
    });

    for (final locale in MotionAccountLocalizations.supportedLocales) {
      testWidgets('$locale: own words, all reachable at double size', (
        tester,
      ) async {
        await open(tester, locale: locale);
        const english = Locale('en');
        if (locale != english) {
          expect(
            motionDeletePasswordNeeded(locale),
            isNot(motionDeletePasswordNeeded(english)),
          );
          expect(
            motionDeletePasswordWrong(locale),
            isNot(motionDeletePasswordWrong(english)),
          );
        }
        expect(find.text(motionDeletePasswordNeeded(locale)), findsOneWidget);
        addTearDown(tester.view.reset);
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        tester.platformDispatcher.textScaleFactorTestValue = 2;
        tester.view.physicalSize = const Size(320, 480);
        tester.view.devicePixelRatio = 1;
        await tester.pumpAndSettle();
        await tester.ensureVisible(confirm);
        await tester.pumpAndSettle();
        await tester.tap(confirm);
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        expect(
          tester.widget<TextField>(field).decoration?.errorText,
          isNotNull,
        );
      });
    }
  });

  group('the check against a real server socket', () {
    late HttpServer server;
    late SupabaseClient client;
    late List<(String, Map<String, dynamic>)> asked;
    late (int, Map<String, dynamic>) answer;

    MotionAccountClient make({
      Duration timeout = const Duration(seconds: 5),
      MotionPasswordProof? proof,
    }) => MotionAccountClient(
      supabase: client,
      app: MotionApp.ostinato,
      emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
      operationTimeout: timeout,
      passwordProof: proof,
    );

    HttpOverrides? overrides;

    setUp(() async {
      // The widget tests above put a client in place that never connects.
      overrides = HttpOverrides.current;
      HttpOverrides.global = null;
      asked = [];
      answer = (200, _session(_alice, left: 1800));
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        final body = await utf8.decodeStream(request);
        asked.add((
          '${request.method} ${request.uri} ${request.headers.value('apikey')}',
          {
            if (body.isNotEmpty) ...?jsonDecode(body) as Map<String, dynamic>?,
            'bearer': request.headers.value('authorization'),
          },
        ));
        request.response
          ..statusCode = answer.$1
          ..headers.contentType = ContentType.json
          ..headers.set('x-supabase-api-version', '2024-01-01')
          ..write(jsonEncode(answer.$2));
        await request.response.close();
      });
      client = SupabaseClient(
        'http://127.0.0.1:${server.port}',
        'synthetic-key',
        authOptions: const AuthClientOptions(autoRefreshToken: false),
      );
      await client.auth.setInitialSession(jsonEncode(_session(_alice)));
    });
    tearDown(() async {
      await client.dispose();
      await server.close(force: true);
      HttpOverrides.global = overrides;
    });

    test('the right password passes; the app keeps its own session', () async {
      final own = client.auth.currentSession;
      final events = <AuthChangeEvent>[];
      final listening = client.auth.onAuthStateChange.listen(
        (state) => events.add(state.event),
      );
      await Future<void>.delayed(Duration.zero);
      events.clear();
      await make().confirmPassword(_password);
      await Future<void>.delayed(const Duration(milliseconds: 200));
      // The second request ends the session of the check, and only that one.
      expect(
        [for (final (what, _) in asked) what],
        [
          'POST /auth/v1/token?grant_type=password synthetic-key',
          'POST /auth/v1/logout?scope=local synthetic-key',
        ],
      );
      expect(asked.first.$2['email'], 'member@example.invalid');
      expect(asked.first.$2['password'], _password);
      expect(asked.last.$2['bearer'], 'Bearer ${answer.$2['access_token']}');
      expect(own!.accessToken, isNot(answer.$2['access_token']));
      expect(identical(client.auth.currentSession, own), isTrue);
      expect(events, isEmpty);
      await listening.cancel();
    });

    test('a wrong password is its own refusal', () async {
      answer = (400, {'code': 'invalid_credentials', 'message': 'synthetic'});
      await expectLater(
        make().confirmPassword(_password),
        throwsA(isA<MotionPasswordRefused>()),
      );
      expect(client.auth.currentUser?.id, _alice);
    });

    test('an answer for another account does not count', () async {
      answer = (200, _session(_bob));
      await expectLater(
        make().confirmPassword(_password),
        throwsA(isA<MotionPasswordRefused>()),
      );
    });

    test('too many attempts and a server fault are not "wrong"', () async {
      for (final status in [429, 500]) {
        answer = (status, {'code': 'synthetic', 'message': 'synthetic'});
        await expectLater(
          make().confirmPassword(_password),
          throwsA(isNot(isA<MotionPasswordRefused>())),
          reason: '$status',
        );
      }
    });

    test('a server that never answers ends with the deadline', () async {
      await expectLater(
        make(
          timeout: const Duration(milliseconds: 50),
          proof: ({required email, required password}) =>
              Completer<String?>().future,
        ).confirmPassword(_password),
        throwsA(isA<TimeoutException>()),
      );
    });

    test('signed out: nothing is asked', () async {
      await client.auth.signOut(scope: SignOutScope.local).catchError((_) {});
      asked.clear();
      await expectLater(
        make().confirmPassword(_password),
        throwsA(isA<AuthException>()),
      );
      expect(asked, isEmpty);
    });
  });
}
