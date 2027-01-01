// A start without a network, for a person the server confirmed shortly before
// (O2-116). Every test runs the real start twice or more against a loopback
// server that can stop answering. Synthetic data only.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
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

class _Sessions extends LocalStorage {
  String? record = _session(_alice);
  @override
  Future<void> initialize() async {}
  @override
  Future<bool> hasAccessToken() async => record != null;
  @override
  Future<String?> accessToken() async => record;
  @override
  Future<void> persistSession(String persistSessionString) async =>
      record = persistSessionString;
  @override
  Future<void> removePersistedSession() async => record = null;
}

class _Confirmations implements MotionLastConfirmationStore {
  MotionLastConfirmation? record;
  bool fails = false;
  bool hangs = false;
  bool clearFails = false;
  bool clearHangs = false;
  // The whole app gets no turn for this long, right when the clear begins.
  Duration standstill = Duration.zero;
  Future<void> _reach() async {
    if (hangs) await Completer<void>().future;
    if (fails) throw const FileSystemException('synthetic');
  }

  @override
  Future<MotionLastConfirmation?> read() async {
    await _reach();
    return record;
  }

  @override
  Future<void> write(MotionLastConfirmation confirmation) async {
    await _reach();
    record = confirmation;
  }

  @override
  Future<void> clear() async {
    await _reach();
    if (clearHangs) await Completer<void>().future;
    if (clearFails) throw const FileSystemException('synthetic');
    if (standstill > Duration.zero) {
      sleep(standstill);
      // The storage itself is quick, but answers only in a later turn.
      await Directory.systemTemp.stat();
    }
    record = null;
  }
}

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  late HttpServer server;
  late _Sessions sessions;
  late _Confirmations confirmations;
  late List<String> erased;
  MotionAccountRuntime? runtime;
  var offline = false;
  // What the server says about the person: null confirms.
  String? refusal;
  var owner = _alice;
  // The server answers, but cannot renew a session.
  var renewalDown = false;
  // What the server does with a deletion: its status, or no answer at all
  // (null) after the account is gone. A held one waits for the test.
  int? deletionStatus;
  Completer<void>? deletionHeld;
  // The record on the device at the moment each deletion arrived.
  late List<MotionLastConfirmation?> deletions;
  // Holds the answers to a check of the person.
  Completer<void>? checkHeld;

  void confirmedBefore(Duration age, {String id = _alice}) =>
      confirmations.record = MotionLastConfirmation(
        userId: id,
        confirmedAt: DateTime.now().subtract(age),
      );

  setUp(() async {
    HttpOverrides.global = null;
    sessions = _Sessions();
    confirmations = _Confirmations();
    erased = [];
    offline = false;
    refusal = null;
    owner = _alice;
    renewalDown = false;
    deletionStatus = null;
    deletionHeld = null;
    deletions = [];
    checkHeld = null;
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
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      if (offline) {
        (await request.response.detachSocket(writeHeaders: false)).destroy();
        return;
      }
      await request.drain<void>();
      final path = request.uri.path;
      final response = request.response..headers.contentType = ContentType.json;
      Object? body = false;
      if (path.endsWith('/user') && refusal == null) {
        await checkHeld?.future;
      }
      if (path.endsWith('/motion-delete-account')) {
        deletions.add(confirmations.record);
        await deletionHeld?.future;
        if (deletionStatus case final status?) {
          response
            ..statusCode = status
            ..write(jsonEncode({'error': 'synthetic'}));
          await response.close();
          return;
        }
        // The account is gone, and the network with it.
        offline = true;
        (await response.detachSocket(writeHeaders: false)).destroy();
        return;
      }
      if (path.endsWith('/token') && renewalDown) {
        response.statusCode = 503;
        body = {'message': 'synthetic: down'};
      } else if (path.endsWith('/user') || path.endsWith('/token')) {
        if (refusal case final code?) {
          response
            ..statusCode = path.endsWith('/user') ? 403 : 400
            ..headers.set('x-supabase-api-version', '2024-01-01');
          body = {'code': code, 'message': 'synthetic refusal'};
        } else {
          body = path.endsWith('/user')
              ? _userJson(owner)
              : jsonDecode(_session(_alice));
        }
      }
      response.write(jsonEncode(body));
      await response.close();
    });
  });

  Future<void> stop() async {
    if (runtime == null) return;
    runtime?.dispose();
    runtime = null;
    await Supabase.instance.dispose();
  }

  tearDown(() async {
    await stop();
    await server.close(force: true);
  });

  Future<MotionAccountRuntime> start({bool keeps = true}) async {
    await stop();
    return runtime = await MotionAccountRuntime.initialize(
      url: 'http://127.0.0.1:${server.port}',
      publishableKey: 'public-test-key',
      app: MotionApp.ostinato,
      emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
      onDeletedAccount: (id) async => erased.add(id),
      localAccountIds: () async => const <String>[],
      sessionStorage: sessions,
      lastConfirmationStore: keeps ? confirmations : null,
    );
  }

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
      Future<void>.delayed(const Duration(milliseconds: 250));

  Future<void> opens() async {
    final r = await start();
    await until(() => r.isCurrentSessionVerified);
    expect(r.userId.value, _alice);
    expect(r.phase.value, MotionIdentityPhase.verified);
  }

  Future<void> staysClosed({bool keeps = true}) async {
    final r = await start(keeps: keeps);
    await until(() => r.phase.value == MotionIdentityPhase.unavailable);
    await settle();
    expect(r.isCurrentSessionVerified, isFalse);
    expect(r.userId.value, isNull);
    expect(r.phase.value, MotionIdentityPhase.unavailable);
  }

  test('opens for the person who was confirmed in the run before', () async {
    await opens();
    await until(() => confirmations.record != null);
    offline = true;
    await opens();
    expect(erased, isEmpty);
  });

  test('opens with a session past its expiry, and renews it later', () async {
    confirmedBefore(const Duration(days: 1));
    sessions.record = _session(_alice, left: const Duration(hours: -2));
    offline = true;
    await opens();
    final before = confirmations.record!.confirmedAt;
    offline = false;
    final auth = Supabase.instance.client.auth..startAutoRefresh();
    await until(() => auth.currentSession?.isExpired == false);
    await until(() => confirmations.record!.confirmedAt.isAfter(before));
    expect(runtime!.isCurrentSessionVerified, isTrue);
  });

  test('an expired token is no refusal while it cannot be renewed', () async {
    confirmedBefore(const Duration(days: 1));
    sessions.record = _session(_alice, left: const Duration(hours: -2));
    refusal = 'bad_jwt';
    renewalDown = true;
    await opens();
    await settle();
    expect(runtime!.isCurrentSessionVerified, isTrue);
    expect(confirmations.record, isNotNull);
  });

  test('a token refused before its expiry closes', () async {
    confirmedBefore(const Duration(days: 1));
    refusal = 'bad_jwt';
    await staysClosed();
    await until(() => confirmations.record == null);
  });

  test('without a network nothing is renewed in the record', () async {
    confirmedBefore(const Duration(days: 3));
    final before = confirmations.record!.confirmedAt;
    offline = true;
    await opens();
    await settle();
    expect(confirmations.record!.confirmedAt, before);
  });

  test('a host that keeps nothing starts closed, as before', () async {
    confirmedBefore(Duration.zero);
    offline = true;
    await staysClosed(keeps: false);
  });

  for (final (what, prepare) in <(String, void Function())>[
    ('nobody was confirmed', () {}),
    (
      'the seven days are over',
      () => confirmedBefore(motionOfflineStartLimit + const Duration(hours: 1)),
    ),
    (
      'the clock was set back',
      () => confirmedBefore(const Duration(hours: -1)),
    ),
    (
      'somebody else was confirmed',
      () => confirmedBefore(Duration.zero, id: _bob),
    ),
    (
      'the record cannot be read',
      () {
        confirmedBefore(Duration.zero);
        confirmations.fails = true;
      },
    ),
    (
      'the record never comes',
      () {
        confirmedBefore(Duration.zero);
        confirmations.hangs = true;
      },
    ),
  ]) {
    test('stays closed when $what', () async {
      prepare();
      offline = true;
      await staysClosed();
    });
  }

  for (final code in ['session_not_found', 'user_banned']) {
    test('a refusal ($code) closes, also for the next start', () async {
      confirmedBefore(const Duration(hours: 1));
      refusal = code;
      await staysClosed();
      await until(() => confirmations.record == null);
      offline = true;
      await staysClosed();
    });
  }

  test('the answer for another person closes, also next time', () async {
    confirmedBefore(const Duration(hours: 1));
    owner = _bob;
    await staysClosed();
    await until(() => confirmations.record == null);
  });

  test('a refusal after an offline start closes at once', () async {
    confirmedBefore(const Duration(hours: 1));
    offline = true;
    await opens();
    offline = false;
    refusal = 'session_not_found';
    await expectLater(runtime!.refreshIdentity(), throwsA(anything));
    expect(runtime!.isCurrentSessionVerified, isFalse);
    await until(() => confirmations.record == null);
  });

  test('a deleted account is erased when the server says so', () async {
    confirmedBefore(const Duration(hours: 1));
    offline = true;
    await opens();
    offline = false;
    refusal = 'user_not_found';
    await runtime!.refreshIdentity();
    expect(erased, [_alice]);
    await until(() => confirmations.record == null);
  });

  for (final (what, leave) in <(String, Future<void> Function())>[
    ('sign-out', () => runtime!.account.signOut()),
    ('the guest choice', () => runtime!.continueAsGuest()),
  ]) {
    test('$what without a network forgets the person', () async {
      confirmedBefore(const Duration(hours: 1));
      offline = true;
      await opens();
      final kept = sessions.record;
      await leave().then((_) {}, onError: (Object _) {});
      await until(() => confirmations.record == null);
      // Even if the session came back, for example from an old copy.
      await stop();
      sessions.record = kept;
      await staysClosed();
    });
  }

  group('a deletion', () {
    // The stored session as it stays behind when the app is simply closed.
    Future<void> nextStartWithoutNetworkIsClosed() async {
      final kept = sessions.record;
      expect(kept, isNotNull);
      await stop();
      sessions.record = kept;
      offline = true;
      await staysClosed();
    }

    Future<void> confirmedOnline() async {
      await opens();
      await until(() => confirmations.record != null);
    }

    test('whose answer is lost does not open the account again', () async {
      await confirmedOnline();
      await expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<MotionOperationUnknown>()),
      );
      expect(deletions, [null], reason: 'cleared before the request left');
      await nextStartWithoutNetworkIsClosed();
      expect(erased, isEmpty, reason: 'nobody confirmed the deletion');
    });

    test('is on the way when the app is closed', () async {
      await confirmedOnline();
      deletionHeld = Completer<void>();
      runtime!.account.deleteCommonAccount().ignore();
      await until(() => deletions.isNotEmpty);
      await nextStartWithoutNetworkIsClosed();
      deletionHeld!.complete();
    });

    test('is not undone by a check that began before it', () async {
      await confirmedOnline();
      checkHeld = Completer<void>();
      deletionHeld = Completer<void>();
      final deletion = expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<MotionOperationUnknown>()),
      );
      await until(() => deletions.isNotEmpty);
      checkHeld!.complete();
      await settle();
      expect(confirmations.record, isNull);
      deletionHeld!.complete();
      await deletion;
      // Not by a later one either: the server may still be at work.
      offline = false;
      await runtime!.refreshIdentity();
      await settle();
      await nextStartWithoutNetworkIsClosed();
    });

    test('is sent when the record can only be overwritten', () async {
      await confirmedOnline();
      confirmations.clearFails = true;
      await expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<MotionOperationUnknown>()),
      );
      expect(deletions.single?.userId, isEmpty, reason: 'nobody\'s record');
      await nextStartWithoutNetworkIsClosed();
    });

    test('is sent after the app stood still during the clear', () async {
      await confirmedOnline();
      confirmations.standstill = const Duration(milliseconds: 5500);
      await expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<MotionOperationUnknown>()),
      );
      expect(deletions, [null], reason: 'cleared, then sent');
      await nextStartWithoutNetworkIsClosed();
    });

    for (final (what, breakStore) in <(String, void Function())>[
      ('fails', () => confirmations.fails = true),
      ('hangs', () => confirmations.clearHangs = true),
    ]) {
      test('is not sent while the store $what', () async {
        await confirmedOnline();
        breakStore();
        await expectLater(
          runtime!.account.deleteCommonAccount(),
          throwsA(isA<StateError>()),
        );
        expect(deletions, isEmpty);
        await until(() => runtime!.isCurrentSessionVerified);
        expect(erased, isEmpty);
        if (confirmations.clearHangs) return; // Until the next start.
        // Nothing was sent, so the next answer confirms the person again.
        confirmations
          ..fails = false
          ..record = null;
        await runtime!.refreshIdentity();
        await until(() => confirmations.record != null);
      });
    }

    for (final status in [401, 408, 500]) {
      test('answered with $status may have happened', () async {
        await confirmedOnline();
        deletionStatus = status;
        await expectLater(
          runtime!.account.deleteCommonAccount(),
          throwsA(anything),
        );
        expect(deletions, [null]);
        await runtime!.refreshIdentity();
        await settle();
        await nextStartWithoutNetworkIsClosed();
      });
    }

    test('that the server refuses costs only the offline start', () async {
      await confirmedOnline();
      deletionStatus = 429;
      await expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<StateError>()),
      );
      expect(deletions, [null]);
      await until(() => runtime!.isCurrentSessionVerified);
      expect(sessions.record, isNotNull);
      expect(erased, isEmpty);
      // The next answer of the server confirms the person again.
      await runtime!.refreshIdentity();
      await until(() => confirmations.record != null);
      offline = true;
      await opens();
    });

    test('refused after a lost one keeps the start closed', () async {
      await confirmedOnline();
      await expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<MotionOperationUnknown>()),
      );
      offline = false;
      deletionStatus = 429;
      await expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<StateError>()),
      );
      await runtime!.refreshIdentity();
      await settle();
      await nextStartWithoutNetworkIsClosed();
    });

    test('that fails before it is sent keeps the record', () async {
      await confirmedOnline();
      offline = true;
      await expectLater(
        runtime!.account.deleteCommonAccount(),
        throwsA(isA<MotionOperationUnknown>()),
      );
      expect(deletions, isEmpty);
      await opens();
    });
  });

  testWidgets('the gate shows the app, not the choice of retry and guest', (
    tester,
  ) async {
    confirmedBefore(const Duration(hours: 1));
    offline = true;
    final r = (await tester.runAsync(start))!;
    await tester.pumpWidget(
      MotionIdentityGate(
        runtime: r,
        child: const MaterialApp(home: Text('LESSON')),
      ),
    );
    await tester.runAsync(() => until(() => r.isCurrentSessionVerified));
    await tester.pump();
    await tester.pump();
    expect(find.text('LESSON'), findsOneWidget);
    expect(find.text('Continue as guest'), findsNothing);
    await tester.pumpWidget(const SizedBox());
    await tester.runAsync(stop);
  });

  test('a renewal that failed before the start is no refusal', () async {
    // The stream then replays that error, not the event with the session.
    final client = SupabaseClient(
      'http://127.0.0.1:${server.port}',
      'public-test-key',
      authOptions: const AuthClientOptions(autoRefreshToken: false),
    );
    offline = true;
    await client.auth.setInitialSession(sessions.record!);
    // ignore: invalid_use_of_internal_member
    client.auth.notifyException(
      AuthRetryableFetchException(message: 'synthetic: no network'),
    );
    final r = MotionAccountRuntime.forTesting(
      client: client,
      app: MotionApp.ostinato,
      onDeletedAccount: (_) async {},
      confirmedUserId: _alice,
    );
    await until(() => r.isCurrentSessionVerified);
    expect(r.userId.value, _alice);
    r.dispose();
    await client.dispose();
  });

  test('a start without an answer keeps the record', () async {
    // Too old for today, but nobody refused the person.
    confirmedBefore(motionOfflineStartLimit + const Duration(hours: 1));
    offline = true;
    await staysClosed();
    expect(confirmations.record, isNotNull);
  });

  test('writes and clears of a slow store keep their order', () async {
    final store = _Slow();
    LastConfirmationKeeper(store)
      ..confirmed(_alice)
      ..forget();
    await until(() => store.done.length == 2);
    expect(store.done, ['write', 'clear']);
    expect(store.record, isNull);
  });

  test('a clear that failed is tried once more', () async {
    confirmedBefore(Duration.zero);
    final store = _FailsOnce()..record = confirmations.record;
    LastConfirmationKeeper(store).forget();
    await until(() => store.record == null);
  });

  test('a damaged record is no record', () {
    final good = MotionLastConfirmation(
      userId: _alice,
      confirmedAt: DateTime.utc(2026, 12, 26),
    ).toJson();
    expect(MotionLastConfirmation.fromJson(good)?.userId, _alice);
    for (final bad in <Object?>[
      null,
      'text',
      {...good, 'userId': ''},
      {...good, 'userId': 7},
      {...good, 'confirmedAt': 'yesterday'},
      {...good, 'confirmedAt': 0},
    ]) {
      expect(MotionLastConfirmation.fromJson(bad), isNull);
    }
  });
}

class _FailsOnce extends _Confirmations {
  var _failed = false;
  @override
  Future<void> clear() async {
    if (_failed) return super.clear();
    _failed = true;
    throw const FileSystemException('synthetic');
  }
}

class _Slow extends _Confirmations {
  final done = <String>[];
  @override
  Future<void> write(MotionLastConfirmation confirmation) async {
    await Future<void>.delayed(const Duration(milliseconds: 50));
    record = confirmation;
    done.add('write');
  }

  @override
  Future<void> clear() async {
    record = null;
    done.add('clear');
  }
}
