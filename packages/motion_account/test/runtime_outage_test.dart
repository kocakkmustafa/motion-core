// A signed-in person who loses the connection stays in the app (O2-116).
//
// The first group lets the SDK's own automatic refresh fail, as it does shortly
// before a session ends; the others drive one step each. Synthetic data only.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:motion_account/src/motion_last_confirmation.dart'
    show LastConfirmationKeeper;
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-000000000001';
const _bob = '00000000-0000-4000-8000-000000000002';

Map<String, dynamic> _userJson(String id) => {
  'id': id,
  'aud': 'authenticated',
  'created_at': '2026-09-24T00:00:00Z',
  'app_metadata': <String, dynamic>{},
};

/// The SDK reads the expiry from the token itself, so the token is a JWT.
String _token(String id, Duration left) => [
  for (final part in [
    {'alg': 'none'},
    {'sub': id, 'exp': DateTime.now().add(left).millisecondsSinceEpoch ~/ 1000},
  ])
    base64Url.encode(utf8.encode(jsonEncode(part))).replaceAll('=', ''),
  'x',
].join('.');

String _session(String id, {Duration left = const Duration(hours: 1)}) =>
    jsonEncode({
      'access_token': _token(id, left),
      'refresh_token': 'synthetic-refresh',
      'token_type': 'bearer',
      'expires_in': left.inSeconds,
      'user': _userJson(id),
    });

http.Response _json(Object body, {int status = 200}) => http.Response(
  jsonEncode(body),
  status,
  headers: {
    'content-type': 'application/json',
    'x-supabase-api-version': '2024-01-01',
  },
);

http.Response _refused(String code) =>
    _json({'code': code, 'message': 'synthetic refusal'}, status: 403);

Future<http.Response> _noNetwork() async =>
    throw const SocketException('synthetic: no network');

typedef _Answer = Future<http.Response> Function();

class _Rig {
  _Rig._();

  late final SupabaseClient client;
  late final MotionAccountRuntime runtime;
  bool offline = false;

  /// Answers of the server while there is a network.
  _Answer user = () async => _json(_userJson(_alice));
  _Answer refresh = () async => _json(jsonDecode(_session(_alice)) as Object);
  _Answer signIn = () async => _json(jsonDecode(_session(_bob)) as Object);
  _Answer membership = () async => _json({'active': true, 'anyActive': true});
  int userChecks = 0;
  int refreshes = 0;
  final erased = <String>[];
  final opened = <String>[];
  final phases = <MotionIdentityPhase>[];
  DateTime now = DateTime.utc(2026, 12, 24, 6);

  static Future<_Rig> boot({
    Duration left = const Duration(hours: 1),
    Duration identityTimeout = const Duration(seconds: 10),
    Duration outageRecheck = const Duration(seconds: 30),
    MotionMembershipStore? store,
    bool startOffline = false,
    _Answer? firstAnswer,
    MotionLastConfirmationStore? confirmations,
    String? confirmedUserId,
  }) async {
    final rig = _Rig._()..offline = startOffline;
    if (firstAnswer != null) rig.user = firstAnswer;
    rig.client = SupabaseClient(
      'https://motion.example.invalid',
      'public-test-key',
      httpClient: MockClient((request) {
        final path = request.url.path;
        if (path.endsWith('/user')) rig.userChecks++;
        final renews = request.url.queryParameters['grant_type'];
        if (renews == 'refresh_token') rig.refreshes++;
        if (rig.offline) return _noNetwork();
        if (path.endsWith('/user')) return rig.user();
        if (renews == 'refresh_token') return rig.refresh();
        if (path.endsWith('/token')) return rig.signIn();
        if (path.endsWith('/motion-check-membership')) return rig.membership();
        return Future.value(_json({}));
      }),
    );
    // Each test starts the automatic refresh itself; the constructor's own
    // first look must be over before there is a session.
    rig.client.auth.stopAutoRefresh();
    await rig.settle();
    await rig.client.auth.setInitialSession(_session(_alice, left: left));
    rig.runtime = MotionAccountRuntime.forTesting(
      client: rig.client,
      app: MotionApp.ostinato,
      onDeletedAccount: (id) async => rig.erased.add(id),
      identityVerificationTimeout: identityTimeout,
      outageRecheck: outageRecheck,
      lastConfirmation: confirmations == null
          ? null
          : LastConfirmationKeeper(confirmations),
      confirmedUserId: confirmedUserId,
      membershipCache: store == null
          ? null
          : MotionMembershipCache(store: store, clock: () => rig.now),
    );
    rig.runtime.userId.addListener(() {
      final id = rig.runtime.userId.value;
      if (id != null) rig.opened.add(id);
    });
    addTearDown(() async {
      rig.runtime.dispose();
      await rig.client.dispose();
    });
    if (!startOffline && firstAnswer == null) {
      await rig.until(() => rig.runtime.isCurrentSessionVerified);
    }
    rig.runtime.phase.addListener(
      () => rig.phases.add(rig.runtime.phase.value),
    );
    return rig;
  }

  Session? get current => client.auth.currentSession;
  bool get open =>
      runtime.isCurrentSessionVerified &&
      runtime.phase.value == MotionIdentityPhase.verified;

  Future<void> until(bool Function() condition) async {
    final clock = Stopwatch()..start();
    while (!condition()) {
      if (clock.elapsed > const Duration(seconds: 15)) {
        fail('condition not reached in 15 s');
      }
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
  }

  Future<void> settle() =>
      Future<void>.delayed(const Duration(milliseconds: 100));

  /// What the SDK reports when it could not renew the session.
  Future<void> renewalFails() async {
    // ignore: invalid_use_of_internal_member
    client.auth.notifyException(
      AuthRetryableFetchException(message: 'synthetic: no network'),
      StackTrace.current,
    );
    await settle();
  }

  /// The SDK's automatic refresh gives up for this round (about 6 s).
  Future<void> automaticRenewalFails() async {
    final failed = Completer<void>();
    final events = client.auth.onAuthStateChange.listen(
      (_) {},
      onError: (Object error) {
        if (error is AuthRetryableFetchException && !failed.isCompleted) {
          failed.complete();
        }
      },
    );
    client.auth.startAutoRefresh();
    await failed.future.timeout(const Duration(seconds: 20));
    await events.cancel();
    client.auth.stopAutoRefresh();
    await settle();
  }

  void expectClosed() {
    expect(runtime.isCurrentSessionVerified, isFalse);
    expect(runtime.userId.value, isNull);
    expect(runtime.phase.value, isNot(MotionIdentityPhase.verified));
  }
}

class _Lesson extends StatefulWidget {
  const _Lesson();
  @override
  State<_Lesson> createState() => _LessonState();
}

class _LessonState extends State<_Lesson> {
  int bars = 0;
  @override
  Widget build(BuildContext context) => TextButton(
    onPressed: () => setState(() => bars++),
    child: Text('BAR $bars'),
  );
}

/// A lesson is open and has been played for one bar.
Future<_LessonState> _openLesson(WidgetTester tester, _Rig rig) async {
  await tester.pumpWidget(
    MotionIdentityGate(
      runtime: rig.runtime,
      child: const MaterialApp(home: Scaffold(body: _Lesson())),
    ),
  );
  await tester.tap(find.text('BAR 0'));
  await tester.pump();
  expect(find.text('BAR 1'), findsOneWidget);
  return tester.state<_LessonState>(find.byType(_Lesson));
}

class _Kept implements MotionLastConfirmationStore {
  MotionLastConfirmation? record = MotionLastConfirmation(
    userId: _alice,
    confirmedAt: DateTime.now(),
  );
  @override
  Future<MotionLastConfirmation?> read() async => record;
  @override
  Future<void> write(MotionLastConfirmation confirmation) async =>
      record = confirmation;
  @override
  Future<void> clear() async => record = null;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  Future<_Rig> boot(
    WidgetTester tester, {
    Duration left = const Duration(hours: 1),
  }) async => (await tester.runAsync(() => _Rig.boot(left: left)))!;

  group('session about to end, no network, during a lesson', () {
    testWidgets('the lesson stays, and goes on when the network is back', (
      tester,
    ) async {
      final rig = await boot(tester, left: const Duration(seconds: 20));
      final lesson = await _openLesson(tester, rig);
      final ending = rig.current;
      rig.offline = true;
      await tester.runAsync(rig.automaticRenewalFails);
      await tester.pump();
      expect(rig.refreshes, greaterThan(1));
      expect(identical(rig.current, ending), isTrue);
      expect(find.text('Continue as guest'), findsNothing);
      expect(find.text('BAR 1'), findsOneWidget);
      expect(rig.open, isTrue);
      expect(rig.runtime.userId.value, _alice);
      expect(rig.phases, isEmpty); // Nothing told the audio to stop.

      rig.offline = false;
      await tester.runAsync(() async {
        rig.client.auth.startAutoRefresh();
        await rig.until(() => !identical(rig.current, ending) && rig.open);
        rig.client.auth.stopAutoRefresh();
      });
      await tester.pump();
      expect(find.text('BAR 1'), findsOneWidget);
      expect(tester.state<_LessonState>(find.byType(_Lesson)), same(lesson));
      expect(rig.phases, isEmpty);
    });

    testWidgets('a refused renewal closes when the answer arrives', (
      tester,
    ) async {
      final rig = await boot(tester, left: const Duration(seconds: 20));
      await _openLesson(tester, rig);
      rig.offline = true;
      await tester.runAsync(rig.automaticRenewalFails);
      await tester.pump();
      expect(find.text('BAR 1'), findsOneWidget);

      rig
        ..offline = false
        ..refresh = (() async => _json({
          'code': 'refresh_token_not_found',
          'message': 'synthetic refusal',
        }, status: 400));
      await tester.runAsync(() async {
        rig.client.auth.startAutoRefresh();
        await rig.until(() => rig.current == null);
        await rig.settle();
      });
      await tester.pump();
      await tester.pump();
      expect(rig.runtime.phase.value, MotionIdentityPhase.signedOut);
      expect(rig.runtime.userId.value, isNull);
      expect(find.text('BAR 1'), findsNothing);
      expect(rig.erased, isEmpty);
    });
  });

  group('while the network is away', () {
    test('several failed renewals keep the person', () async {
      final rig = await _Rig.boot();
      for (var i = 0; i < 3; i++) {
        await rig.renewalFails();
      }
      expect(rig.open, isTrue);
      expect(rig.userChecks, 1); // Only the check of the start.
      expect(rig.phases, isEmpty);
    });

    test('a person who was never confirmed does not open', () async {
      final rig = await _Rig.boot(startOffline: true);
      await rig.until(
        () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      await rig.renewalFails();
      rig.expectClosed();
      expect(rig.runtime.phase.value, MotionIdentityPhase.unavailable);
      expect(rig.opened, isEmpty);
    });

    test('a refused person does not open again', () async {
      final rig = await _Rig.boot();
      rig.user = () async => _refused('session_not_found');
      await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
      rig.expectClosed();
      rig.offline = true;
      await rig.renewalFails();
      await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
      rig.expectClosed();
      expect(rig.opened, [_alice]);
    });

    test('sign-out and guest choice still close', () async {
      for (final leave in [
        (_Rig rig) => rig.runtime.account.signOut(),
        (_Rig rig) => rig.runtime.continueAsGuest(),
      ]) {
        final rig = await _Rig.boot();
        rig.offline = true;
        await rig.renewalFails();
        await leave(rig).then((_) {}, onError: (Object _) {});
        await rig.settle();
        await rig.renewalFails();
        expect(rig.current, isNull);
        rig.expectClosed();
        expect(rig.runtime.phase.value, MotionIdentityPhase.signedOut);
      }
    });

    test('the offline days of the membership count as before', () async {
      final store = MotionMemoryMembershipStore();
      final rig = await _Rig.boot(
        left: const Duration(seconds: 1), // Past its expiry for the SDK.
        store: store,
      );
      Future<void> verifiedBefore(Duration age) => store.write(
        MotionMembershipRecord(
          userId: _alice,
          app: 'ostinato',
          active: true,
          anyActive: true,
          verifiedAt: rig.now.subtract(age),
        ),
      );
      rig.offline = true;
      await verifiedBefore(const Duration(days: 6, hours: 23));
      final status = await rig.runtime.account.membershipStatus();
      expect(status.active, isTrue);
      expect(status.fromCache, isTrue);
      expect(rig.open, isTrue);

      rig.now = rig.now.add(const Duration(hours: 1));
      await expectLater(
        rig.runtime.account.membershipStatus(),
        throwsA(anything),
      );
      expect(await rig.runtime.account.cachedMembershipStatus(), isNull);
      expect(rig.open, isTrue); // Signed in, without the paid lessons.
    });
  });

  group('a check without an answer', () {
    const soon = Duration(milliseconds: 500);

    /// The renewal succeeds and the network ends right after it.
    Future<Session> renewedThenOffline(_Rig rig) async {
      final before = rig.current;
      rig.user = _noNetwork;
      await rig.client.auth.refreshSession();
      await rig.until(() => rig.open && rig.userChecks == 2);
      expect(identical(rig.current, before), isFalse);
      return rig.current!;
    }

    test('keeps the person with the renewed session and asks again', () async {
      final rig = await _Rig.boot(outageRecheck: soon);
      final renewed = await renewedThenOffline(rig);
      rig.user = () async => _json(_userJson(_alice));
      await rig.until(() => rig.userChecks == 3);
      await rig.settle();
      expect(identical(rig.current, renewed), isTrue);
      expect(rig.open, isTrue);
      expect(rig.phases, isEmpty);
      await Future<void>.delayed(soon * 2);
      expect(rig.userChecks, 3); // Answered: no further questions.
    });

    for (final (what, reply) in [
      ('a server error', _json({'message': 'down'}, status: 503)),
      ('a rate limit', _json({'message': 'later'}, status: 429)),
      ('a request timeout', _json({'message': 'slow'}, status: 408)),
      ('the page of a public Wi-Fi', http.Response('<html>', 403)),
      ('an empty reply', http.Response('', 403)),
    ]) {
      test('$what counts as no answer, and it asks again', () async {
        final rig = await _Rig.boot(outageRecheck: soon);
        rig.user = () async => reply;
        await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
        expect(rig.open, isTrue);
        rig.user = () async => _refused('session_not_found');
        await rig.until(() => rig.userChecks == 3);
        await rig.settle();
        rig.expectClosed();
      });
    }

    test('any other refusal closes', () async {
      final rig = await _Rig.boot();
      rig.user = () async => _refused('user_banned');
      await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
      rig.expectClosed();
    });

    for (final (what, answer, erased) in [
      ('a revoked session', () => _refused('session_not_found'), <String>[]),
      ('a deleted account', () => _refused('user_not_found'), [_alice]),
      ('another person', () => _json(_userJson(_bob)), <String>[]),
    ]) {
      test('$what closes with the next answer', () async {
        final rig = await _Rig.boot(outageRecheck: soon);
        await renewedThenOffline(rig);
        rig.user = () async => answer();
        await rig.until(
          () => rig.runtime.phase.value != MotionIdentityPhase.verified,
        );
        await rig.settle();
        rig.expectClosed();
        expect(rig.erased, erased);
        expect(rig.opened, [_alice]);
      });

      test('$what closes with an answer after the wait', () async {
        final rig = await _Rig.boot(identityTimeout: soon);
        final late = Completer<http.Response>();
        rig.user = () => late.future;
        await expectLater(
          rig.runtime.refreshIdentity(),
          throwsA(isA<TimeoutException>()),
        );
        expect(rig.open, isTrue);
        late.complete(answer());
        await rig.settle();
        rig.expectClosed();
        expect(rig.erased, erased);
        expect(rig.userChecks, 2); // That answer, not a new question.
      });
    }

    test('coming back to the app asks at once', () async {
      final rig = await _Rig.boot();
      await renewedThenOffline(rig);
      rig.user = () async => _refused('session_not_found');
      TestWidgetsFlutterBinding.instance.handleAppLifecycleStateChanged(
        AppLifecycleState.resumed,
      );
      await rig.until(() => rig.userChecks == 3);
      await rig.settle();
      rig.expectClosed();
    });

    test('a session past its expiry waits for its renewal', () async {
      final rig = await _Rig.boot(
        left: const Duration(seconds: 1),
        outageRecheck: const Duration(milliseconds: 50),
      );
      rig.user = _noNetwork;
      await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
      final asked = rig.userChecks;
      await Future<void>.delayed(const Duration(milliseconds: 300));
      expect(rig.userChecks, asked);
      expect(rig.open, isTrue);
    });
  });

  group('another person', () {
    const wait = Duration(milliseconds: 200);

    test(
      'signing in after an outage does not open without an answer',
      () async {
        final rig = await _Rig.boot(outageRecheck: wait);
        rig.user = _noNetwork;
        await rig.renewalFails();
        await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
        expect(rig.open, isTrue);
        await rig.client.auth.signInWithPassword(
          email: 'b@example.invalid',
          password: 'synthetic',
        );
        await rig.until(
          () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
        );
        await Future<void>.delayed(wait * 2);
        rig.expectClosed();
        expect(rig.opened, [_alice]);
      },
    );

    test('is not closed or replaced by a late answer for the first', () async {
      for (final answer in [
        () => _refused('user_not_found'),
        () => _json(_userJson(_alice)),
      ]) {
        final rig = await _Rig.boot(identityTimeout: wait);
        final late = Completer<http.Response>();
        rig.user = () => late.future;
        await expectLater(
          rig.runtime.refreshIdentity(),
          throwsA(isA<TimeoutException>()),
        );
        rig.user = () async => _json(_userJson(_bob));
        await rig.client.auth.signInWithPassword(
          email: 'b@example.invalid',
          password: 'synthetic',
        );
        await rig.until(() => rig.open && rig.runtime.userId.value == _bob);
        late.complete(answer());
        await rig.settle();
        expect(rig.open, isTrue);
        expect(rig.runtime.userId.value, _bob);
        expect(rig.opened, [_alice, _bob]);
        expect(rig.erased, isEmpty);
      }
    });
  });

  // A check that a newer one has overtaken still carries the server's word.
  for (final (what, answer) in [
    ('a revoked session', () => _refused('session_not_found')),
    ('a deleted account', () => _refused('user_not_found')),
    ('another person', () => _json(_userJson(_bob))),
  ]) {
    group('$what, told to an overtaken check', () {
      const wait = Duration(seconds: 1);

      /// Starts a check whose answer waits.
      Future<Completer<http.Response>> ask(_Rig rig) async {
        final waiting = Completer<http.Response>();
        final asked = rig.userChecks;
        rig.user = () => waiting.future;
        unawaited(rig.runtime.refreshIdentity().catchError((Object _) {}));
        await rig.until(() => rig.userChecks == asked + 1);
        return waiting;
      }

      test('closes at once; only a confirmation opens again', () async {
        for (final confirmed in [false, true]) {
          final rig = await _Rig.boot(identityTimeout: wait);
          final first = await ask(rig);
          final second = await ask(rig);
          first.complete(answer());
          await Future<void>.delayed(const Duration(milliseconds: 50));
          rig.expectClosed();
          if (confirmed) second.complete(_json(_userJson(_alice)));
          await Future<void>.delayed(wait * 2);
          expect(rig.open, confirmed);
          expect(rig.erased, isEmpty);
        }
      });

      test('closes after the newer check got no answer', () async {
        final rig = await _Rig.boot(identityTimeout: wait);
        final first = await ask(rig);
        rig.user = _noNetwork;
        await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
        expect(rig.open, isTrue);
        first.complete(answer());
        await rig.settle();
        rig.expectClosed();
        expect(rig.erased, isEmpty);
      });

      test('closes when it comes after its own wait as well', () async {
        final rig = await _Rig.boot(identityTimeout: wait);
        final first = await ask(rig);
        await Future<void>.delayed(wait * 2);
        rig.user = _noNetwork;
        await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
        expect(rig.open, isTrue);
        first.complete(answer());
        await rig.settle();
        rig.expectClosed();
      });

      test('closes a session that was renewed without an answer', () async {
        final rig = await _Rig.boot(identityTimeout: wait);
        final first = await ask(rig);
        rig.user = _noNetwork;
        await rig.client.auth.refreshSession();
        await rig.until(() => rig.open && rig.userChecks == 3);
        first.complete(answer());
        await rig.settle();
        rig.expectClosed();
      });

      test('leaves a renewed session to its own running check', () async {
        for (final confirmed in [false, true]) {
          final rig = await _Rig.boot(identityTimeout: wait);
          final first = await ask(rig);
          final second = Completer<http.Response>();
          rig.user = () => second.future;
          await rig.client.auth.refreshSession();
          await rig.until(() => rig.userChecks == 3);
          first.complete(answer());
          await Future<void>.delayed(const Duration(milliseconds: 50));
          if (confirmed) second.complete(_json(_userJson(_alice)));
          await Future<void>.delayed(wait * 2);
          expect(rig.open, confirmed);
          if (!confirmed) rig.expectClosed();
          if (confirmed) expect(rig.phases, isEmpty);
        }
      });

      test('is not used after a newer confirmation', () async {
        final rig = await _Rig.boot(identityTimeout: wait);
        final first = await ask(rig);
        rig.user = () async => _json(_userJson(_alice));
        await rig.runtime.refreshIdentity();
        first.complete(answer());
        await rig.settle();
        expect(rig.open, isTrue);
      });
    });
  }

  group('a start whose first check gets no answer', () {
    const wait = Duration(seconds: 1);
    Future<http.Response> never() => Completer<http.Response>().future;

    test('opens after one wait, also when the session was swapped', () async {
      final rig = await _Rig.boot(
        identityTimeout: wait,
        firstAnswer: never,
        confirmedUserId: _alice,
      );
      await rig.until(() => rig.userChecks == 1);
      // The SDK's own second restore: an equal session, no event.
      await rig.client.auth.recoverSession(_session(_alice));
      await rig.until(() => rig.open);
      expect(rig.userChecks, 1);
      // The new session still gets its own check.
      rig.user = () async => _refused('session_not_found');
      await rig.until(() => rig.userChecks == 2);
      await rig.settle();
      rig.expectClosed();
    });

    test('a swapped session of somebody else does not open', () async {
      final rig = await _Rig.boot(
        identityTimeout: wait,
        firstAnswer: never,
        confirmedUserId: _alice,
      );
      await rig.until(() => rig.userChecks == 1);
      await rig.client.auth.setInitialSession(_session(_bob));
      await Future<void>.delayed(wait * 3);
      expect(rig.open, isFalse);
      expect(rig.opened, isEmpty);
    });

    // The record on the device can say more than this run knows, for example
    // when it could not be read in time.
    for (final overtaken in [true, false]) {
      test('a late refusal clears the record of an unknown person '
          '(${overtaken ? 'overtaken' : 'after its wait'})', () async {
        final store = _Kept();
        final first = Completer<http.Response>();
        final rig = await _Rig.boot(
          identityTimeout: wait,
          firstAnswer: () => first.future,
          confirmations: store,
        );
        await rig.until(() => rig.userChecks == 1);
        if (overtaken) {
          rig.user = _noNetwork;
          await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
        } else {
          await rig.until(
            () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
          );
        }
        expect(store.record, isNotNull);
        first.complete(_refused('session_not_found'));
        await rig.until(() => store.record == null);
        rig.expectClosed();
      });
    }

    test('a late refusal does not undo a newer confirmation', () async {
      final store = _Kept();
      final first = Completer<http.Response>();
      final rig = await _Rig.boot(
        identityTimeout: wait,
        firstAnswer: () => first.future,
        confirmations: store,
      );
      await rig.until(
        () => rig.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      rig.user = () async => _json(_userJson(_alice));
      await rig.runtime.refreshIdentity();
      first.complete(_refused('session_not_found'));
      await rig.settle();
      expect(rig.open, isTrue);
      expect(store.record, isNotNull);
    });
  });

  test('nothing is asked after dispose', () async {
    final rig = await _Rig.boot(
      outageRecheck: const Duration(milliseconds: 50),
    );
    rig.user = _noNetwork;
    await expectLater(rig.runtime.refreshIdentity(), throwsA(anything));
    final asked = rig.userChecks;
    rig.runtime.dispose();
    await rig.renewalFails();
    await Future<void>.delayed(const Duration(milliseconds: 200));
    expect(rig.userChecks, asked);
  });
}
