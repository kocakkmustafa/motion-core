// Session restore ordering (O2-058).
//
// `Supabase.initialize` reads the stored session twice: once before it returns
// and once more, not awaited. The first group runs that real start against a
// loopback server; the test decides when the second read ends.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:motion_account/src/motion_session_restore_order.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-000000000001';
const _bob = '00000000-0000-4000-8000-000000000002';
const _farFuture = 4102444800;

Map<String, dynamic> _userJson(String id) => {
  'id': id,
  'aud': 'authenticated',
  'created_at': '2026-09-24T00:00:00Z',
  'app_metadata': <String, dynamic>{},
};

String _session(
  String id, {
  String token = 'token-a',
  String refresh = 'refresh-a',
}) => jsonEncode({
  'access_token': token,
  'refresh_token': refresh,
  'token_type': 'bearer',
  'expires_at': _farFuture,
  'expires_in': 3600,
  'user': _userJson(id),
});

/// The SDK reads the expiry from the token itself.
final _pastToken = [
  for (final part in [
    {'alg': 'none'},
    {'exp': 1000000000},
  ])
    base64Url.encode(utf8.encode(jsonEncode(part))).replaceAll('=', ''),
  'x',
].join('.');

Future<void> _until(bool Function() condition, {String? reason}) async {
  final clock = Stopwatch()..start();
  while (!condition()) {
    if (clock.elapsed > const Duration(seconds: 5)) {
      fail(reason ?? 'condition not reached in 5 s');
    }
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
}

/// Long enough for a wrong request or a wrong admission to show.
Future<void> _settle() =>
    Future<void>.delayed(const Duration(milliseconds: 250));

/// The second read takes the record at once and hands it over on [release],
/// as a store does that has already read the value from the disk.
class _HeldStore extends LocalStorage {
  _HeldStore(this.record);
  String? record;
  int reads = 0;
  bool handedOver = false;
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
    final read = record;
    if (++reads == 2) {
      await _second.future;
      handedOver = true;
    }
    return read;
  }

  @override
  Future<void> persistSession(String persistSessionString) async =>
      record = persistSessionString;
  @override
  Future<void> removePersistedSession() async => record = null;
}

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();

  group('real start', () {
    late HttpServer server;
    late _HeldStore store;
    MotionAccountRuntime? runtime;
    // Bearer tokens of the identity requests and the ids that ever opened.
    late List<String> asked;
    late List<String> opened;
    late String signInAs;
    late bool logoutFails;
    late int refreshes;

    setUp(() async {
      HttpOverrides.global = null;
      asked = [];
      opened = [];
      signInAs = _bob;
      logoutFails = false;
      refreshes = 0;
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
      store = _HeldStore(_session(_alice));
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        await request.drain<void>();
        final path = request.uri.path;
        final token = (request.headers.value('authorization') ?? '')
            .replaceFirst('Bearer ', '');
        Object? body = false;
        if (path.endsWith('/user')) {
          asked.add(token);
          // Synthetic: every token has an owner.
          body = _userJson(token.startsWith('token-b') ? _bob : _alice);
        } else if (path.endsWith('/token')) {
          if (request.uri.queryParameters['grant_type'] == 'refresh_token') {
            refreshes++;
            body = jsonDecode(
              _session(_alice, token: 'token-a-new', refresh: 'refresh-a-new'),
            );
          } else {
            body = jsonDecode(
              signInAs == _bob
                  ? _session(_bob, token: 'token-b', refresh: 'refresh-b')
                  : _session(_alice, token: 'token-a2', refresh: 'refresh-a2'),
            );
          }
        } else if (path.endsWith('/logout') && logoutFails) {
          request.response.statusCode = 500;
        } else if (path.endsWith('/motion-delete-account')) {
          body = {'deleted': true, 'userId': _alice};
        }
        request.response
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(body));
        await request.response.close();
      });
    });

    Future<void> stop() async {
      runtime?.dispose();
      runtime = null;
      store.release();
      await Supabase.instance.dispose();
    }

    tearDown(() async {
      await stop();
      await server.close(force: true);
    });

    Future<MotionAccountRuntime> start() async {
      final r = runtime = await MotionAccountRuntime.initialize(
        url: 'http://127.0.0.1:${server.port}',
        publishableKey: 'public-test-key',
        app: MotionApp.ostinato,
        emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
        onDeletedAccount: (_) async {},
        localAccountIds: () async => const <String>[],
        sessionStorage: store,
      );
      r.userId.addListener(() {
        final id = r.userId.value;
        if (id != null) opened.add(id);
      });
      return r;
    }

    Session? current() => Supabase.instance.client.auth.currentSession;

    Future<MotionAccountRuntime> startAsAlice() async {
      final r = await start();
      await _until(() => r.isCurrentSessionVerified && store.reads == 2);
      expect(opened, [_alice]);
      return r;
    }

    /// Lets the second read end and checks that nobody is signed in after it.
    Future<void> expectStaysSignedOut(MotionAccountRuntime r) async {
      final requests = asked.length;
      store.release();
      await _until(() => store.handedOver);
      await _settle();
      expect(current(), isNull);
      expect(r.isCurrentSessionVerified, isFalse);
      expect(r.phase.value, MotionIdentityPhase.signedOut);
      expect(r.userId.value, isNull);
      expect(opened, [_alice]); // Only the opening before the end.
      expect(asked, hasLength(requests));
      expect(store.record, isNull); // The next launch finds nobody either.
    }

    test('sign-out', () async {
      final r = await startAsAlice();
      await r.account.signOut();
      await expectStaysSignedOut(r);
    });

    test('sign-out without an answer of the server', () async {
      logoutFails = true;
      final r = await startAsAlice();
      await expectLater(r.account.signOut(), throwsA(anything));
      await expectStaysSignedOut(r);
    });

    test('sign-out and restore together', () async {
      final r = await startAsAlice();
      final leaving = r.account.signOut();
      store.release();
      await leaving;
      await expectStaysSignedOut(r);
    });

    test(
      'sign-out during a write that does not end, then a new start',
      () async {
        final first = _NotingStore(_session(_alice));
        store = first;
        final r = await startAsAlice();
        first
          ..hangs = true
          ..writes = 0;
        await Supabase.instance.client.auth.refreshSession();
        await _until(() => first.writes == 1);
        await r.account.signOut();
        await _until(() => current() == null);
        expect(first.removals, 0); // Still waits for the write.
        await stop(); // The process ends here.

        opened.clear();
        asked.clear();
        store = _NotingStore(first.record, noted: first.noted)..release();
        final next = await start();
        await _settle();
        expect(current(), isNull);
        expect(next.userId.value, isNull);
        expect(next.phase.value, MotionIdentityPhase.signedOut);
        expect(opened, isEmpty);
        expect(asked, isEmpty);
      },
    );

    test('guest choice', () async {
      final r = await startAsAlice();
      await r.continueAsGuest();
      await expectStaysSignedOut(r);
    });

    test('guest choice, record past its expiry', () async {
      store.record = _session(_alice, token: _pastToken);
      final r = await start();
      await _until(() => store.reads == 2);
      await r.continueAsGuest();
      // The automatic refresh of the start may have been on its way.
      await _settle();
      opened
        ..clear()
        ..add(_alice);
      final before = refreshes;
      await expectStaysSignedOut(r);
      expect(refreshes, before);
    });

    test('account deletion', () async {
      final r = await startAsAlice();
      await r.account.deleteCommonAccount();
      expect(current(), isNull);
      await expectStaysSignedOut(r);
    });

    for (final direct in [false, true]) {
      final how = direct ? 'without a sign-out between' : 'after a sign-out';
      test('another account $how', () async {
        final r = await startAsAlice();
        if (!direct) await r.account.signOut();
        await r.account.supabase.auth.signInWithPassword(
          email: 'b@example.invalid',
          password: 'synthetic',
        );
        await _until(() => r.isCurrentSessionVerified);
        final session = current();
        final requests = asked.length;
        store.release();
        await _until(() => store.handedOver);
        await _settle();
        expect(identical(current(), session), isTrue);
        expect(r.isCurrentSessionVerified, isTrue);
        expect(opened, [_alice, _bob]);
        expect(asked, hasLength(requests));
        expect(store.record, contains('token-b'));
      });
    }

    test('the same person signed in again keeps the new session', () async {
      final r = await startAsAlice();
      await r.account.signOut();
      signInAs = _alice;
      await r.account.supabase.auth.signInWithPassword(
        email: 'a@example.invalid',
        password: 'synthetic',
      );
      await _until(() => r.isCurrentSessionVerified);
      store.release();
      await _until(() => store.handedOver);
      await _settle();
      expect(current()!.accessToken, 'token-a2');
      expect(r.isCurrentSessionVerified, isTrue);
    });

    test('a sign-in after it opens, and so does the next start', () async {
      final r = await startAsAlice();
      await r.continueAsGuest();
      await expectStaysSignedOut(r);
      await r.account.supabase.auth.signInWithPassword(
        email: 'b@example.invalid',
        password: 'synthetic',
      );
      await _until(() => r.isCurrentSessionVerified);
      expect(r.userId.value, _bob);
      final saved = store.record;
      await stop();

      store = _HeldStore(saved)..release();
      final next = await start();
      await _until(() => store.handedOver && next.isCurrentSessionVerified);
      expect(next.userId.value, _bob);
    });

    test('an untouched start still renews a record past its expiry', () async {
      store = _HeldStore(_session(_alice, token: _pastToken))..release();
      final r = await start();
      await _until(
        () =>
            r.isCurrentSessionVerified &&
            current()?.accessToken == 'token-a-new',
      );
      expect(r.userId.value, _alice);
    });

    test('a record that only the second read finds is still used', () async {
      final late = store.record;
      store = _LateStore(late)..release();
      final r = await start();
      await _until(() => r.isCurrentSessionVerified);
      expect(r.userId.value, _alice);
    });
  });

  group('runtime', () {
    late SupabaseClient client;
    late MotionAccountRuntime runtime;
    late int asked;
    late int logouts;
    late String signInAs;
    late _SlowVerifiers verifiers;

    setUp(() async {
      verifiers = _SlowVerifiers();
      asked = 0;
      logouts = 0;
      signInAs = _alice;
      client = SupabaseClient(
        'https://motion.example.invalid',
        'public-test-key',
        authOptions: AuthClientOptions(
          autoRefreshToken: false,
          authFlowType: AuthFlowType.implicit,
          pkceAsyncStorage: verifiers,
        ),
        httpClient: MockClient((request) async {
          final path = request.url.path;
          final headers = {'content-type': 'application/json'};
          if (path.endsWith('/user')) {
            asked++;
            return http.Response(
              jsonEncode(_userJson(signInAs)),
              200,
              headers: headers,
            );
          }
          if (path.endsWith('/token')) {
            return http.Response(_session(signInAs), 200, headers: headers);
          }
          if (path.endsWith('/logout')) logouts++;
          return http.Response('{}', 200, headers: headers);
        }),
      );
      await client.auth.setInitialSession(_session(_alice));
      runtime = MotionAccountRuntime.forTesting(
        client: client,
        app: MotionApp.ostinato,
        onDeletedAccount: (_) async {},
      );
      await _until(() => runtime.isCurrentSessionVerified);
    });

    tearDown(() async {
      runtime.dispose();
      await client.dispose();
    });

    for (final guest in [false, true]) {
      final name = guest ? 'guest choice' : 'sign-out';
      test('order of a refresh event and a $name', () async {
        guest
            ? await runtime.continueAsGuest()
            : await runtime.account.signOut();
        await _settle();
        final requests = asked;
        await client.auth.recoverSession(_session(_alice));
        await _settle();
        expect(asked, requests);
        expect(runtime.phase.value, MotionIdentityPhase.signedOut);
        expect(runtime.userId.value, isNull);
        expect(client.auth.currentSession, isNull);
        expect(logouts, 2);

        await client.auth.signInWithPassword(
          email: 'a@example.invalid',
          password: 'synthetic',
        );
        await _until(() => runtime.isCurrentSessionVerified);
        // From here on a refresh belongs to an open session again.
        await client.auth.refreshSession();
        await _until(() => asked == requests + 2);
        await _until(() => runtime.isCurrentSessionVerified);
      });
    }

    test('order of a refresh event and an account change', () async {
      signInAs = _bob;
      await client.auth.signInWithPassword(
        email: 'b@example.invalid',
        password: 'synthetic',
      );
      await _until(() => runtime.isCurrentSessionVerified);
      final requests = asked;
      await client.auth.recoverSession(_session(_alice));
      await _until(() => client.auth.currentSession == null);
      await _settle();
      expect(asked, requests);
      expect(runtime.phase.value, MotionIdentityPhase.signedOut);
      expect(runtime.userId.value, isNull);
    });

    for (final guest in [false, true]) {
      for (final id in [_alice, _bob]) {
        final who = id == _alice ? 'the same person' : 'another person';
        final name = guest ? 'guest choice' : 'sign-out';
        test('$who signs in while a $name ends', () async {
          verifiers.removal = const Duration(milliseconds: 60);
          signInAs = id;
          final leaving = guest
              ? runtime.continueAsGuest()
              : runtime.account.signOut();
          // A guest choice reports that a session is there after all.
          final left = leaving.then((_) {}, onError: (Object _) {});
          await client.auth.signInWithPassword(
            email: 'new@example.invalid',
            password: 'synthetic',
          );
          await left;
          await _settle();
          await client.auth.refreshSession();
          await _until(() => runtime.isCurrentSessionVerified);
          await _settle();
          expect(runtime.userId.value, id);
          expect(runtime.isCurrentSessionVerified, isTrue);
        });
      }
    }
  });

  group('store', () {
    late _ManualStore host;
    setUp(() => host = _ManualStore());

    test('a removal waits for the write before it', () async {
      final store = MotionOrderedSessionStorage(host);
      final write = store.persistSession(_session(_alice));
      final removal = store.removePersistedSession();
      await Future<void>.delayed(Duration.zero);
      expect(host.waiting, hasLength(1));
      host.waiting[0].complete();
      await write;
      await _until(() => host.waiting.length == 2);
      host.waiting[1].complete();
      await removal;
      expect(host.record, isNull);
    });

    test('the note of a sign-out does not wait for a running write', () async {
      final host = _NotingStore(_session(_alice))..hangs = true;
      final store = MotionOrderedSessionStorage(
        host,
        writeWait: const Duration(milliseconds: 20),
      );
      unawaited(store.persistSession(_session(_alice)));
      expect(host.noted, isFalse);
      final removal = store.removePersistedSession();
      expect(host.noted, isTrue);
      expect(host.removals, 0);
      await removal;
      expect(host.removals, 1);
      expect(host.record, isNull);
    });

    test('a write queued before a sign-out does not lift its note', () async {
      final host = _NotingStore(_session(_alice))..hangs = true;
      final store = MotionOrderedSessionStorage(
        host,
        writeWait: const Duration(milliseconds: 20),
      );
      unawaited(store.persistSession(_session(_alice)));
      final queued = store.persistSession(_session(_alice));
      final removal = store.removePersistedSession();
      host.hangs = false;
      await queued;
      expect(host.writes, 1);
      expect(host.noted, isTrue);
      await removal;
      expect(host.record, isNull);
      // A sign-in after it is stored.
      await store.persistSession(_session(_alice));
      expect(host.writes, 2);
      expect(host.noted, isFalse);
      expect(host.record, isNotNull);
    });

    test('a store without a note gets every queued write', () async {
      final store = MotionOrderedSessionStorage(host);
      final write = store.persistSession('synthetic');
      final queued = store.persistSession(_session(_alice));
      final removal = store.removePersistedSession();
      host.waiting[0].complete();
      await write;
      await _until(() => host.waiting.length == 2);
      host.waiting[1].complete();
      await queued;
      expect(host.record, _session(_alice));
      await _until(() => host.waiting.length == 3);
      host.waiting[2].complete();
      await removal;
      expect(host.record, isNull);
    });

    test('a note that fails stops nothing', () async {
      final host = _NotingStore(_session(_alice))..noteFails = true;
      await MotionOrderedSessionStorage(host).removePersistedSession();
      expect(host.removals, 1);
      expect(host.record, isNull);
    });

    test('a failed change reaches its caller only', () async {
      final store = MotionOrderedSessionStorage(host);
      final write = store.persistSession(_session(_alice));
      final failed = expectLater(write, throwsStateError);
      final removal = store.removePersistedSession();
      host.waiting[0].completeError(StateError('synthetic'));
      await failed;
      await _until(() => host.waiting.length == 2);
      host.waiting[1].complete();
      await removal;
    });

    test('a change without an end does not hold up the next', () async {
      final store = MotionOrderedSessionStorage(
        host,
        writeWait: const Duration(milliseconds: 20),
      );
      unawaited(store.persistSession(_session(_alice)));
      final removal = store.removePersistedSession();
      await _until(() => host.waiting.length == 2);
      host.waiting[1].complete();
      await removal;
    });

    test('a record continues the open session or is none', () async {
      final client = SupabaseClient(
        'https://motion.example.invalid',
        'public-test-key',
        authOptions: const AuthClientOptions(
          autoRefreshToken: false,
          authFlowType: AuthFlowType.implicit,
        ),
      );
      addTearDown(client.dispose);
      final store = MotionOrderedSessionStorage(host);
      host.record = _session(_alice);
      expect(await store.accessToken(), isNotNull);
      await client.auth.setInitialSession(_session(_alice));
      store.follow(client.auth);
      expect(await store.accessToken(), isNotNull);
      host.record = _session(_alice, token: 'token-other');
      expect(await store.accessToken(), isNotNull); // Same refresh token.
      host.record = _session(_alice, refresh: 'refresh-other');
      expect(await store.accessToken(), isNotNull); // Same access token.
      for (final other in [
        _session(_alice, token: 'token-other', refresh: 'refresh-other'),
        'not json',
        '[]',
      ]) {
        host.record = other;
        expect(await store.accessToken(), isNull);
      }
    });
  });
}

/// The SDK waits for this store in the middle of a sign-out.
class _SlowVerifiers extends GotrueAsyncStorage {
  Duration removal = Duration.zero;
  @override
  Future<String?> getItem({required String key}) async => null;
  @override
  Future<void> setItem({required String key, required String value}) async {}
  @override
  Future<void> removeItem({required String key}) =>
      Future<void>.delayed(removal);
}

/// Keeps a signed-out note, as an app's own store can: a record under the note
/// is not read. A write can hang.
class _NotingStore extends _HeldStore implements MotionSignOutNote {
  _NotingStore(super.record, {this.noted = false});
  bool noted;
  bool hangs = false;
  bool noteFails = false;
  int writes = 0;
  int removals = 0;

  @override
  Future<bool> hasAccessToken() async => !noted && await super.hasAccessToken();
  @override
  Future<String?> accessToken() async {
    final read = await super.accessToken();
    return noted ? null : read;
  }

  @override
  Future<void> persistSession(String persistSessionString) {
    writes++;
    if (hangs) return Completer<void>().future;
    noted = false;
    return super.persistSession(persistSessionString);
  }

  @override
  Future<void> removePersistedSession() {
    removals++;
    noted = true;
    return super.removePersistedSession();
  }

  @override
  Future<void> noteSignedOut() async {
    if (noteFails) throw StateError('synthetic');
    noted = true;
  }
}

/// Each change ends when the test says so.
class _ManualStore extends LocalStorage {
  String? record;
  final waiting = <Completer<void>>[];
  Future<void> _then(void Function() apply) async {
    final gate = Completer<void>();
    waiting.add(gate);
    await gate.future;
    apply();
  }

  @override
  Future<void> initialize() async {}
  @override
  Future<bool> hasAccessToken() async => record != null;
  @override
  Future<String?> accessToken() async => record;
  @override
  Future<void> persistSession(String persistSessionString) =>
      _then(() => record = persistSessionString);
  @override
  Future<void> removePersistedSession() => _then(() => record = null);
}

/// Answers "no session" to the first question only.
class _LateStore extends _HeldStore {
  _LateStore(super.record);
  int _questions = 0;
  @override
  Future<bool> hasAccessToken() async =>
      ++_questions > 1 && await super.hasAccessToken();
}
