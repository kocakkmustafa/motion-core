// OST-083: opt-in membership answer cache of MotionAccountClient.
//
// Contract pinned here:
//   * WITHOUT a cache the client behaves exactly as before (every read asks);
//   * WITH a cache one server answer serves reads for 10 minutes (so a user
//     polling every minute costs at most 6 requests an hour), concurrent reads
//     share one request, and the answer is bound to the account and the app;
//   * an error is never cached; an answer that started before an invalidation
//     never lands in the cache; a refresh always asks the server;
//   * DEN-KT-03: the last server-verified ACTIVE answer keeps paid content
//     open for 7 days when the server cannot be reached (cold start offline),
//     never longer, never for another account, never after a definite denial;
//     a server "no membership" answer locks at the NEXT start, never mid-lesson.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:motion_entitlements/motion_entitlements.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-0000000000a1';
const _bob = '00000000-0000-4000-8000-0000000000b2';

String _session(String userId, {String token = 'alice-token'}) => jsonEncode({
  'access_token': token,
  'token_type': 'bearer',
  'user': {
    'id': userId,
    'aud': 'authenticated',
    'created_at': '2026-09-24T00:00:00Z',
    'app_metadata': <String, dynamic>{},
  },
});

http.Response _json(Object body, {int status = 200}) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json'},
);

http.Response _answer({required bool active, bool? anyActive}) => _json({
  'active': active,
  'anyActive': anyActive ?? active,
  'motionPlusTrialAvailable': false,
});

/// The membership endpoint: counts requests, answers what the test scripts.
class _Server {
  var _calls = 0;
  int get calls => _calls;
  Future<http.Response> Function(int index) respond = (_) async =>
      _answer(active: true);

  Future<http.Response> handle(http.Request request) async {
    if (request.url.path.endsWith('/motion-check-membership')) {
      return respond(_calls++);
    }
    return _json(<String, dynamic>{});
  }
}

/// A store whose reads/writes can be made to fail.
class _FlakyStore implements MotionMembershipStore {
  _FlakyStore({this.failRead = false, this.failWrite = false});

  final bool failRead;
  final bool failWrite;
  MotionMembershipRecord? record;

  @override
  Future<MotionMembershipRecord?> read() async {
    if (failRead) throw StateError('store read failed');
    return record;
  }

  @override
  Future<void> write(MotionMembershipRecord value) async {
    if (failWrite) throw StateError('store write failed');
    record = value;
  }

  @override
  Future<void> clear() async => record = null;
}

/// A store whose first read waits until the test lets it go.
class _GatedStore implements MotionMembershipStore {
  final _gate = Completer<void>();
  MotionMembershipRecord? record;

  void release() => _gate.complete();

  @override
  Future<MotionMembershipRecord?> read() async {
    await _gate.future;
    return record;
  }

  @override
  Future<void> write(MotionMembershipRecord value) async => record = value;

  @override
  Future<void> clear() async => record = null;
}

/// Records which membership calls the Core page and gate make; answers are
/// scripted (the cache logic itself is tested above with a real client).
class _FlowAccount extends MotionAccountClient {
  _FlowAccount(SupabaseClient client)
    : super(
        supabase: client,
        app: MotionApp.ostinato,
        emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
      );

  final events = <String>[];
  var activeNow = false;

  @override
  Future<MotionMembershipStatus> membershipStatus() async {
    events.add('status');
    return MotionMembershipStatus(active: activeNow, anyActive: activeNow);
  }

  @override
  Future<MotionMembershipStatus> refreshMembershipStatus() async {
    events.add('refresh');
    return MotionMembershipStatus(active: activeNow, anyActive: activeNow);
  }

  @override
  void invalidateMembershipCache() => events.add('invalidate');

  @override
  Future<MotionAgeStatus> ageStatus() async => const MotionAgeStatus(
    declaration: MotionAgeDeclaration(
      birthYear: 1990,
      birthMonth: 1,
      countryCode: 'TR',
      policyVersion: MotionAgePolicy.version,
    ),
    consent: MotionParentalConsent.none,
  );
}

class _PageStore implements PurchaseAdapter {
  final changes = StreamController<StorePurchaseUpdate>.broadcast(sync: true);
  StoreProductRef? purchased;

  @override
  Stream<StorePurchaseUpdate> get updates => changes.stream;

  @override
  Future<List<StoreProductRef>> fetchProducts(List<String> productIds) async =>
      const [_offer];

  @override
  Future<void> startPurchase(StoreProductRef offer) async => purchased = offer;

  @override
  Future<void> restore() async {}

  @override
  Future<void> complete(StorePurchaseUpdate update) async {}
}

class _GrantServer implements ServerAdapter {
  @override
  Future<EntitlementStatus?> verify(StorePurchaseEvidence evidence) async =>
      EntitlementStatus(
        state: PurchaseState.entitled,
        userId: _alice,
        appId: 'ostinato',
        productId: evidence.productId,
        expiresAt: DateTime.now().toUtc().add(const Duration(days: 1)),
        lastVerifiedAt: DateTime.now().toUtc(),
        source: EntitlementSource.server,
      );
}

const _offer = StoreProductRef(
  productId: 'ostinato_individual',
  platform: StorePlatform.android,
  planId: 'monthly',
  localizedPrice: '\$9.90',
);

Future<_FlowAccount> _flowAccount() async {
  final client = SupabaseClient(
    'https://motion.example.invalid',
    'public-test-key',
    authOptions: const AuthClientOptions(autoRefreshToken: false),
  );
  await client.auth.setInitialSession(_session(_alice));
  return _FlowAccount(client);
}

/// A store that never answers (a locked keychain, a stuck disk).
class _HangingStore implements MotionMembershipStore {
  _HangingStore({this.hangRead = false, this.hangWrite = false});

  final bool hangRead;
  final bool hangWrite;

  @override
  Future<MotionMembershipRecord?> read() =>
      hangRead ? Completer<MotionMembershipRecord?>().future : Future.value();

  @override
  Future<void> write(MotionMembershipRecord record) =>
      hangWrite ? Completer<void>().future : Future.value();

  @override
  Future<void> clear() async {}
}

/// A host that only overrides the plain read (no cache at all).
class _PlainAccount extends MotionAccountClient {
  _PlainAccount(SupabaseClient client)
    : super(
        supabase: client,
        app: MotionApp.ostinato,
        emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
      );

  var reads = 0;
  var activeNow = true;

  @override
  Future<MotionMembershipStatus> membershipStatus() async {
    reads++;
    return MotionMembershipStatus(active: activeNow, anyActive: activeNow);
  }

  @override
  Future<MotionAgeStatus> ageStatus() async => const MotionAgeStatus(
    declaration: MotionAgeDeclaration(
      birthYear: 1990,
      birthMonth: 1,
      countryCode: 'TR',
      policyVersion: MotionAgePolicy.version,
    ),
    consent: MotionParentalConsent.none,
  );
}

Future<_PlainAccount> _plainAccount() async {
  final client = SupabaseClient(
    'https://motion.example.invalid',
    'public-test-key',
    authOptions: const AuthClientOptions(autoRefreshToken: false),
    httpClient: MockClient((_) async => http.Response('', 500)),
  );
  await client.auth.setInitialSession(_session(_alice));
  return _PlainAccount(client);
}

class _Rig {
  _Rig({
    MotionMembershipStore? store,
    this.withCache = true,
    Duration? storeTimeout,
  }) {
    cache = MotionMembershipCache(
      clock: () => now,
      store: store ?? MotionMemoryMembershipStore(),
      storeTimeout: storeTimeout ?? const Duration(seconds: 2),
    );
    client = SupabaseClient(
      'https://motion.example.invalid',
      'public-test-key',
      authOptions: const AuthClientOptions(autoRefreshToken: false),
      httpClient: MockClient(server.handle),
    );
    addTearDown(client.dispose);
    account = MotionAccountClient(
      supabase: client,
      app: MotionApp.ostinato,
      emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
      membershipCache: withCache ? cache : null,
    );
  }

  final bool withCache;
  final server = _Server();
  var now = DateTime.utc(2026, 12, 2, 12);
  late final MotionMembershipCache cache;
  late final SupabaseClient client;
  late final MotionAccountClient account;

  Future<void> signIn([String user = _alice, String token = 'alice-token']) =>
      client.auth.setInitialSession(_session(user, token: token));

  void later(Duration by) => now = now.add(by);
}

MotionMembershipRecord _record({
  String user = _alice,
  bool active = true,
  required DateTime at,
}) => MotionMembershipRecord(
  userId: user,
  app: 'ostinato',
  active: active,
  anyActive: active,
  verifiedAt: at,
);

void main() {
  group('without a cache (default)', () {
    test('every read asks the server, exactly as before', () async {
      final rig = _Rig(withCache: false);
      await rig.signIn();
      expect((await rig.account.membershipStatus()).active, isTrue);
      expect((await rig.account.membershipStatus()).active, isTrue);
      expect(rig.server.calls, 2);
      expect((await rig.account.membershipStatus()).fromCache, isFalse);
      expect(await rig.account.cachedMembershipStatus(), isNull);
      // The additive calls are harmless without a cache.
      rig.account.invalidateMembershipCache();
      expect((await rig.account.refreshMembershipStatus()).active, isTrue);
      expect(rig.server.calls, 4);
    });

    test(
      'an outage is still an error: no offline grace without a cache',
      () async {
        final rig = _Rig(withCache: false);
        await rig.signIn();
        rig.server.respond = (_) async =>
            throw http.ClientException('network is down');
        await expectLater(
          rig.account.membershipStatus(),
          throwsA(isA<FunctionException>()),
        );
      },
    );
  });

  group('cache (in memory)', () {
    test(
      'one round trip serves reads for 10 minutes, then the server is asked again',
      () async {
        final rig = _Rig();
        await rig.signIn();
        final first = await rig.account.membershipStatus();
        expect(first.active, isTrue);
        expect(first.fromCache, isFalse);
        expect(first.verifiedAt, rig.now);
        expect(rig.server.calls, 1);

        rig.later(const Duration(minutes: 9, seconds: 59));
        final cached = await rig.account.membershipStatus();
        expect(cached.active, isTrue);
        expect(cached.anyActive, isTrue);
        expect(cached.fromCache, isTrue);
        expect(rig.server.calls, 1, reason: 'still inside the 10 minutes');

        rig.later(const Duration(seconds: 1));
        await rig.account.membershipStatus();
        expect(rig.server.calls, 2, reason: 'exactly 10 minutes: ask again');
      },
    );

    test('hasActiveMembership uses the same cache', () async {
      final rig = _Rig();
      await rig.signIn();
      expect(await rig.account.hasActiveMembership(), isTrue);
      expect(await rig.account.hasActiveMembership(), isTrue);
      expect(rig.server.calls, 1);
    });

    test(
      'a user polling every minute costs at most 6 requests an hour',
      () async {
        final rig = _Rig();
        await rig.signIn();
        for (var minute = 0; minute < 60; minute++) {
          await rig.account.membershipStatus();
          rig.later(const Duration(minutes: 1));
        }
        expect(rig.server.calls, lessThanOrEqualTo(6));
        expect(rig.server.calls, 6);
      },
    );

    test('concurrent reads share one round trip', () async {
      final rig = _Rig();
      await rig.signIn();
      final gate = Completer<http.Response>();
      rig.server.respond = (_) => gate.future;
      final reads = [
        rig.account.membershipStatus(),
        rig.account.membershipStatus(),
        rig.account.hasActiveMembership(),
      ];
      gate.complete(_answer(active: true));
      await Future.wait<Object>(reads);
      expect(rig.server.calls, 1);
    });

    test(
      'refreshMembershipStatus always asks the server and replaces the cached answer',
      () async {
        final rig = _Rig();
        await rig.signIn();
        rig.server.respond = (_) async => _answer(active: false);
        expect((await rig.account.membershipStatus()).active, isFalse);
        // The purchase was verified: the answer changed on the server.
        rig.server.respond = (_) async => _answer(active: true);
        final refreshed = await rig.account.refreshMembershipStatus();
        expect(refreshed.active, isTrue);
        expect(refreshed.fromCache, isFalse);
        expect(rig.server.calls, 2);
        final next = await rig.account.membershipStatus();
        expect(
          next.active,
          isTrue,
          reason: 'the refresh replaced the stale "no"',
        );
        expect(rig.server.calls, 2);
      },
    );

    test(
      'invalidateMembershipCache makes the next read ask the server',
      () async {
        final rig = _Rig();
        await rig.signIn();
        await rig.account.membershipStatus();
        rig.account.invalidateMembershipCache();
        await rig.account.membershipStatus();
        expect(rig.server.calls, 2);
        await rig.account.membershipStatus();
        expect(
          rig.server.calls,
          2,
          reason: 'and the new answer is cached again',
        );
      },
    );

    test(
      'an answer that started before an invalidation never lands in the cache',
      () async {
        final rig = _Rig();
        await rig.signIn();
        final gate = Completer<http.Response>();
        rig.server.respond = (_) => gate.future;
        final slow = rig.account.membershipStatus();
        await Future<void>.delayed(Duration.zero);
        rig.account.invalidateMembershipCache(); // e.g. a purchase was verified
        gate.complete(
          _answer(active: false),
        ); // the pre-purchase "no" arrives late
        expect((await slow).active, isFalse);
        rig.server.respond = (_) async => _answer(active: true);
        final next = await rig.account.membershipStatus();
        expect(next.active, isTrue, reason: 'the stale "no" was not cached');
        expect(rig.server.calls, 2);
      },
    );

    test(
      'a different account never sees the previous account\'s answer',
      () async {
        final rig = _Rig();
        await rig.signIn(_alice, 'alice-token');
        expect((await rig.account.membershipStatus()).active, isTrue);
        rig.server.respond = (_) async => _answer(active: false);
        await rig.signIn(_bob, 'bob-token');
        final bob = await rig.account.membershipStatus();
        expect(bob.active, isFalse, reason: 'Alice\'s "active" is not Bob\'s');
        expect(rig.server.calls, 2);
        expect(await rig.account.cachedMembershipStatus(), isNotNull);
        expect((await rig.account.cachedMembershipStatus())!.active, isFalse);
      },
    );

    test('a signed-out client serves nothing from the cache', () async {
      final rig = _Rig();
      await rig.signIn();
      await rig.account.membershipStatus();
      await rig.client.auth.signOut(scope: SignOutScope.local);
      await expectLater(
        rig.account.membershipStatus(),
        throwsA(isA<AuthException>()),
      );
      expect(await rig.account.cachedMembershipStatus(), isNull);
      expect(rig.server.calls, 1);
    });

    test('an error is never cached', () async {
      final rig = _Rig();
      await rig.signIn();
      rig.server.respond = (_) async =>
          _json({'error': 'store_unavailable'}, status: 503);
      await expectLater(
        rig.account.membershipStatus(),
        throwsA(isA<FunctionException>()),
      );
      rig.server.respond = (_) async => _json({'unexpected': true});
      await expectLater(rig.account.membershipStatus(), throwsStateError);
      rig.server.respond = (_) async => _answer(active: true);
      final ok = await rig.account.membershipStatus();
      expect(ok.active, isTrue);
      expect(ok.fromCache, isFalse);
      expect(rig.server.calls, 3, reason: 'each failure asked again');
    });
  });

  group('offline grace and cold start (DEN-KT-03)', () {
    test(
      'cold start offline: the last verified active answer opens paid content',
      () async {
        final store = MotionMemoryMembershipStore();
        final rig = _Rig(store: store);
        await store.write(
          _record(at: rig.now.subtract(const Duration(days: 3))),
        );
        await rig.signIn();
        rig.server.respond = (_) async =>
            throw http.ClientException('network is down');
        final status = await rig.account.membershipStatus();
        expect(status.active, isTrue);
        expect(status.fromCache, isTrue);
        expect(status.verifiedAt, rig.now.subtract(const Duration(days: 3)));
        expect(rig.server.calls, 1, reason: 'it did try the server first');
      },
    );

    test('a server outage (503) gets the same grace', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(store: store);
      await store.write(_record(at: rig.now.subtract(const Duration(days: 1))));
      await rig.signIn();
      rig.server.respond = (_) async =>
          _json({'error': 'membership_unavailable'}, status: 503);
      expect((await rig.account.membershipStatus()).active, isTrue);
    });

    test(
      'cachedMembershipStatus answers at once, with no network call',
      () async {
        final store = MotionMemoryMembershipStore();
        final rig = _Rig(store: store);
        await store.write(
          _record(at: rig.now.subtract(const Duration(hours: 5))),
        );
        await rig.signIn();
        final cached = await rig.account.cachedMembershipStatus();
        expect(cached, isNotNull);
        expect(cached!.active, isTrue);
        expect(cached.fromCache, isTrue);
        expect(rig.server.calls, 0);
      },
    );

    test('the grace is exactly 7 days', () async {
      for (final (age, grants) in [
        (const Duration(days: 6, hours: 23, minutes: 59), true),
        (const Duration(days: 7), false),
        (const Duration(days: 30), false),
      ]) {
        final store = MotionMemoryMembershipStore();
        final rig = _Rig(store: store);
        await store.write(_record(at: rig.now.subtract(age)));
        await rig.signIn();
        rig.server.respond = (_) async =>
            throw http.ClientException('network is down');
        if (grants) {
          expect(
            (await rig.account.membershipStatus()).active,
            isTrue,
            reason: '$age',
          );
          expect(await rig.account.cachedMembershipStatus(), isNotNull);
        } else {
          await expectLater(
            rig.account.membershipStatus(),
            throwsA(anything),
            reason: '$age',
          );
          expect(await rig.account.cachedMembershipStatus(), isNull);
        }
      }
    });

    test('a device clock moved back never stretches the grace', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(store: store);
      // "Verified" in the future of the device clock: not plausible evidence.
      await store.write(_record(at: rig.now.add(const Duration(days: 2))));
      await rig.signIn();
      rig.server.respond = (_) async =>
          throw http.ClientException('network is down');
      await expectLater(
        rig.account.membershipStatus(),
        throwsA(isA<FunctionException>()),
      );
      expect(await rig.account.cachedMembershipStatus(), isNull);
    });

    test('an inactive answer is never extended offline', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(store: store);
      await store.write(
        _record(active: false, at: rig.now.subtract(const Duration(hours: 1))),
      );
      await rig.signIn();
      rig.server.respond = (_) async =>
          throw http.ClientException('network is down');
      await expectLater(
        rig.account.membershipStatus(),
        throwsA(isA<FunctionException>()),
      );
    });

    test(
      'a definite server denial (401/403) is not softened by the grace',
      () async {
        for (final status in [401, 403]) {
          final store = MotionMemoryMembershipStore();
          final rig = _Rig(store: store);
          await store.write(
            _record(at: rig.now.subtract(const Duration(days: 1))),
          );
          await rig.signIn();
          rig.server.respond = (_) async =>
              _json({'error': 'unauthorized'}, status: status);
          await expectLater(
            rig.account.membershipStatus(),
            throwsA(anything),
            reason: 'HTTP $status',
          );
        }
      },
    );

    test('a stored record of another account grants nothing', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(store: store);
      await store.write(_record(user: _alice, at: rig.now));
      await rig.signIn(_bob, 'bob-token');
      rig.server.respond = (_) async =>
          throw http.ClientException('network is down');
      await expectLater(
        rig.account.membershipStatus(),
        throwsA(isA<FunctionException>()),
      );
      expect(await rig.account.cachedMembershipStatus(), isNull);
    });

    test('a stored record of another app grants nothing', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(store: store);
      await store.write(
        MotionMembershipRecord(
          userId: _alice,
          app: 'gravita',
          active: true,
          anyActive: true,
          verifiedAt: rig.now,
        ),
      );
      await rig.signIn();
      rig.server.respond = (_) async =>
          throw http.ClientException('network is down');
      await expectLater(
        rig.account.membershipStatus(),
        throwsA(isA<FunctionException>()),
      );
    });

    test(
      'a server "no membership" locks at the next start, never mid-lesson',
      () async {
        final store = MotionMemoryMembershipStore();
        final rig = _Rig(store: store);
        await store.write(
          _record(at: rig.now.subtract(const Duration(days: 2))),
        );
        await rig.signIn();
        // Lesson start while offline: the grace opens it.
        rig.server.respond = (_) async =>
            throw http.ClientException('network is down');
        final atLessonStart = await rig.account.membershipStatus();
        expect(atLessonStart.active, isTrue);
        // The background verification reaches the server: no membership.
        rig.server.respond = (_) async => _answer(active: false);
        final background = await rig.account.refreshMembershipStatus();
        expect(background.active, isFalse);
        // The decision taken at lesson start is a value: nothing is revoked in
        // flight, and no exception reaches the running lesson.
        expect(atLessonStart.active, isTrue);
        // The next lesson start sees the lock, without another round trip.
        final callsBefore = rig.server.calls;
        final nextStart = await rig.account.membershipStatus();
        expect(nextStart.active, isFalse);
        expect(rig.server.calls, callsBefore);
      },
    );

    test(
      'a record persists across a cold start and serves a fresh one without a round trip',
      () async {
        final store = MotionMemoryMembershipStore();
        final first = _Rig(store: store);
        await first.signIn();
        await first.account.membershipStatus();
        expect(first.server.calls, 1);
        // A new process: new client, new cache object, same device storage.
        final second = _Rig(store: store);
        second.now = first.now.add(const Duration(minutes: 4));
        await second.signIn();
        final status = await second.account.membershipStatus();
        expect(status.active, isTrue);
        expect(status.fromCache, isTrue);
        expect(second.server.calls, 0, reason: 'verified 4 minutes ago');
        // Past the 10 minutes the new process asks.
        second.later(const Duration(minutes: 7));
        await second.account.membershipStatus();
        expect(second.server.calls, 1);
      },
    );

    test('a broken store never breaks the read', () async {
      final rig = _Rig(store: _FlakyStore(failRead: true, failWrite: true));
      await rig.signIn();
      expect((await rig.account.membershipStatus()).active, isTrue);
      expect((await rig.account.membershipStatus()).active, isTrue);
      expect(rig.server.calls, 1, reason: 'memory still serves the 10 minutes');
    });
  });

  group(
    'store limits, clearing and refresh without a cache (review follow-up)',
    () {
      test(
        'a store that never answers a read does not hold the answer back',
        () async {
          final rig = _Rig(
            store: _HangingStore(hangRead: true),
            storeTimeout: const Duration(milliseconds: 50),
          );
          await rig.signIn();
          final status = await rig.account.membershipStatus().timeout(
            const Duration(seconds: 3),
          );
          expect(status.active, isTrue);
          expect(rig.server.calls, 1);
        },
      );

      test(
        'a store that never finishes a write does not hold the answer back',
        () async {
          final rig = _Rig(
            store: _HangingStore(hangWrite: true),
            storeTimeout: const Duration(milliseconds: 50),
          );
          await rig.signIn();
          final first = await rig.account.membershipStatus().timeout(
            const Duration(seconds: 3),
          );
          expect(first.active, isTrue);
          final second = await rig.account.membershipStatus().timeout(
            const Duration(seconds: 3),
          );
          expect(second.fromCache, isTrue, reason: 'memory serves the TTL');
          expect(rig.server.calls, 1);
        },
      );

      test(
        'clearMembershipCache forgets the record in memory and in the store',
        () async {
          final store = MotionMemoryMembershipStore();
          final rig = _Rig(store: store);
          await rig.signIn();
          await rig.account.membershipStatus();
          expect(await store.read(), isNotNull);
          await rig.account.clearMembershipCache();
          expect(await store.read(), isNull);
          expect(await rig.account.cachedMembershipStatus(), isNull);
          await rig.account.membershipStatus();
          expect(rig.server.calls, 2, reason: 'nothing left to serve');
        },
      );

      test('clearMembershipCache is harmless without a cache', () async {
        final rig = _Rig(withCache: false);
        await rig.signIn();
        await rig.account.clearMembershipCache();
        expect((await rig.account.membershipStatus()).active, isTrue);
      });

      test('refresh without a cache is the plain membership read', () async {
        final account = await _plainAccount();
        final status = await account.refreshMembershipStatus();
        expect(status.active, isTrue);
        expect(
          account.reads,
          1,
          reason: 'an override of membershipStatus() counts',
        );
        account.supabase.dispose();
      });
    },
  );

  group(
    'without a cache the Core page and gate behave as before (frozen apps)',
    () {
      testWidgets(
        'the gate reads membership twice around a purchase, nothing else',
        (tester) async {
          final account = await _plainAccount();
          account.activeNow = false;
          late BuildContext context;
          await tester.pumpWidget(
            MaterialApp(
              home: Builder(
                builder: (c) {
                  context = c;
                  return const SizedBox();
                },
              ),
            ),
          );
          final result = requireMotionPaidAccess(
            context,
            account: account,
            accountPageBuilder: (_) => const SizedBox(),
            membershipPageBuilder: (page) => Scaffold(
              body: TextButton(
                onPressed: () {
                  account.activeNow = true; // the purchase was verified
                  Navigator.of(page).pop();
                },
                child: const Text('bought'),
              ),
            ),
          );
          await tester.pumpAndSettle();
          expect(account.reads, 1, reason: 'the first check');
          await tester.tap(find.text('bought'));
          await tester.pumpAndSettle();
          expect(await result, isTrue);
          expect(
            account.reads,
            2,
            reason: 'one more read after the page, as before',
          );
          account.supabase.dispose();
        },
      );

      testWidgets(
        'the page re-check before the payment sheet is one plain read',
        (tester) async {
          final account = await _plainAccount();
          account.activeNow = false;
          final store = _PageStore();
          await tester.pumpWidget(
            MaterialApp(
              theme: ThemeData(platform: TargetPlatform.android),
              home: MotionMembershipPage(
                account: account,
                purchaseAdapter: store,
                serverAdapter: _GrantServer(),
              ),
            ),
          );
          await tester.pumpAndSettle();
          expect(account.reads, 1, reason: 'opening the page');
          await tester.tap(find.widgetWithText(FilledButton, 'Choose'));
          // The page now waits for the store (a progress indicator that never
          // settles): pump frames, do not wait for quiet.
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 100));
          expect(account.reads, 2, reason: 'the re-check, as before');
          expect(store.purchased, isNotNull, reason: 'the payment sheet opens');
          await tester.pumpWidget(const MaterialApp(home: SizedBox()));
          await store.changes.close();
          account.supabase.dispose();
        },
      );
    },
  );

  group('ordering and invalidation (review follow-up)', () {
    test(
      'a read after an invalidation never joins the request that started before it',
      () async {
        final rig = _Rig();
        await rig.signIn();
        final slow = Completer<http.Response>();
        rig.server.respond = (index) =>
            index == 0 ? slow.future : Future.value(_answer(active: true));
        final early = rig.account
            .membershipStatus(); // asked before the purchase
        await Future<void>.delayed(Duration.zero);
        rig.account.invalidateMembershipCache(); // the purchase was verified
        final gate = await rig.account
            .membershipStatus(); // the gate asks at once
        expect(
          gate.active,
          isTrue,
          reason: 'a new question, not the old answer',
        );
        expect(rig.server.calls, 2);
        slow.complete(_answer(active: false));
        expect((await early).active, isFalse, reason: 'it keeps what it asked');
        expect((await rig.account.membershipStatus()).active, isTrue);
        expect(rig.server.calls, 2);
      },
    );

    test(
      'a refresh that finishes first is not overwritten by an older, slower request',
      () async {
        final store = MotionMemoryMembershipStore();
        final rig = _Rig(store: store);
        await rig.signIn();
        final slow = Completer<http.Response>();
        rig.server.respond = (index) =>
            index == 0 ? slow.future : Future.value(_answer(active: true));
        final early = rig.account.membershipStatus(); // pre-purchase "no", slow
        await Future<void>.delayed(Duration.zero);
        final fresh = await rig.account
            .refreshMembershipStatus(); // after: "yes"
        expect(fresh.active, isTrue);
        slow.complete(_answer(active: false));
        expect((await early).active, isFalse);
        expect((await rig.account.membershipStatus()).active, isTrue);
        expect(rig.server.calls, 2);
        expect((await store.read())!.active, isTrue, reason: 'the store too');
      },
    );

    test(
      'an invalidation also makes a record loaded from the store stale',
      () async {
        final store = MotionMemoryMembershipStore();
        final first = _Rig(store: store);
        await first.signIn();
        first.server.respond = (_) async => _answer(active: false);
        await first.account.membershipStatus(); // stored: "no"
        final second = _Rig(store: store); // a new process, same device storage
        second.now = first.now.add(const Duration(minutes: 1));
        await second.signIn();
        second.account.invalidateMembershipCache();
        second.server.respond = (_) async => _answer(active: true);
        final status = await second.account.membershipStatus();
        expect(status.active, isTrue);
        expect(second.server.calls, 1);
      },
    );

    test(
      'an account switch while the store is being read never mislabels an answer',
      () async {
        final store = _GatedStore();
        final rig = _Rig(store: store);
        await rig.signIn(_alice, 'alice-token');
        final read = rig.account
            .membershipStatus(); // Alice, waiting for the store
        await Future<void>.delayed(Duration.zero);
        await rig.signIn(_bob, 'bob-token'); // the account switches meanwhile
        store.release();
        await expectLater(read, throwsStateError);
        expect(rig.server.calls, 0, reason: 'no question for a stale caller');
        expect(store.record, isNull, reason: 'nothing was written under Alice');
      },
    );
  });

  group('Core page and gate with the cache (review follow-up)', () {
    testWidgets(
      'the gate drops the cache before it re-checks after the membership page',
      (tester) async {
        final account = await _flowAccount();
        late BuildContext context;
        await tester.pumpWidget(
          MaterialApp(
            home: Builder(
              builder: (c) {
                context = c;
                return const SizedBox();
              },
            ),
          ),
        );
        final result = requireMotionPaidAccess(
          context,
          account: account,
          accountPageBuilder: (_) => const SizedBox(),
          membershipPageBuilder: (page) => Scaffold(
            body: TextButton(
              onPressed: () {
                account.activeNow = true; // the purchase was verified
                Navigator.of(page).pop();
              },
              child: const Text('bought'),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('bought'));
        await tester.pumpAndSettle();
        expect(await result, isTrue);
        expect(account.events, ['status', 'invalidate', 'status']);
        account.supabase.dispose();
      },
    );

    testWidgets(
      'the page re-checks the server, not the cache, before it opens the payment sheet',
      (tester) async {
        final account = await _flowAccount();
        final store = _PageStore();
        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeData(platform: TargetPlatform.android),
            home: MotionMembershipPage(
              account: account,
              purchaseAdapter: store,
              serverAdapter: _GrantServer(),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(account.events, ['status'], reason: 'opening may use the cache');
        account.activeNow = true; // bought elsewhere meanwhile
        await tester.tap(find.widgetWithText(FilledButton, 'Choose'));
        await tester.pumpAndSettle();
        expect(account.events, ['status', 'refresh']);
        expect(store.purchased, isNull, reason: 'no second subscription');
        await tester.pumpWidget(const MaterialApp(home: SizedBox()));
        await store.changes.close();
        account.supabase.dispose();
      },
    );

    testWidgets('a verified purchase drops the cache', (tester) async {
      final account = await _flowAccount();
      final store = _PageStore();
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData(platform: TargetPlatform.android),
          home: MotionMembershipPage(
            account: account,
            purchaseAdapter: store,
            serverAdapter: _GrantServer(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      store.changes.add(
        const StorePurchaseUpdate(
          kind: StorePurchaseKind.purchased,
          localHandle: 'handle',
          evidence: StorePurchaseEvidence(
            platform: StorePlatform.android,
            originatingAppId: 'ostinato',
            productId: 'ostinato_individual',
            verificationData: 'synthetic-store-proof',
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Membership active.'), findsOneWidget);
      expect(account.events, contains('invalidate'));
      await tester.pumpWidget(const MaterialApp(home: SizedBox()));
      await store.changes.close();
      account.supabase.dispose();
    });
  });

  group('record', () {
    test('survives a JSON round trip', () {
      final record = _record(at: DateTime.utc(2026, 12, 1, 8, 30));
      final back = MotionMembershipRecord.fromJson(
        jsonDecode(jsonEncode(record.toJson())),
      );
      expect(back, isNotNull);
      expect(back!.userId, _alice);
      expect(back.app, 'ostinato');
      expect(back.active, isTrue);
      expect(back.anyActive, isTrue);
      expect(back.verifiedAt.toUtc(), DateTime.utc(2026, 12, 1, 8, 30));
    });

    test('anything incomplete or mistyped is refused', () {
      for (final bad in <Object?>[
        null,
        'text',
        <String, Object?>{},
        {'userId': _alice},
        {
          'userId': '',
          'app': 'ostinato',
          'active': true,
          'anyActive': true,
          'verifiedAt': '2026-12-01T08:30:00Z',
        },
        {
          'userId': _alice,
          'app': 'ostinato',
          'active': 'true',
          'anyActive': true,
          'verifiedAt': '2026-12-01T08:30:00Z',
        },
        {
          'userId': _alice,
          'app': 'ostinato',
          'active': true,
          'anyActive': true,
          'verifiedAt': 'not a date',
        },
      ]) {
        expect(MotionMembershipRecord.fromJson(bad), isNull, reason: '$bad');
      }
    });

    test('the documented defaults', () {
      expect(motionMembershipCacheTtl, const Duration(minutes: 10));
      expect(motionMembershipOfflineGrace, const Duration(days: 7));
      final cache = MotionMembershipCache();
      expect(cache.ttl, const Duration(minutes: 10));
      expect(cache.offlineGrace, const Duration(days: 7));
    });
  });
}
