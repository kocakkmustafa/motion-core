// The current session is checked again after a replacement (O2-058).
//
// `Supabase.initialize` restores a stored session twice: once before it returns
// and once more, not awaited, from the store. The second one puts a new, equal
// Session object in place and sends no event. The first group runs that real
// start against a loopback server; the store decides when the second read ends.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-000000000001';
const _bob = '00000000-0000-4000-8000-000000000002';

Map<String, dynamic> _userJson(String id) => {
  'id': id,
  'aud': 'authenticated',
  'created_at': '2026-09-24T00:00:00Z',
  'app_metadata': <String, dynamic>{},
};

String _session(String id, {String token = 'token-a'}) => jsonEncode({
  'access_token': token,
  'refresh_token': 'synthetic-refresh',
  'token_type': 'bearer',
  'expires_at': 4102444800,
  'expires_in': 3600,
  'user': _userJson(id),
});

Future<void> _until(bool Function() condition, {String? reason}) async {
  final clock = Stopwatch()..start();
  while (!condition()) {
    if (clock.elapsed > const Duration(seconds: 5)) {
      fail(reason ?? 'condition not reached in 5 s');
    }
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
}

/// The host's session store. The second read is the one of the restore that
/// nobody awaits; it ends when [release] is called.
class _SlowStore extends LocalStorage {
  _SlowStore(this.record);
  String? record;
  int reads = 0;
  final _second = Completer<void>();
  void release() {
    if (!_second.isCompleted) _second.complete();
  }

  @override
  Future<void> initialize() async {}
  @override
  Future<bool> hasAccessToken() async => record != null;
  @override
  Future<String?> accessToken() async {
    if (++reads == 2) await _second.future;
    return record;
  }

  @override
  Future<void> persistSession(String persistSessionString) async =>
      record = persistSessionString;
  @override
  Future<void> removePersistedSession() async => record = null;
}

class _Held {
  _Held(this.token);
  final String token;
  final _answer = Completer<http.Response>();
  void _finish(Object body, int status) {
    if (!_answer.isCompleted) {
      _answer.complete(
        http.Response(
          jsonEncode(body),
          status,
          headers: {'content-type': 'application/json'},
        ),
      );
    }
  }

  void accept(String id) => _finish(_userJson(id), 200);
  void deny([String code = 'session_not_found']) =>
      _finish({'error_code': code, 'message': 'synthetic denial'}, 403);
}

/// A runtime on a synthetic client. Every `getUser` call is held for the test.
class _Rig {
  _Rig._();
  final asked = <_Held>[];
  final erased = <String>[];
  late final SupabaseClient client;
  late final MotionAccountRuntime runtime;
  String signInAs = _bob;

  static Future<_Rig> start({
    Duration timeout = const Duration(seconds: 10),
    Duration? watch,
  }) async {
    final rig = _Rig._();
    rig.client = SupabaseClient(
      'https://motion.example.invalid',
      'public-test-key',
      authOptions: const AuthClientOptions(
        autoRefreshToken: false,
        authFlowType: AuthFlowType.implicit,
      ),
      httpClient: MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/user')) {
          final held = _Held(
            (request.headers['Authorization'] ?? '').replaceFirst(
              'Bearer ',
              '',
            ),
          );
          rig.asked.add(held);
          return held._answer.future;
        }
        if (path.endsWith('/token')) {
          return http.Response(
            _session(rig.signInAs, token: 'token-signed-in'),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        return http.Response('{}', 200);
      }),
    );
    await rig.client.auth.setInitialSession(_session(_alice));
    rig.runtime = MotionAccountRuntime.forTesting(
      client: rig.client,
      app: MotionApp.ostinato,
      identityVerificationTimeout: timeout,
      replacementWatch: watch,
      onDeletedAccount: (id) async => rig.erased.add(id),
    );
    addTearDown(rig.close);
    await rig.requests(1);
    return rig;
  }

  Future<void> close() async {
    runtime.dispose();
    for (final held in asked) {
      held.accept(_alice);
    }
    await Future<void>.delayed(Duration.zero);
    await client.dispose();
  }

  Session? get current => client.auth.currentSession;
  Future<void> requests(int n) =>
      _until(() => asked.length >= n, reason: 'request $n was never sent');
  Future<void> replace([String id = _alice, String token = 'token-a']) =>
      client.auth.recoverSession(_session(id, token: token));

  /// Long enough for a wrong extra request or a wrong admission to show.
  Future<void> settle() =>
      Future<void>.delayed(const Duration(milliseconds: 250));
}

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();

  group('real start with a stored session', () {
    late HttpServer server;
    late _SlowStore store;
    MotionAccountRuntime? runtime;
    var userRequests = 0;
    Completer<void>? holdFirst;

    setUp(() async {
      HttpOverrides.global = null;
      userRequests = 0;
      holdFirst = null;
      // The deep-link and preference plugins have no platform side in a test.
      for (final name in [
        'com.llfbandit.app_links/messages',
        'com.llfbandit.app_links/events',
      ]) {
        binding.defaultBinaryMessenger.setMockMethodCallHandler(
          MethodChannel(name),
          (_) async => null,
        );
      }
      binding.defaultBinaryMessenger.setMockMethodCallHandler(
        const MethodChannel('plugins.flutter.io/shared_preferences'),
        (call) async => call.method == 'getAll' ? <String, Object>{} : true,
      );
      store = _SlowStore(_session(_alice));
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        await request.drain<void>();
        Object? body = false;
        if (request.uri.path.endsWith('/user')) {
          userRequests++;
          if (userRequests == 1) await holdFirst?.future;
          body = _userJson(_alice);
        }
        request.response
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(body));
        await request.response.close();
      });
    });

    tearDown(() async {
      runtime?.dispose();
      runtime = null;
      store.release();
      await Supabase.instance.dispose();
      await server.close(force: true);
    });

    Future<MotionAccountRuntime> start() async =>
        runtime = await MotionAccountRuntime.initialize(
          url: 'http://127.0.0.1:${server.port}',
          publishableKey: 'public-test-key',
          app: MotionApp.ostinato,
          emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
          onDeletedAccount: (_) async {},
          localAccountIds: () async => const <String>[],
          sessionStorage: store,
        );

    Session? current() => Supabase.instance.client.auth.currentSession;

    test('replaced by an equal session while the check runs', () async {
      holdFirst = Completer<void>();
      final r = await start();
      final first = current();
      await _until(() => userRequests == 1);
      store.release();
      await _until(() => !identical(current(), first));
      expect(current()!.accessToken, first!.accessToken);
      holdFirst!.complete();
      await _until(
        () => r.isCurrentSessionVerified,
        reason: 'stays ${r.phase.value} after the replacement',
      );
      expect(r.userId.value, _alice);
    });

    test('replaced by an equal session after the check', () async {
      final r = await start();
      final first = current();
      await _until(() => r.isCurrentSessionVerified);
      store.release();
      await _until(() => !identical(current(), first));
      expect(r.isCurrentSessionVerified, isFalse); // No inherited proof.
      await _until(
        () => r.isCurrentSessionVerified,
        reason: 'the replaced session was never checked',
      );
      expect(userRequests, 2);
    });
  });

  group('during the check', () {
    test('an equal session opens only with its own answer', () async {
      final rig = await _Rig.start();
      await rig.replace();
      rig.asked[0].accept(_alice);
      await rig.requests(2);
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      expect(rig.runtime.phase.value, MotionIdentityPhase.verifying);
      rig.asked[1].accept(_alice);
      await _until(() => rig.runtime.isCurrentSessionVerified);
      expect(rig.asked, hasLength(2));
    });

    test('another person does not open with the old answer', () async {
      final rig = await _Rig.start();
      await rig.replace(_bob, 'token-b');
      await rig.requests(2);
      rig.asked[0].accept(_alice);
      await rig.settle();
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      expect(rig.runtime.userId.value, isNull);
      expect(rig.asked[1].token, 'token-b');
      // Nor when the server says that token belongs to someone else.
      rig.asked[1].accept(_alice);
      await _until(
        () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      expect(rig.erased, isEmpty);
    });

    test('another token of the same person is checked itself', () async {
      final rig = await _Rig.start();
      await rig.replace(_alice, 'token-other');
      rig.asked[0].accept(_alice);
      await rig.requests(2);
      expect(rig.asked[1].token, 'token-other');
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      rig.asked[1].deny();
      await _until(
        () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
    });

    test('a sign-out is not followed by a new check', () async {
      final rig = await _Rig.start();
      await rig.replace();
      await rig.client.auth.signOut(scope: SignOutScope.local);
      rig.asked[0].accept(_alice);
      await rig.settle();
      expect(rig.asked, hasLength(1));
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      expect(rig.runtime.phase.value, MotionIdentityPhase.signedOut);
    });

    test('a revoked session stays closed after the new check', () async {
      final rig = await _Rig.start();
      await rig.replace();
      rig.asked[0].deny(); // The refusal belongs to the replaced object too.
      await rig.requests(2);
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      rig.asked[1].deny();
      await _until(
        () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      await rig.settle();
      expect(rig.asked, hasLength(2));
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
    });

    test('a replacement each time ends closed, and a retry opens', () async {
      final rig = await _Rig.start();
      for (var i = 0; i < 4; i++) {
        await rig.requests(i + 1);
        await rig.replace();
        rig.asked[i].accept(_alice);
      }
      await _until(
        () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      await rig.settle();
      expect(rig.asked, hasLength(4));
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      expect(rig.runtime.userId.value, isNull);

      final retry = rig.runtime.refreshIdentity();
      await rig.requests(5);
      rig.asked[4].accept(_alice);
      await retry;
      expect(rig.runtime.isCurrentSessionVerified, isTrue);
    });

    test('an explicit check takes over the waiting one', () async {
      final rig = await _Rig.start();
      await rig.replace();
      rig.asked[0].accept(_alice);
      await Future<void>.delayed(Duration.zero);
      final explicit = rig.runtime.refreshIdentity();
      await rig.settle();
      expect(rig.asked, hasLength(2));
      rig.asked[1].accept(_alice);
      await explicit;
      expect(rig.runtime.isCurrentSessionVerified, isTrue);
    });

    test('a guest choice ends the waiting check', () async {
      final rig = await _Rig.start();
      await rig.replace();
      rig.asked[0].accept(_alice);
      await Future<void>.delayed(Duration.zero);
      await rig.runtime.continueAsGuest();
      await rig.settle();
      expect(rig.asked, hasLength(1));
      expect(rig.runtime.phase.value, MotionIdentityPhase.signedOut);
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
    });
  });

  test('a deleted-user answer for a replaced session erases nothing', () async {
    final rig = await _Rig.start();
    await rig.replace();
    rig.asked[0].deny('user_not_found');
    await rig.requests(2);
    expect(rig.erased, isEmpty);
    rig.asked[1].accept(_alice);
    await _until(() => rig.runtime.isCurrentSessionVerified);
    expect(rig.erased, isEmpty);
  });

  group('after the check', () {
    Future<_Rig> open({Duration? watch}) async {
      final rig = await _Rig.start(watch: watch);
      rig.asked[0].accept(_alice);
      await _until(() => rig.runtime.isCurrentSessionVerified);
      return rig;
    }

    test('the watch checks a replaced session once', () async {
      final rig = await open(watch: const Duration(seconds: 30));
      await rig.replace();
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      await rig.requests(2);
      rig.asked[1].accept(_alice);
      await _until(() => rig.runtime.isCurrentSessionVerified);
      await Future<void>.delayed(const Duration(milliseconds: 600));
      expect(rig.asked, hasLength(2));
    });

    test('coming back to the app checks a replaced session', () async {
      final rig = await open();
      await rig.replace();
      rig.runtime.didChangeAppLifecycleState(AppLifecycleState.resumed);
      await rig.requests(2);
      expect(rig.runtime.isCurrentSessionVerified, isFalse);
      rig.asked[1].accept(_alice);
      await _until(() => rig.runtime.isCurrentSessionVerified);
      rig.runtime.didChangeAppLifecycleState(AppLifecycleState.resumed);
      await rig.settle();
      expect(rig.asked, hasLength(2)); // Nothing was replaced since.
    });

    test('a disposed runtime starts no check', () async {
      final rig = await open(watch: const Duration(seconds: 30));
      await rig.replace();
      rig.runtime.dispose();
      await Future<void>.delayed(const Duration(milliseconds: 400));
      expect(rig.asked, hasLength(1));
    });
  });

  group('gate', () {
    // Held answers and SDK work belong to the real zone.
    Future<T> real<T>(WidgetTester tester, Future<T> Function() work) async =>
        (await tester.runAsync(work)) as T;

    Future<void> show(WidgetTester tester, _Rig rig) async {
      await tester.pumpWidget(
        MotionIdentityGate(
          runtime: rig.runtime,
          locale: const Locale('en'),
          child: const MaterialApp(home: Text('LESSONS')),
        ),
      );
      await tester.pump();
    }

    Future<void> frames(WidgetTester tester) async {
      for (var i = 0; i < 4; i++) {
        await tester.pump();
      }
    }

    testWidgets('opens after a replacement during the check', (tester) async {
      final rig = await real(tester, _Rig.start);
      await show(tester, rig);
      await real(tester, () async {
        await rig.replace();
        rig.asked[0].accept(_alice);
        await rig.requests(2);
      });
      await frames(tester);
      expect(find.text('LESSONS'), findsNothing);
      await real(tester, () async {
        rig.asked[1].accept(_alice);
        await _until(() => rig.runtime.isCurrentSessionVerified);
      });
      await frames(tester);
      expect(find.text('LESSONS'), findsOneWidget);
    });

    testWidgets('a rebuild notices a replacement and opens again', (
      tester,
    ) async {
      final rig = await real(tester, _Rig.start);
      await show(tester, rig);
      await real(tester, () async {
        rig.asked[0].accept(_alice);
        await _until(() => rig.runtime.isCurrentSessionVerified);
      });
      await frames(tester);
      expect(find.text('LESSONS'), findsOneWidget);
      final before = tester.element(find.text('LESSONS'));
      await real(tester, rig.replace);
      await show(tester, rig);
      expect(find.text('LESSONS'), findsNothing);
      // The frame started this check, so it runs in the test's own zone.
      await tester.pump(const Duration(milliseconds: 150));
      await frames(tester);
      expect(rig.asked, hasLength(2));
      rig.asked[1].accept(_alice);
      await frames(tester);
      expect(rig.runtime.isCurrentSessionVerified, isTrue);
      expect(find.text('LESSONS'), findsOneWidget);
      expect(before.mounted, isFalse); // A fresh scope, not the retained one.
      expect(rig.asked, hasLength(2));
    });

    for (final unseen in [true, false]) {
      testWidgets(
        'a token refresh ${unseen ? 'after a replacement starts a '
                  'fresh scope' : 'alone keeps the scope'}',
        (tester) async {
          final rig = await real(tester, _Rig.start);
          await show(tester, rig);
          await real(tester, () async {
            rig.asked[0].accept(_alice);
            await _until(() => rig.runtime.isCurrentSessionVerified);
          });
          await frames(tester);
          final before = tester.element(find.text('LESSONS'));
          if (unseen) {
            await real(tester, rig.replace);
            await show(tester, rig); // The gate sees it; nothing has proved it.
            expect(before.mounted, isTrue);
          }
          rig.signInAs = _alice;
          final asked = rig.asked.length;
          await real(tester, () async {
            await rig.client.auth.refreshSession();
            await rig.requests(asked + 1);
          });
          await frames(tester);
          expect(find.text('LESSONS'), findsNothing);
          await real(tester, () async {
            for (final held in rig.asked) {
              held.accept(_alice);
            }
            await _until(() => rig.runtime.isCurrentSessionVerified);
          });
          await frames(tester);
          expect(find.text('LESSONS'), findsOneWidget);
          expect(before.mounted, !unseen);
        },
      );
    }

    testWidgets('a new runtime gets the full limit', (tester) async {
      Future<_Rig> slow() => _Rig.start(timeout: const Duration(minutes: 5));
      final first = await real(tester, slow);
      final second = await real(tester, slow);
      await show(tester, first);
      await tester.pump(const Duration(seconds: 16));
      expect(find.text('Retry'), findsOneWidget);
      await show(tester, second);
      expect(find.text('Checking account…'), findsOneWidget);
      await tester.pump(const Duration(seconds: 16));
      expect(find.text('Retry'), findsOneWidget);
    });

    testWidgets('a waiting check gets retry and guest after the limit', (
      tester,
    ) async {
      final rig = await real(
        tester,
        () => _Rig.start(timeout: const Duration(minutes: 5)),
      );
      await show(tester, rig);
      expect(find.text('Checking account…'), findsOneWidget);
      expect(find.text('Retry'), findsNothing);
      await tester.pump(const Duration(seconds: 16));
      expect(find.text('Checking account…'), findsNothing);
      expect(find.text('Retry'), findsOneWidget);
      expect(find.text('Continue as guest'), findsOneWidget);
      expect(find.text('LESSONS'), findsNothing); // Never an open gate.

      await real(tester, () async {
        await tester.tap(find.text('Retry'));
        await rig.requests(2);
      });
      await tester.pump();
      expect(find.text('Checking account…'), findsOneWidget);
      await tester.pump(const Duration(seconds: 16));

      await real(tester, () async {
        await tester.tap(find.text('Continue as guest'));
        await _until(
          () => rig.runtime.phase.value == MotionIdentityPhase.signedOut,
        );
      });
      await frames(tester);
      expect(rig.current, isNull);
      expect(find.text('LESSONS'), findsOneWidget); // As a guest.
      expect(rig.erased, isEmpty);
    });

    testWidgets('a late answer still opens after the limit', (tester) async {
      final rig = await real(
        tester,
        () => _Rig.start(timeout: const Duration(minutes: 5)),
      );
      await show(tester, rig);
      await tester.pump(const Duration(seconds: 16));
      expect(find.text('Retry'), findsOneWidget);
      await real(tester, () async {
        rig.asked[0].accept(_alice);
        await _until(() => rig.runtime.isCurrentSessionVerified);
      });
      await frames(tester);
      expect(find.text('LESSONS'), findsOneWidget);
      expect(find.text('Retry'), findsNothing);
    });

    testWidgets('another person never sees the retained scope', (tester) async {
      final rig = await real(tester, _Rig.start);
      await show(tester, rig);
      await real(tester, () async {
        rig.asked[0].accept(_alice);
        await _until(() => rig.runtime.isCurrentSessionVerified);
      });
      await frames(tester);
      final before = tester.element(find.text('LESSONS'));
      await real(tester, () async {
        await rig.replace(_bob, 'token-b');
        await rig.requests(2);
      });
      await frames(tester);
      expect(before.mounted, isFalse);
      expect(find.text('LESSONS', skipOffstage: false), findsNothing);
      await real(tester, () async {
        rig.asked[1].deny();
        await _until(
          () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
        );
      });
      await frames(tester);
      expect(find.text('LESSONS', skipOffstage: false), findsNothing);
    });
  });
}
