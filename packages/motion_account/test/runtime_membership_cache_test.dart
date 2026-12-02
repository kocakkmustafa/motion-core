import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

// OST-083 follow-up: the runtime owns the account client, so a host that wants
// the opt-in membership cache hands it to the runtime. Signing out and a
// different account signing in drop the remembered answer (privacy: a record
// never outlives the account that earned it on the device).

const _alice = '00000000-0000-4000-8000-0000000000a1';
const _bob = '00000000-0000-4000-8000-0000000000b2';

String _session(String userId) => jsonEncode({
  'access_token': 'token-$userId',
  'token_type': 'bearer',
  'user': {
    'id': userId,
    'aud': 'authenticated',
    'created_at': '2026-09-24T00:00:00Z',
    'app_metadata': <String, dynamic>{},
  },
});

http.Response _userResponse(String id) => http.Response(
  jsonEncode({
    'id': id,
    'aud': 'authenticated',
    'created_at': '2026-09-24T00:00:00Z',
    'app_metadata': <String, dynamic>{},
  }),
  200,
  headers: {'content-type': 'application/json'},
);

MotionMembershipRecord _record(String user) => MotionMembershipRecord(
  userId: user,
  app: 'ostinato',
  active: true,
  anyActive: true,
  verifiedAt: DateTime.now(),
);

class _Rig {
  _Rig({this.cache}) {
    client = SupabaseClient(
      'https://motion.example.invalid',
      'public-test-key',
      authOptions: const AuthClientOptions(autoRefreshToken: false),
      httpClient: MockClient((request) async {
        requests.add('${request.method} ${request.url.path}');
        if (request.url.path.endsWith('/user')) {
          final bearer = request.headers['Authorization'] ?? '';
          return _userResponse(bearer.replaceFirst('Bearer token-', ''));
        }
        if (request.url.path.endsWith('/motion-check-membership')) {
          return http.Response(
            jsonEncode({
              'active': true,
              'anyActive': true,
              'motionPlusTrialAvailable': false,
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        return http.Response('{}', 200);
      }),
    );
  }

  /// Every request the Supabase client sent, in order.
  final requests = <String>[];
  final MotionMembershipCache? cache;
  late final SupabaseClient client;
  late final MotionAccountRuntime runtime;

  /// Signed in as [user] BEFORE the runtime starts, as a restored session is.
  Future<void> start(String user) async {
    await client.auth.setInitialSession(_session(user));
    runtime = MotionAccountRuntime.forTesting(
      client: client,
      app: MotionApp.ostinato,
      onDeletedAccount: (_) async {},
      membershipCache: cache,
    );
  }

  /// The runtime starts with nobody signed in; a session may arrive later.
  void startSignedOut() {
    runtime = MotionAccountRuntime.forTesting(
      client: client,
      app: MotionApp.ostinato,
      onDeletedAccount: (_) async {},
      membershipCache: cache,
    );
  }

  Future<void> close() async {
    runtime.dispose();
    await client.dispose();
  }
}

/// A store whose FIRST read hands out what it held when the read began, but
/// only once the test lets it go (a slow disk read that started earlier).
class _SlowReadStore implements MotionMembershipStore {
  final _gate = Completer<void>();
  MotionMembershipRecord? record;
  var _reads = 0;

  void release() => _gate.complete();

  @override
  Future<MotionMembershipRecord?> read() async {
    final snapshot = record;
    if (_reads++ > 0) return snapshot; // only the first read is slow
    await _gate.future;
    return snapshot;
  }

  @override
  Future<void> write(MotionMembershipRecord value) async => record = value;

  @override
  Future<void> clear() async => record = null;
}

/// Polls until [done] holds (the runtime reacts to Auth events asynchronously).
Future<void> _until(Future<bool> Function() done) async {
  final deadline = DateTime.now().add(const Duration(seconds: 3));
  while (!await done()) {
    if (DateTime.now().isAfter(deadline)) fail('condition not reached in 3 s');
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

Future<void> _settle() =>
    Future<void>.delayed(const Duration(milliseconds: 150));

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('without a cache (default)', () {
    test('the client has none and Auth changes change nothing', () async {
      final rig = _Rig();
      await rig.start(_alice);
      expect(rig.runtime.account.membershipCache, isNull);
      await rig.client.auth.setInitialSession(_session(_bob));
      await rig.client.auth.signOut(scope: SignOutScope.local);
      await _settle();
      expect(rig.runtime.phase.value, MotionIdentityPhase.signedOut);
      await rig.runtime.account.clearMembershipCache(); // harmless
      await rig.close();
    });

    test('every membership read still asks the server', () async {
      final rig = _Rig();
      await rig.start(_alice);
      await rig.runtime.account.membershipStatus();
      await rig.runtime.account.membershipStatus();
      expect(
        rig.requests.where((r) => r.endsWith('/motion-check-membership')),
        hasLength(2),
      );
      await rig.close();
    });

    test(
      'a cache does not disturb identity: same phases, same requests',
      () async {
        Future<(List<String>, List<String>)> run(
          MotionMembershipCache? c,
        ) async {
          final rig = _Rig(cache: c);
          await rig.start(_alice);
          final trace = <String>[];
          rig.runtime.phase.addListener(
            () => trace.add('phase ${rig.runtime.phase.value.name}'),
          );
          rig.runtime.userId.addListener(
            () => trace.add('user ${rig.runtime.userId.value}'),
          );
          await rig.client.auth.setInitialSession(_session(_bob));
          await _settle();
          await rig.client.auth.signOut(scope: SignOutScope.local);
          await _settle();
          final requests = List<String>.of(rig.requests);
          await rig.close();
          return (trace, requests);
        }

        final plain = await run(null);
        final cached = await run(MotionMembershipCache());
        expect(cached.$1, plain.$1, reason: 'identity phases and user ids');
        expect(cached.$2, plain.$2, reason: 'the cache adds no request');
      },
    );
  });

  group('with a cache', () {
    test('the runtime hands it to its client', () async {
      final cache = MotionMembershipCache();
      final rig = _Rig(cache: cache);
      await rig.start(_alice);
      expect(identical(rig.runtime.account.membershipCache, cache), isTrue);
      await rig.close();
    });

    test('signing out drops the remembered answer, memory and store', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(cache: MotionMembershipCache(store: store));
      await rig.start(_alice);
      await store.write(_record(_alice));
      expect(await rig.runtime.account.cachedMembershipStatus(), isNotNull);
      await rig.client.auth.signOut(scope: SignOutScope.local);
      await _until(() async => await store.read() == null);
      await rig.client.auth.setInitialSession(_session(_alice));
      expect(
        await rig.runtime.account.cachedMembershipStatus(),
        isNull,
        reason: 'nothing left in memory either',
      );
      await rig.close();
    });

    test('a store read still running at sign-out cannot bring the answer '
        'back', () async {
      // A slow store (secure storage on a busy phone): the read began while
      // Alice was signed in and returns Alice's record after she signed out.
      final store = _SlowReadStore()..record = _record(_alice);
      final rig = _Rig(cache: MotionMembershipCache(store: store));
      await rig.start(_alice);
      final pending = rig.runtime.account.cachedMembershipStatus();
      await _settle(); // the read is now waiting inside the store
      await rig.client.auth.signOut(scope: SignOutScope.local);
      await _until(() async => store.record == null);
      store.release();
      expect(await pending, isNull);
      await rig.client.auth.setInitialSession(_session(_alice));
      expect(
        await rig.runtime.account.cachedMembershipStatus(),
        isNull,
        reason: 'signing out forgot the answer, also the one read late',
      );
      await rig.close();
    });

    test('a different account signing in drops the previous answer', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(cache: MotionMembershipCache(store: store));
      await rig.start(_alice);
      await store.write(_record(_alice));
      expect(await rig.runtime.account.cachedMembershipStatus(), isNotNull);
      await rig.client.auth.setInitialSession(_session(_bob));
      await _until(() async => await store.read() == null);
      await rig.close();
    });

    test('an explicit sign-out clears even when nobody was tracked', () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(cache: MotionMembershipCache(store: store));
      rig.startSignedOut();
      await store.write(_record(_alice));
      await rig.client.auth.signOut(scope: SignOutScope.local);
      await _until(() async => await store.read() == null);
      await rig.close();
    });

    test('a session restored late for the same account keeps it', () async {
      // The first sign-in the runtime sees (nobody was signed in before): the
      // record on the device may be this very account's from the last launch.
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(cache: MotionMembershipCache(store: store));
      rig.startSignedOut();
      await store.write(_record(_alice));
      await rig.client.auth.setInitialSession(_session(_alice));
      await _settle();
      expect(await store.read(), isNotNull);
      expect(await rig.runtime.account.cachedMembershipStatus(), isNotNull);
      await rig.close();
    });

    test("the same account's events keep the answer", () async {
      final store = MotionMemoryMembershipStore();
      final rig = _Rig(cache: MotionMembershipCache(store: store));
      await rig.start(_alice);
      await store.write(_record(_alice));
      expect(await rig.runtime.account.cachedMembershipStatus(), isNotNull);
      await rig.client.auth.setInitialSession(_session(_alice));
      await _settle();
      expect(await store.read(), isNotNull);
      expect(await rig.runtime.account.cachedMembershipStatus(), isNotNull);
      await rig.close();
    });
  });
}
